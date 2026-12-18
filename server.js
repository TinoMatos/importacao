require('dotenv').config();

/* ---- Configuracao obrigatoria ---- */
// Sem valor padrao e falhando no boot: um segredo com fallback (fixo ou aleatorio) mascara
// variavel esquecida no Railway. Com segredo aleatorio, todo restart derrubava os logins sem
// ninguem entender o porque; com segredo fixo, qualquer um que lesse o repo forjava token.
function exigirEnv(nome, { minimo = 1 } = {}) {
  const valor = process.env[nome];
  if (!valor || valor.trim().length < minimo) {
    const detalhe = minimo > 1 ? ` (minimo ${minimo} caracteres)` : '';
    console.error(`ERRO: variavel de ambiente ${nome} nao definida${detalhe}. Defina no .env (local) ou nas Variables do Railway.`);
    process.exit(1);
  }
  return valor;
}

exigirEnv('DATABASE_URL');
const JWT_SECRET = exigirEnv('JWT_SECRET', { minimo: 32 });

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const { z } = require('zod');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { PrismaClient, Prisma } = require('@prisma/client');

const prisma = new PrismaClient();
const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS;

// Lista separada por virgula. Sem a variavel, nao liga CORS: o front e servido por este
// mesmo Express (same-origin) e nao precisa. Antes era cors() aberto para qualquer site.
const CORS_ORIGIN = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

let desligando = false;

/* ---- Middlewares globais ---- */
// O Railway coloca 1 proxy na frente; sem isso req.ip e sempre o IP do proxy e o rate limit
// do login trataria todo mundo como um cliente so.
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        // O public/index.html usa <script> inline e onclick="...". Ate o front ser separado
        // em arquivo .js, o inline precisa ser permitido; o resto continua restrito a 'self'.
        scriptSrc: ["'self'", "'unsafe-inline'"],
        scriptSrcAttr: ["'unsafe-inline'"],
      },
    },
  })
);
if (CORS_ORIGIN.length) app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

/* ---- Utilitarios de rota ---- */
class ErroHttp extends Error {
  constructor(status, mensagem, detalhes) {
    super(mensagem);
    this.status = status;
    this.detalhes = detalhes;
  }
}

// Express 4 nao captura promise rejeitada: sem isso, um erro do Prisma dentro de um handler
// async deixava a requisicao pendurada (e derrubava o processo em versoes novas do Node).
const rota = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function validar(schema, dados) {
  const r = schema.safeParse(dados ?? {});
  if (!r.success) {
    const detalhes = r.error.issues.map((i) => ({ campo: i.path.join('.'), mensagem: i.message }));
    throw new ErroHttp(400, 'dados inválidos', detalhes);
  }
  return r.data;
}

function idDaRota(req) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw new ErroHttp(400, 'id inválido');
  return id;
}

/* ---- Schemas de entrada (zod) ---- */
// null e '' viram "nao informado"; aceita numero em string porque o front manda o valor do input.
const vazioParaUndefined = (v) => (v === null || v === '' ? undefined : v);
const numero = z.preprocess(vazioParaUndefined, z.coerce.number().finite());
const texto = (max) => z.string().trim().max(max);
// Data opcional: ausente = nao mexe; null ou '' = limpa; string = data valida.
const dataOuNull = z.union([z.null(), z.literal('').transform(() => null), z.coerce.date()]);

const schemaLogin = z.object({
  username: z.string().max(100),
  password: z.string().max(200),
});

const schemaContainer = z.object({
  nome: texto(200).min(1).optional(),
  dataEstimada: dataOuNull.optional(),
  valorTotalEsperado: numero.optional(),
  status: texto(50).min(1).optional(),
});

const schemaProduto = z.object({
  descricao: texto(500).min(1),
  quantidade: z.preprocess(vazioParaUndefined, z.coerce.number().int().min(0)).optional(),
  valorUnitarioChina: numero.optional(),
  moeda: texto(10).min(1).optional(),
  custoUnitarioBrasil: numero.optional(),
});

const schemaLancamento = z.object({
  data: dataOuNull.optional(),
  descricao: texto(500).min(1),
  categoria: texto(50).min(1).optional(),
  moeda: texto(10).min(1).optional(),
  valorOriginal: numero.optional(),
  cambio: numero.optional(),
  valorBRL: numero.optional(),
});

/* ---- Autenticacao ---- */
async function ensureAdmin() {
  const exists = await prisma.user.findUnique({ where: { username: ADMIN_USER } });
  if (!exists) {
    if (!ADMIN_PASS) {
      console.warn('AVISO: ADMIN_PASS nao definido; admin NAO foi criado. Defina ADMIN_PASS e reinicie.');
      return;
    }
    const hash = await bcrypt.hash(ADMIN_PASS, 10);
    await prisma.user.create({ data: { username: ADMIN_USER, password: hash } });
    console.log(`Admin user created: ${ADMIN_USER}`);
  }
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'no token' });
  try {
    // Algoritmo fixo: impede token assinado com outro algoritmo ser aceito.
    req.user = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    next();
  } catch {
    res.status(401).json({ error: 'invalid token' });
  }
}

// Forca bruta: 10 tentativas erradas por IP a cada 15 min. Login certo nao conta.
const limiteLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'muitas tentativas de login; aguarde alguns minutos' },
});

// Hash "falso" usado quando o usuario nao existe: o bcrypt.compare roda do mesmo jeito,
// entao o tempo de resposta nao revela se o usuario existe.
const HASH_FALSO = bcrypt.hashSync(crypto.randomBytes(32).toString('hex'), 10);

app.post(
  '/api/login',
  limiteLogin,
  rota(async (req, res) => {
    const { username, password } = validar(schemaLogin, req.body);
    const user = await prisma.user.findUnique({ where: { username } });
    const ok = await bcrypt.compare(password, user ? user.password : HASH_FALSO);
    if (!user || !ok) return res.status(401).json({ error: 'credenciais inválidas' });
    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, {
      expiresIn: '7d',
      algorithm: 'HS256',
    });
    res.json({ token, username: user.username });
  })
);

/* ---- Containers ---- */
app.get(
  '/api/containers',
  auth,
  rota(async (_req, res) => {
    const list = await prisma.container.findMany({
      orderBy: { createdAt: 'desc' },
      include: { produtos: true, lancamentos: true },
    });
    res.json(list);
  })
);

app.post(
  '/api/containers',
  auth,
  rota(async (req, res) => {
    const d = validar(schemaContainer, req.body);
    const c = await prisma.container.create({
      data: {
        nome: d.nome ?? 'Novo contêiner',
        dataEstimada: d.dataEstimada ?? null,
        valorTotalEsperado: d.valorTotalEsperado ?? 0,
        status: d.status ?? 'Em andamento',
      },
    });
    res.json(c);
  })
);

app.get(
  '/api/containers/:id',
  auth,
  rota(async (req, res) => {
    const c = await prisma.container.findUnique({
      where: { id: idDaRota(req) },
      include: { produtos: { orderBy: { id: 'asc' } }, lancamentos: { orderBy: { data: 'desc' } } },
    });
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  })
);

app.put(
  '/api/containers/:id',
  auth,
  rota(async (req, res) => {
    const id = idDaRota(req);
    const d = validar(schemaContainer, req.body);
    // Campo ausente = undefined = Prisma nao altera.
    const c = await prisma.container.update({ where: { id }, data: d });
    res.json(c);
  })
);

app.delete(
  '/api/containers/:id',
  auth,
  rota(async (req, res) => {
    await prisma.container.delete({ where: { id: idDaRota(req) } });
    res.json({ ok: true });
  })
);

/* ---- Produtos ---- */
app.post(
  '/api/containers/:id/produtos',
  auth,
  rota(async (req, res) => {
    const containerId = idDaRota(req);
    const d = validar(schemaProduto, req.body);
    const p = await prisma.produto.create({
      data: {
        containerId,
        descricao: d.descricao,
        quantidade: d.quantidade ?? 1,
        valorUnitarioChina: d.valorUnitarioChina ?? 0,
        moeda: d.moeda ?? 'USD',
        custoUnitarioBrasil: d.custoUnitarioBrasil ?? 0,
      },
    });
    res.json(p);
  })
);

app.put(
  '/api/produtos/:id',
  auth,
  rota(async (req, res) => {
    const id = idDaRota(req);
    const d = validar(schemaProduto.partial(), req.body);
    const p = await prisma.produto.update({ where: { id }, data: d });
    res.json(p);
  })
);

app.delete(
  '/api/produtos/:id',
  auth,
  rota(async (req, res) => {
    await prisma.produto.delete({ where: { id: idDaRota(req) } });
    res.json({ ok: true });
  })
);

/* ---- Lancamentos ---- */
app.post(
  '/api/containers/:id/lancamentos',
  auth,
  rota(async (req, res) => {
    const containerId = idDaRota(req);
    const d = validar(schemaLancamento, req.body);
    const vo = d.valorOriginal ?? 0;
    const cb = d.cambio ?? 1;
    const l = await prisma.lancamento.create({
      data: {
        containerId,
        data: d.data ?? new Date(),
        descricao: d.descricao,
        categoria: d.categoria ?? 'Outro',
        moeda: d.moeda ?? 'BRL',
        valorOriginal: vo,
        cambio: cb,
        valorBRL: d.valorBRL ?? vo * cb,
      },
    });
    res.json(l);
  })
);

app.put(
  '/api/lancamentos/:id',
  auth,
  rota(async (req, res) => {
    const id = idDaRota(req);
    const d = validar(schemaLancamento.partial(), req.body);
    // data e obrigatoria no banco: null aqui significa "nao mexer", nao "limpar".
    if (d.data === null) delete d.data;
    const l = await prisma.lancamento.update({ where: { id }, data: d });
    res.json(l);
  })
);

app.delete(
  '/api/lancamentos/:id',
  auth,
  rota(async (req, res) => {
    await prisma.lancamento.delete({ where: { id: idDaRota(req) } });
    res.json({ ok: true });
  })
);

/* ---- Saude ---- */
// Consulta o banco de verdade: o healthcheck do Railway so aprova o deploy se a app
// conversa com o Postgres. Durante o desligamento responde 503 para sair do balanceamento.
app.get(
  '/health',
  rota(async (_req, res) => {
    if (desligando) return res.status(503).json({ ok: false, error: 'desligando' });
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ ok: true });
    } catch (e) {
      console.error('Healthcheck: banco indisponivel:', e.message);
      res.status(503).json({ ok: false, error: 'banco indisponível' });
    }
  })
);

/* ---- Erros ---- */
app.use('/api', (_req, res) => res.status(404).json({ error: 'rota não encontrada' }));

// Handler central: traduz erros conhecidos e nunca devolve stack/mensagem interna ao cliente
// (mensagem do Prisma pode conter nome de tabela, coluna e trecho de query).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err instanceof ErroHttp) {
    return res.status(err.status).json({ error: err.message, detalhes: err.detalhes });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'corpo da requisição muito grande' });
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2025') return res.status(404).json({ error: 'not found' });
    // FK: ex. produto para um conteiner que nao existe.
    if (err.code === 'P2003') return res.status(404).json({ error: 'registro relacionado não encontrado' });
  }
  console.error(`Erro em ${req.method} ${req.path}:`, err);
  res.status(500).json({ error: 'erro interno' });
});

/* ---- Boot e desligamento ---- */
let servidor;

async function desligar(sinal) {
  if (desligando) return;
  desligando = true;
  console.log(`${sinal} recebido; fechando servidor...`);
  // Se alguma conexao travar o close, nao segura o processo para sempre.
  setTimeout(() => {
    console.error('Desligamento demorou demais; saindo a forca.');
    process.exit(1);
  }, 10_000).unref();
  try {
    if (servidor) await new Promise((ok) => servidor.close(ok));
    await prisma.$disconnect();
    process.exit(0);
  } catch (e) {
    console.error('Erro ao desligar:', e);
    process.exit(1);
  }
}

process.on('SIGTERM', () => desligar('SIGTERM'));
process.on('SIGINT', () => desligar('SIGINT'));

ensureAdmin()
  .then(() => {
    servidor = app.listen(PORT, () => console.log(`Server on :${PORT}`));
  })
  .catch((e) => {
    console.error('Startup error', e);
    process.exit(1);
  });

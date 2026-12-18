# Controle de Importação

Sistema web para gerenciar múltiplos contêineres de importação: produtos, pagamentos e custo por unidade no Brasil.

## Stack
- Node.js 22 + Express 4
- Prisma 5 + PostgreSQL (migrations versionadas em `prisma/migrations`)
- Auth JWT (usuário admin criado no primeiro boot)
- Frontend HTML/CSS/JS puro em `public/index.html`

## Variáveis de ambiente

| Variável | Obrigatória | O que é |
|---|---|---|
| `DATABASE_URL` | sim | URL do Postgres. **Sem ela o servidor não sobe.** |
| `JWT_SECRET` | sim | Segredo dos tokens, **mínimo 32 caracteres**. Sem ela o servidor não sobe. Gerar: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` |
| `ADMIN_USER` | não | Usuário admin criado no primeiro boot (padrão `admin`). |
| `ADMIN_PASS` | no 1º boot | Senha do admin. Sem ela o admin não é criado (só aviso no log). |
| `CORS_ORIGIN` | não | Origens liberadas no CORS, separadas por vírgula. Vazio = só a própria origem (o front é servido pelo mesmo Express). |
| `PORT` | não | Porta HTTP (o Railway define). |

Modelo em `.env.example` (só placeholders).

## Rodar local

```bash
npm install
# Postgres local (Docker):
docker run -d --name importacao-pg -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=importacao -p 5432:5432 postgres:16
# criar .env a partir do .env.example e apontar DATABASE_URL para esse Postgres
npx prisma migrate deploy
npm start
```

Abrir http://localhost:3000 — login com o `ADMIN_USER`/`ADMIN_PASS` do `.env`.

## Mudar o schema do banco

1. Edite `prisma/schema.prisma`.
2. `npx prisma migrate dev --name descricao-da-mudanca` (contra o banco **local**). Isso cria uma pasta nova em `prisma/migrations/`.
3. Revise o `migration.sql` gerado e faça commit junto com o schema.
4. No deploy, o start roda `prisma migrate deploy` e aplica só as migrations novas.

**Nunca rode `prisma db push` contra produção**: ele altera o banco sem histórico e, com `--accept-data-loss`, pode apagar colunas.

## Deploy no Railway

1. Projeto no Railway com um serviço **PostgreSQL** e o serviço da app ligado a este repositório.
2. Variáveis no serviço da app: `DATABASE_URL` (referência ao Postgres), `JWT_SECRET`, `ADMIN_USER`, `ADMIN_PASS` (e `CORS_ORIGIN` só se outro domínio for chamar a API).
3. O `railway.json` roda `scripts/iniciar-producao.sh`: aplica as migrations (`prisma migrate deploy`, até 5 tentativas) e só então sobe o servidor. **Se o banco não responder, o start falha** e o Railway mantém a versão anterior.
4. O healthcheck do deploy é `GET /health`, que consulta o banco (`SELECT 1`). Responde 503 se o banco estiver fora.

### Passo único: banco que já existia (criado com `db push`)

O banco de produção foi criado com `prisma db push`, sem histórico de migrations. Antes do **primeiro** deploy com esta versão, marque a migration de linha de base como já aplicada, senão o `migrate deploy` tenta criar tabelas que já existem e o start falha:

```bash
# com DATABASE_URL apontando para PRODUÇÃO (ex.: railway run, ou a URL pública do Postgres)
npx prisma migrate diff --from-url "$DATABASE_URL" --to-schema-datamodel prisma/schema.prisma --script
# ^ deve imprimir só "-- This is an empty migration.": prova que o banco bate com o schema.
#   Se mostrar qualquer SQL, PARE e revise antes de seguir.
npx prisma migrate resolve --applied 0_init
```

Isso só grava uma linha na tabela `_prisma_migrations`; não altera dados. Bancos novos (local, staging) não precisam disso: o `migrate deploy` cria tudo.

## Segurança

- Sem segredo ou senha padrão no código; o boot falha sem `DATABASE_URL`/`JWT_SECRET`.
- `/api/login` com limite de 10 tentativas erradas por IP a cada 15 minutos e tempo de resposta igual para usuário existente ou não.
- `helmet` (cabeçalhos de segurança; a CSP permite script inline porque o `index.html` usa), CORS fechado por padrão.
- Entrada validada com `zod`; erros devolvem JSON `{ error, detalhes? }` sem stack nem mensagem interna do banco.
- **Pendência:** a senha de admin e o `JWT_SECRET` padrão antigos continuam no histórico do git. Se o app esteve no ar com eles, troque a senha do admin e o `JWT_SECRET`.

## API

Todas as rotas `/api/*` (menos o login) exigem `Authorization: Bearer <token>`.

| Método | Rota | O que faz |
|---|---|---|
| POST | `/api/login` | `{ username, password }` → `{ token, username }` |
| GET/POST | `/api/containers` | lista / cria contêiner |
| GET/PUT/DELETE | `/api/containers/:id` | detalhe (com produtos e lançamentos) / altera / apaga |
| POST | `/api/containers/:id/produtos` | cria produto |
| PUT/DELETE | `/api/produtos/:id` | altera / apaga produto |
| POST | `/api/containers/:id/lancamentos` | cria lançamento |
| PUT/DELETE | `/api/lancamentos/:id` | altera / apaga lançamento |
| GET | `/health` | `{ ok: true }` se o banco responde; 503 se não |

## Estrutura

- `server.js` — API REST (auth + CRUD + tratamento de erro).
- `prisma/schema.prisma` — modelo `User`, `Container`, `Produto`, `Lancamento`.
- `prisma/migrations/` — migrations versionadas (`0_init` = linha de base).
- `scripts/iniciar-producao.sh` — start do Railway (migrate deploy + servidor).
- `public/index.html` — SPA com dashboard e painel de contêiner (Resumo / Produtos / Lançamentos / Custo por produto / Config).

## Notas
- Usuário admin é criado automaticamente na primeira inicialização (se `ADMIN_PASS` estiver definida).
- Custo por unidade no Brasil é **informado manualmente** em cada produto (sem rateio automático).
- Valores em dinheiro estão em `Float` no banco; migrar para `Decimal` está em avaliação (exige migration de dados).

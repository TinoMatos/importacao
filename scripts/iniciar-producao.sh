#!/bin/sh
# Start de producao (Railway).
# Por que assim: antes o start rodava `prisma db push --accept-data-loss` (podia apagar
# coluna/tabela em silencio) e subia o `node server.js` mesmo se o banco nunca respondesse.
# Agora aplica so as migrations versionadas em prisma/migrations e, se o banco nao responder
# depois de algumas tentativas, sai com erro: o deploy falha visivelmente e o Railway
# mantem a versao anterior no ar, em vez de publicar um servidor sem banco.
set -u

TENTATIVAS=5
i=1
while [ "$i" -le "$TENTATIVAS" ]; do
  if npx prisma migrate deploy; then
    # exec: o node vira o processo principal e recebe o SIGTERM do Railway direto.
    exec node server.js
  fi
  echo "migrate deploy falhou (tentativa $i/$TENTATIVAS)."
  i=$((i + 1))
  [ "$i" -le "$TENTATIVAS" ] && sleep 5
done

echo "ERRO: banco nao respondeu ou migration falhou apos $TENTATIVAS tentativas. Abortando o start."
exit 1

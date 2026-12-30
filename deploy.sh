#!/usr/bin/env bash
# ============================================================================
# deploy.sh — Painel (painel-bff, porta 3015)
#
# Padrão dos projetos da casa: `bash deploy.sh` na raiz do repo.
# Roda LOCALMENTE no host (não faz SSH).
#
# O que faz:
#   1. Carrega o .env da raiz.
#   2. Valida que dist/ existe (fail fast) — o front é buildado fora do container.
#   3. docker compose up -d --force-recreate.
#   4. Healthcheck em http://127.0.0.1:3015/api/health (retry).
#      Falhou? rollback (imagem/compose anterior) e sai != 0.
#
# Variáveis: SKIP_HEALTH=1 pula healthcheck.
# ============================================================================
set -euo pipefail

cd "$(dirname "$0")"

log() { printf '[deploy:pagina] %s\n' "$*"; }

load_env() {
  if [ -f .env ]; then
    set -a
    # shellcheck disable=SC1091
    . ./.env
    set +a
  else
    log "aviso: .env não encontrado"
  fi
}

wait_http() {
  local url="$1" tries="${2:-30}" i code
  for i in $(seq 1 "$tries"); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url" || true)
    if [ "$code" = "200" ]; then
      log "health OK ($url -> $code) em ${i}s"
      return 0
    fi
    sleep 1
  done
  log "ERRO: healthcheck falhou ($url)"
  return 1
}

load_env

# Dependência local do gateway-client: vendor/ é versionado, mas se a árvore
# vier sem ele (ex.: bootstrap antigo), repõe do repositório da casa antes de
# qualquer npm ci. Caminhos do host; silencioso quando já existe.
if [ ! -f vendor/openclaw-gateway-client/dist/index.js ]; then
  for SRC in "$HOME/codigofonte/openclaw-console/packages/gateway-client" \
             /home/alexandre/codigofonte/openclaw-console/packages/gateway-client \
             /data/workspace/projects/codigofonte/openclaw-console/packages/gateway-client; do
    if [ -f "$SRC/dist/index.js" ]; then
      log "vendor/openclaw-gateway-client ausente — reposto de $SRC"
      mkdir -p vendor/openclaw-gateway-client
      cp -r "$SRC/src" "$SRC/dist" "$SRC/package.json" "$SRC/tsconfig.json" vendor/openclaw-gateway-client/
      rm -f vendor/openclaw-gateway-client/src/*.test.ts vendor/openclaw-gateway-client/tsconfig.tsbuildinfo
      break
    fi
  done
fi

TAG="deploy-$(date -u +%Y%m%d-%H%M%S)"
log "iniciando $TAG"

# Fail fast: front precisa estar buildado.
if [ ! -f dist/index.html ]; then
  log "ERRO: dist/index.html não existe — rode 'npm run build' antes."
  exit 1
fi

# Backup do compose atual p/ rollback.
cp -f compose.yaml "/tmp/compose.yaml.bak-$TAG" 2>/dev/null || true

log "subindo container painel-bff (porta 3015)..."
docker compose up -d --force-recreate

if [ "${SKIP_HEALTH:-0}" = "1" ]; then
  log "SKIP_HEALTH=1 — pulando healthcheck"
  exit 0
fi

if wait_http "http://127.0.0.1:3015/api/health" 30; then
  log "deploy OK ($TAG)"
  exit 0
fi

log "ROLLBACK: restaurando compose anterior e recriando..."
docker compose down || true
if [ -f "/tmp/compose.yaml.bak-$TAG" ]; then
  cp -f "/tmp/compose.yaml.bak-$TAG" compose.yaml
  docker compose up -d || true
fi
exit 1

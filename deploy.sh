#!/usr/bin/env bash
# ============================================================================
# deploy.sh — Painel (painel-bff, porta 3015)
#
# Padrão dos projetos da casa: `bash deploy.sh` na raiz do repo.
# Roda LOCALMENTE no host (não faz SSH).
#
# O que faz:
#   1. Sincroniza a branch painel com origin/painel (re-executa se o script mudar).
#   2. Carrega o .env da raiz e garante node/npm (via PATH ou NVM).
#   3. Repõe vendor/openclaw-gateway-client se ausente.
#   4. Instala dependências (npm ci) se node_modules ausente ou lockfile mudou.
#   5. Executa build do frontend (npm run build) e valida dist/index.html.
#   6. docker compose up -d --force-recreate.
#   7. Healthcheck em http://127.0.0.1:3015/api/health (retry).
#      Falhou? rollback (imagem/compose anterior) e sai != 0.
#
# Variáveis:
#   SKIP_GIT_SYNC=1  pula fetch/checkout de origin/painel.
#   FORCE_NPM_CI=1   força execução de npm ci.
#   SKIP_HEALTH=1    pula healthcheck.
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

ensure_node() {
  if command -v npm >/dev/null 2>&1; then
    return 0
  fi

  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$nvm_dir/nvm.sh" ]; then
    set +u
    # shellcheck disable=SC1090
    . "$nvm_dir/nvm.sh"
    set -u
  fi

  if ! command -v npm >/dev/null 2>&1; then
    local latest_bin
    latest_bin=$(ls -1d "$nvm_dir"/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)
    if [ -n "$latest_bin" ] && [ -d "$latest_bin" ]; then
      export PATH="$latest_bin:$PATH"
    fi
  fi

  if ! command -v npm >/dev/null 2>&1; then
    log "ERRO: npm não encontrado no PATH nem no NVM ($nvm_dir)."
    exit 1
  fi
}

sync_git() {
  if [ "${SKIP_GIT_SYNC:-0}" = "1" ]; then
    log "SKIP_GIT_SYNC=1 — pulando sincronização com origin/painel"
    return 0
  fi

  if ! git diff --quiet || ! git diff --cached --quiet; then
    log "ERRO: há alterações locais rastreadas não commitadas — abortando sync."
    exit 1
  fi

  local before_hash after_hash
  before_hash=$(sha256sum deploy.sh | awk '{print $1}')

  log "sincronizando com origin/painel..."
  git fetch origin painel
  git checkout -B painel origin/painel

  after_hash=$(sha256sum deploy.sh | awk '{print $1}')
  if [ "$before_hash" != "$after_hash" ] && [ "${PAINEL_DEPLOY_REEXEC:-0}" != "1" ]; then
    log "deploy.sh atualizado após sync — reexecutando nova versão..."
    PAINEL_DEPLOY_REEXEC=1 SKIP_GIT_SYNC=1 exec bash "$0" "$@"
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

sync_git "$@"
load_env
ensure_node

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
log "iniciando $TAG (commit $(git rev-parse --short HEAD), node $(node -v))"

# Instala dependências apenas se necessário (hash salvo em /tmp p/ não sujar o repo).
LOCK_HASH_FILE="/tmp/painel-deploy-lock.sha256"
CURRENT_LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}')
STORED_LOCK_HASH=""
if [ -f "$LOCK_HASH_FILE" ]; then
  STORED_LOCK_HASH=$(cat "$LOCK_HASH_FILE" 2>/dev/null || true)
fi

if [ ! -d node_modules ] || [ "${FORCE_NPM_CI:-0}" = "1" ] || [ "$CURRENT_LOCK_HASH" != "$STORED_LOCK_HASH" ]; then
  log "instalando dependências (npm ci)..."
  npm ci --prefer-offline --no-audit --no-fund
  printf '%s' "$CURRENT_LOCK_HASH" > "$LOCK_HASH_FILE"
else
  log "dependências em dia (package-lock.json inalterado)"
fi

log "executando build (npm run build)..."
npm run build

# Fail fast: front precisa estar buildado.
if [ ! -f dist/index.html ]; then
  log "ERRO: dist/index.html não existe após npm run build."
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

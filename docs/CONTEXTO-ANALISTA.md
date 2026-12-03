# Contexto do Analista — OpenClaw Console

## O que é

O OpenClaw Console é uma aplicação **independente** (standalone) para administrar agentes e continuar sessões reais do OpenClaw. Não faz parte do monorepo `biblioteca-global` — tem repositório, banco e deploy próprios.

- **Repo:** `git@github.com:alexandretorqueti/openclaw-console.git`
- **Branch de trabalho:** `desenvolvimento`
- **Layout:** `standalone` (não usa `projects/<slug>` do monorepo)

## Arquitetura (camadas)

```
React/Vite (apps/web)
    │ HTTP + SSE, sem segredos
    ▼
Fastify BFF (apps/server)
    │ protocolo WebSocket v4 + identidade de dispositivo
    ▼
OpenClaw Gateway
```

### Pacotes compartilhados

| Pacote | Papel |
|---|---|
| `packages/contracts` | Schemas Zod + tipos públicos (autoridade de validação) |
| `packages/gateway-client` | Transporte WebSocket v4, challenge, assinatura Ed25519, reconexão |
| `packages/client` | Cliente HTTP/SSE do BFF com validação por contrato |
| `apps/server` | BFF Fastify — fronteira de segurança (token, identidade, SSE) |
| `apps/web` | Frontend React/Vite — estado, layout, administração |

## Invariantes que o DEV DEVE respeitar

1. **Propriedade da sessão:** a session key é canônica. Para `agent:programador:dashboard:abc`, o proprietário é `programador`. O BFF canonicaliza antes de chamar `chat.*`/`sessions.*`.
2. **Histórico:** `chat.history` é a fonte permanente. SSE entrega `chat`, `status`, `sessions`. Mensagens do usuário são otimistas. Ao terminar/abortar/falhar, o frontend recarrega.
3. **Segurança:** token e chave privada existem **somente no BFF**. Identidade em `state/device.json` (volume ignorado pelo Git). Gateway exige pareamento real e escopos de operador.
4. **Zod como autoridade:** JSON Schema ou TypeScript são representações, **não** validação suficiente. Todo dado que cruza fronteira passa por schema Zod.
5. **Apps não são bibliotecas:** publique contratos/clientes; não importe `apps/web` dentro de outro produto.

## Build e teste

```bash
npm run build    # typecheck + build de todos os pacotes
npm run test     # testes unitários
```

## Deploy

- **Tipo:** `script` (`deploy.sh` na raiz do repo)
- **Host:** ServerIA (via SSH)
- **Contêiner:** `openclaw-console-app` (porta 6280)
- **Front em produção:** Cloudflare Pages
- **API em produção:** Cloudflare Tunnel → `https://ia.globaltecnologia.net`

## Arquivos-chave

| Caminho | O que é |
|---|---|
| `apps/server/src/` | BFF Fastify — rotas HTTP/SSE, gateway client |
| `apps/web/src/` | Frontend React — telas, estado, componentes |
| `packages/contracts/src/` | Schemas Zod e tipos compartilhados |
| `packages/gateway-client/src/` | Cliente WebSocket do Gateway |
| `docs/API.md` | Referência da API do BFF |
| `docs/ARCHITECTURE.md` | Arquitetura detalhada |
| `docs/OPERATIONS.md` | Operação e troubleshooting |
| `docs/HANDOFF.md` | Handoff de contexto |
| `deploy.sh` | Script de deploy |

## O que NÃO fazer

- **NÃO** mover o projeto para o monorepo `biblioteca-global` — é standalone por decisão.
- **NÃO** expor token/chave privada no frontend.
- **NÃO** importar `apps/web` como biblioteca em outro produto.
- **NÃO** substituir validação Zod por type-check de TypeScript em fronteiras.
- **NÃO** commitar segredos (`.env`, `state/device.json`).

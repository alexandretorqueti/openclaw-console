# Canal WhatsApp por tenant — API do BFF (Biblioteca API / isas-mt)

> Tarefa 1083 (console) · consumo pela Biblioteca API (tarefa 1080).
> Implementação: `apps/server/src/index.ts` (rotas) + `apps/server/src/whatsapp-channel.ts` (mapeamentos/patches puros).

## Invariante

**Só o console (BFF) fala com o Gateway.** A Biblioteca API não acessa o gateway
diretamente: consome exclusivamente estes endpoints HTTP.

**O console NÃO mantém estado de negócio.** O registro `número↔tenant` (qual
número pertence a qual tenant, metadados do cliente, etc.) vive **exclusivamente
no core DB da Biblioteca API**. O console apenas:

- inicia e acompanha o pareamento (QR) por `accountId`;
- lê o estado de conexão (`channels.status`);
- escreve a config do gateway de forma mínima e cirúrgica (`config.patch`):
  `channels.whatsapp.accounts.<accountId>` + `bindings[]` de rota.

O `accountId` é a chave que amarra os dois mundos: a Biblioteca API o escolhe
(ex.: um slug por tenant), o console o usa na config do gateway e no pareamento.

## Autenticação

Mesmo padrão de serviço já usado pela Biblioteca API ↔ console:

- Header: `Authorization: Bearer <OPENCLAW_CONSOLE_TOKEN>`
- Alternativa: query string `?token=<OPENCLAW_CONSOLE_TOKEN>`.
- O token é o mesmo de todas as rotas `/api/*` do BFF; se não estiver
  configurado no BFF, as rotas ficam **sem proteção** (o BFF loga um aviso).

Erro de autenticação: `401` → `{ "error": { "code": "UNAUTHORIZED", "message": "Invalid or missing access token" } }`.

**Sem exposição pública:** estas rotas não devem ser publicadas em tunnel/frontend;
o acesso é apenas da Biblioteca API (rede interna).

## Fluxo recomendado de pareamento

```
1. POST   /login/start            → exibe o QR para o usuário
2. GET    /login/wait  (polling)  → repete até status = "paired" | "expired" | "failed"
3. PUT    /provision             → cria conta + binding (apenas quando paired)
4. GET    /status                → confirma connected=true e agentId
```

- O QR expira (padrão do WhatsApp Web ≈ 60 s, quando o gateway não informa
  `expiresAt`); se `wait` retornar `expired`, repita o `start` para um novo QR.
- `wait` tem espera interna limitada a ~50 s (timeout HTTP ~55 s): se voltar
  `pending`, **consulte de novo** — não segure uma conexão aberta esperando o pareamento.
- `provision` **não** pareia o número: ele só registra a conta e a rota do agente
  na config. Execute-o após o `paired`.

---

## 1. `POST /api/channels/whatsapp/accounts/:accountId/login/start`

Inicia o pareamento QR da conta. Chama o RPC `web.login.start { accountId }`.

**Parâmetros de URL**

| Parâmetro | Restrição |
|---|---|
| `accountId` | `[a-z0-9._-]+` (letras minúsculas, dígitos, ponto, hífen, underscore) |

**Resposta `200`**

```json
{
  "qr": "data:image/png;base64,iVBORw0KGgo…",
  "expiresAt": 1764504000000
}
```

- `qr`: data URL PNG pronta para exibir (o gateway pode devolver `qr` bruto; o BFF
  normaliza para `qr`/`qrDataUrl`).
- `expiresAt`: epoch em **milissegundos** (do gateway; se ausente, `now + 60_000`).

**Erros**

| HTTP | Código | Quando |
|---|---|---|
| 400 | `INVALID_REQUEST` | `accountId` inválido (padrão fora de `[a-z0-9._-]+`) |
| 401 | `UNAUTHORIZED` | token ausente/inválido |
| 502 | `INTERNAL_ERROR` | o gateway não devolveu QR (ex.: sessão já recuperada/`connected: true`, ou plugin sem QR) |
| 503 | `UNAVAILABLE` | gateway desconectado |
| 504 | `TIMEOUT` | RPC expirou |

---

## 2. `GET /api/channels/whatsapp/accounts/:accountId/login/wait`

Consulta o resultado do pareamento iniciado por `start`. Chama
`web.login.wait { accountId, timeoutMs: 50000 }` (timeout HTTP 55 s).

**Resposta `200`**

```json
{ "status": "paired", "phone": "+5511999999999" }
```

| `status` | Significado |
|---|---|
| `pending` | ainda aguardando o scan — **poll de novo** |
| `paired` | pareado; `phone` presente quando recuperável (E.164) |
| `expired` | QR expirou — repita `start` |
| `failed` | falha de pareamento |

Quando `status = "pending"` e o gateway devolve um QR atualizado, o BFF o inclui
como `qr` (data URL) para o front exibir sem novo `start`.

**Erros:** mesmos de `login/start` (400/401/502/503/504).

---

## 3. `GET /api/channels/whatsapp/status`

Estado das contas WhatsApp. Combina `channels.status` (conexão/telefone) com
`config.get` (binding de rota → `agentId`).

**Resposta `200`**

```json
{
  "accounts": [
    { "accountId": "tenant-abc", "connected": true, "phone": "+5511988887777", "agentId": "agente-isa" }
  ]
}
```

- `connected: false` → conta configurada mas não pareada/desconectada.
- `phone` e `agentId` são **opcionais** (ausentes quando não há telefone ou binding).
- Contas sem binding aparecem sem `agentId` (mensagens não roteam a nenhum agente).

**Erros:** 401 / 503 / 504 (gateway).

---

## 4. `PUT /api/channels/whatsapp/accounts/:accountId/provision`

Cria a conta e o binding de rota no gateway via `config.patch`.
**Idempotente**: re-chamada com conta + binding já existentes não duplica nada
(o BFF lê a config, compara e só aplica quando há diff).

**Request**

```json
{ "agentId": "agente-isa", "displayName": "Tenant ABC" }
```

| Campo | Restrição |
|---|---|
| `agentId` | obrigatório, 1–200 chars; **deve existir** no gateway (validado contra `agents.list`) |
| `displayName` | obrigatório, 1–120 chars |

Schema é `strict` — campos extras no body → `400`.

**Efeitos na config do gateway** (patch mínimo e cirúrgico):

- `channels.whatsapp.accounts.<accountId>` = `{ "displayName": …, "enabled": true }`
  (criado apenas se não existir);
- `bindings[]` top-level ganha `{ "agentId": …, "match": { "channel": "whatsapp", "accountId": … } }`
  (apenas se ainda não houver binding para essa conta — arrays de merge patch
  são substituídos inteiros, então o BFF reescreve o array atual + o novo binding).

**Resposta `200`** (sempre, inclusive quando idempotente/nada a fazer)

```json
{ "ok": true, "accountId": "tenant-abc", "agentId": "agente-isa" }
```

**Erros**

| HTTP | Código | Quando |
|---|---|---|
| 400 | `INVALID_REQUEST` | `accountId` inválido; `agentId` inexistente no gateway; `displayName` ausente/`>120` |
| 400 | `VALIDATION_ERROR` | body fora do schema (campos extras, tipo errado) |
| 401 | `UNAUTHORIZED` | token ausente/inválido |
| 502 | `INTERNAL_ERROR` | `config.patch` rejeitado pelo gateway (ex.: baseHash divergente) |
| 503 / 504 | `UNAVAILABLE` / `TIMEOUT` | gateway |

**Idempotência:** sem lock/estado no BFF além de uma **cadeia de escrita
serializada** (config.get + config.patch em sequência única) para evitar corrida
entre provision/delete concorrentes; `baseHash` do snapshot protege a escrita.

---

## 5. `DELETE /api/channels/whatsapp/accounts/:accountId`

Remove a conta e o(s) binding(s) de rota via `config.patch`, preservando todas
as outras contas e bindings.

**Resposta `200`**

```json
{ "ok": true, "accountId": "tenant-abc", "removed": true }
```

- `removed: false` → conta e binding já não existiam (chamada idempotente, nada
  foi aplicado).
- Conta presente mas sem binding (ou vice-versa): o patch remove apenas o que
  existe.

**Erros:** 400 (`INVALID_REQUEST` accountId) / 401 / 502 / 503 / 504.

---

## Tabela de erros do BFF (todas as rotas)

| HTTP | Código | Causa |
|---|---|---|
| 400 | `INVALID_REQUEST` | `accountId` fora de `[a-z0-9._-]+`; validação de negócio (agente inexistente, displayName) |
| 400 | `VALIDATION_ERROR` | body/query fora do schema Zod |
| 401 | `UNAUTHORIZED` | token Bearer ausente ou diferente de `OPENCLAW_CONSOLE_TOKEN` |
| 404 | `NOT_FOUND` | rota inexistente |
| 502 | `INTERNAL_ERROR` | falha do RPC/`config.patch` no gateway (máscaras gerais do BFF) |
| 503 | `UNAVAILABLE` | gateway desconectado |
| 504 | `TIMEOUT` | RPC do gateway expirou (padrão 30 s; `wait` 55 s) |

Formato: `{ "error": { "code": …, "message": … } }` (`VALIDATION_ERROR` inclui `issues[]`).

## Notas de integração (Biblioteca API)

1. **Polling de `wait`:** intervalo de 2–5 s é suficiente; pare o polling ao
   receber `paired`/`expired`/`failed`. Ao expirar, chame `start` de novo para
   novo QR.
2. **`provision` só após `paired`** — provisionar antes não faz o número
   "ligar"; apenas reserva a conta e a rota.
3. **`agentId`** deve ser um agente já criado no gateway (visível em
   `GET /api/agents`); a mensagem testada da conta roteia para esse agente via
   binding de rota `match: { channel: "whatsapp", accountId }`.
4. **DELETE é seguro** para outras contas: apenas a conta e os bindings dela
   são removidos; a sessão WhatsApp em si é descartada pelo plugin do gateway.
5. Não persista no console: qualquer dado do tenant (número, nome do cliente)
   deve morar no core DB da Biblioteca API, usando `accountId` como chave.

## Referências

- `docs/channels/whatsapp.md` (OpenClaw) — contas em `channels.whatsapp.accounts.<id>`.
- `docs/gateway/protocol.md` / `docs/gateway/config-agents.md` (OpenClaw) — RPCs e shape dos bindings.
- `docs/API.md` (este repo) — API geral do BFF e autenticação.

# Evidências — Subtarefa 1 (postdeploy-90963550 / tarefa 1493)

**Sondagem:** 2027-01-02 ~02:5x UTC (= 2027-01-01 23:5x GMT-3), via `ssh serveria-bridge` ao ServerIA. Somente leitura; zero diff de código (`git status --short` limpo no worktree).

## (a) Repositório `/home/alexandre/codigofonte/openclaw-console`

- Branch: `desenvolvimento`; HEAD = **ab6d93a** ("Merge fix/deploy-npm-path-nvm…") — âncora confirmada.
- `apps/server/src/watchdog.ts`: contagens grep > 0 → HANG_TIMEOUT_MS=4, abortRun=3, RESUME_MAX=9, finalRunIds=6.
  - L64: `export const HANG_TIMEOUT_MS = 5 * 60_000;` (porta d18542f do painel).
- `apps/server/src/stale-runs.ts`: lastSeen=**0**, last_seen=**0**; âncora presente na linha 72: `const lastSignal = Math.max(updatedAt, lastActivityAt);`.

→ Critérios funcionais 1–4 presentes no código-fonte; correção RAIZ heartbeat last-seen ausente como esperado pelo finding.

## (b) Container produção `openclaw-console-app` (:6280)

- Status: **Up ~7 hours (healthy)**; `GET http://127.0.0.1:6280/healthz` → **HTTP 200**.
- `docker exec … grep -c apps/server/dist/watchdog.js`: HANG_TIMEOUT_MS=**4**, abortRun=**2**, RESUME_MAX=**9**, finalRunIds=**5** — todos > 0 ✅.
- `dist/stale-runs.js`: lastSeen=**0**, last_seen=**0**; linha 43: `const lastSignal = Math.max(updatedAt, lastActivityAt);` presente ✅.

Logs brutos preservados em `/tmp/subt1-src.log` e `/tmp/subt1-dist.log` no host de execução da sondagem.

## Veredito do aceite

| Critério | Resultado |
|---|---|
| Contagens dist/watchdog.js > 0 (HANG/abortRun/RESUME/finalRunIds) | ✅ 4 / 2 / 9 / 5 |
| stale-runs src+dist com lastSeen/last_seen = 0 e lastSignal presente | ✅ 0 + âncora L72(src)/L43(dist) |
| healthz 200 + container Up(healthy) | ✅ HTTP 200, "Up ~7 hours (healthy)" |

Estado funcional confirmado: watchdog nos critérios 1–4 EM produção; heartbeat RAIZ ainda AUSENTE (incoerência de proveniência registrada pelo Monitor permanece válida). Nenhuma alteração de código necessária nesta subtarefa — verificação pura.

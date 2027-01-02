# Procedência real do batch deploy-9ddf9001 — correção pós-deploy RunWatchdog

**Doc de registro (proveniência).** Criado pela subtarefa 2 da tarefa corretiva `postdeploy-90963550-1493` (batch `deploy-9ddf9001`, projeto 19). Objetivo: documentar a procedência REAL do que foi entregue/deployado, porque o encerramento das tarefas no Motor v3 estava incoerente com os entregáveis. Sem alteração de código funcional.

## 1. Incoerência de registro no projeto 19

As tarefas abaixo foram encerradas como **`succeeded` com zero entregáveis próprios**:

| Tarefa | external_id / referência | Encerramento | Evidência de ausência |
|---|---|---|---|
| 1493 | `postdeploy-98e04006-1473-high-1798767897570` | `succeeded`, 0 subtarefas | `deploy_requests` **#822** (`requested_commit=4c455d87…`) |
| 1522 | `postdeploy-6f5b8732-1492-high-1798811927261` | `succeeded`, diff zero — terceira ocorrência consecutiva (#817 na 1492, #822 na 1493, #823 agora) | `deploy_requests` **#823** (mesmo commit) |

Detalhes da verificação (banco Motor `biblioteca-global-mysql:3308`/database `projeto_640`, conforme finding do Monitor):

- Zero linhas em `subtarefas WHERE tarefa_id IN (1493, 1522)`; nenhuma tarefa substituta RAIZ no projeto 12 para o heartbeat last-seen.
- O `requested_commit=4c455d87…` dos dois deploy_requests é **pai direto de `77cec0ea`** — que é exatamente o commit esperado do batch — e pertencia a entregues de outra tarefa (`postdeploy-b2215ca8-1478`). Ou seja: os commits apontados já eram ancestrais da base antes das tarefas "sucederem".
- Verificado neste repo com git: `git merge-base --is-ancestor 4c455d87 origin/painel@31056ec` → exit code **0** (é ancestral); `git log -1 4c455d87` = *"Merge commit 'efdba738…' into HEAD"*; `git cat-file -p 77cec0ea` confirma `parent 4c455d877de85ad28fb72e1b352f6af703c89921`.

**Conclusão:** o registro do batch é incoerente com a proveniência real ("falsa promoção", mesmo padrão das duas rodadas anteriores). Isso NÃO significa defeito funcional remanescente em produção — ver §2.

## 2. Procedência substantiva da correção do RunWatchdog (projeto 12)

O objetivo funcional está satisfeito, mas a origem material é o projeto **12 (`openclaw-console`)**, não as tarefas do projeto 19:

- Fonte canônica: `openclaw-console/apps/server/src/watchdog.ts`, branch `desenvolvimento` @ **`ab6d93a`**, que porta o commit **`d18542f`** do painel (*"motor-v3: tarefa task-p19-1442, subtarefa 1"*, +954 linhas de `watchdog.ts(+test)` no repo painel).
- Critérios implementados e presentes na fonte/produção (re-verificados pela subtarefa 1 desta mesma tarefa; ver `docs/EVIDENCIAS-subtarefa1-verificacao-producao.md`):
  1. Timer de hang duro com `abortRun` + nudge (`HANG_TIMEOUT_MS = 5 * 60_000`; chamada `abortRun`).
  2. Nudge em estado `aborted` com cota compartilhada `RESUME_MAX=2` contabilizada em `state.resumeTimes`.
  3. Guarda pós-final em `error` tratando `runId` divergente (`finalRunIds`) — "Critério 4 … runId DIVERGENTE".
- Deploy real: runtime **`openclaw-console-app` em ServerIA:6280** (container hígido, `/healthz` → HTTP 200; contagens grep > 0 em `apps/server/dist/watchdog.js`: HANG_TIMEOUT_MS=4, abortRun=2, RESUME_MAX=9, finalRunIds=5). A delegação ao projeto 12 teve deploy_request #830 marcado `failed`, mas o container foi reconstruído depois com o código — daí a produção estar correta apesar do registro falho.

## 3. O painel NÃO contém nem deve reimplantar stale-runs/watchdog

O repo **painel** tem papel de **proxy** para o console antigo/runtime real:

- `src/server/index.ts` roda em modo `'proxy-old-console'`: proxy genérico `/api/*` e pass-through `/api/watchdog/motor-sessions*` montado ANTES do requireAuth humano, repassando o `Authorization` do chamador sem manter registro local.
- Não existe `stale-runs.ts` nem cópia viva de watchdog no src do painel (apenas módulos locais do contrato MotorSessionRegistry como fonte canônica da interface, conforme Opção A registrada na memória/decisão do agente em 2026-12-31 — doc `docs/DECISAO-MOTOR-WATCHDOG.md`; esse arquivo vive nos worktrees/branches do lineage task-p19-1443, não neste snapshot da base).
- Portanto: qualquer correção funcional de RunWatchdog/stale-runs pertence ao projeto 12 (`openclaw-console`) e ao runtime :6280; reimplementá-la no painel seria fora de escopo e regressão arquitetural.

## 4. Política anti-reincidência

Para todo o lineage desta tarefa corretiva (e recomenda-se estender a tarefas pós-deploy futuras):

> **Nenhuma tarefa deste lineage pode ser encerrada como `succeeded` sem diff próprio não-vazio OU evidência externa explícita** (ex.: commit real referenciado + verificação empírica documentada) **de que o objetivo substantivo foi satisfeito.**
> Encerrar com zero subtarefas apontando `requested_commit` para commits já ancestrais da base é registro inválido — deve gerar finding/bloqueio, não promoção.

Estado alvo atual (para consulta rápida): watchdog critérios 1–4 ✅ EM PRODUÇÃO via projeto 12 @ ab6d93a / container :6280; heartbeat RAIZ last-seen ❌ AUSENTE em src+dist do console antigo (lastSeen/last_seen = 0 ocorrências; âncora `const lastSignal = Math.max(updatedAt, lastActivityAt);` intacta) — pendência legítima registrada pelo Monitor, sem substituta criada ainda.

---

*Documento gerado em 2027-01-01 23:5x GMT-3 pela subtarefa 2 (`postdeploy-90963550-…-2856/a1`). Evidências brutas de produção: `/tmp/subt1-src.log`, `/tmp/subt1-dist.log` no host de execução da sondagem e `docs/EVIDENCIAS-subtarefa1-verificacao-producao.md`. Nenhum segredo contido.*

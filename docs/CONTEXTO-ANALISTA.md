# Contexto do Analista — Painel

Ponto de entrada para análise de tarefas deste projeto. Código, contratos e configuração vigente prevalecem sobre este resumo.

## Identidade e escopo

- Projeto: **Painel** — console web de gerenciamento dos agentes OpenClaw da Global Tecnologia (nova versão, sucedendo o openclaw-console histórico).
- **Standalone**: repositório, branch e BFF próprios; NÃO faz parte do monorepo `biblioteca-global` e não usa `projects/<slug>` nem ambiente da ISA.
- **Repo:** `git@github.com:alexandretorqueti/openclaw-console.git`, branch de trabalho `painel` (remoto compartilhado com o console antigo por decisão do Alexandre; repo dedicado é pendência de decisão futura).
- **Cânone no host ServerIA:** `/home/alexandre/codigofonte/painel` (visível ao Motor como `/data/workspace/projects/codigofonte/painel`; bind presente no compose do serviço `api` do projeto `biblioteca-blue`).
- **Agente dono:** `programador-pleno` (slug do workspace `openclawconsole`). Dono do produto: Alexandre.
- Segredos nunca entram no repo, em prompts ou em logs — somente env var/arquivo local fora do versionamento.

## Arquitetura (fonte: `ARCHITECTURE.md` na raiz)

- **VSA (Vertical Slice Architecture) + Schema-First (Zod).**
- Frontend: React 19 + Vite 8 (`src/layouts`, `src/features/*`, `src/shared`); BFF: Express 5 em `src/server/index.ts` (porta dev default 3001).
- Cada feature = pasta autocontida em `src/features/<nome>/` com `schema.ts` (Zod, única fonte de verdade), `bff.ts` (router Express), `<Nome>View.tsx` e teste de contrato.
- **Regras de ouro:** fatias nunca importam entre si; fatias prontas são somente leitura; `shared/` e `layouts/` só com autorização explícita; toda entrada/saída validada por Zod; 1 tarefa = 1 fatia nova registrada em `src/server/index.ts`.

## Comandos e verificação obrigatória

- Build: `npm run build` (tsc -b + vite build).
- Testes: `npx vitest run` (contratos por fatia; ambiente Node do host via nvm — em SSH não-interativo: `export PATH="$HOME/.nvm/versions/node/v26.8.1/bin:$PATH"`).
- Dev: BFF Express na `PORT` (default 3001); frontend Vite em 5173 (proxy `/api` → túnel do BFF canônico).
- Nenhuma tarefa se considera concluída sem typecheck + testes + diff inspecionado; UI valida-se no browser.

## Fluxo e Git

- Branch de trabalho do projeto: `painel`. O Motor cria worktrees/branches `motor-v3-work/*` derivados de `painel` (semente `git branch motor-v3-work/integration-task-<id> painel`) e integra na branch da tarefa antes da promoção.
- Deploy do painel ainda SEM pipeline automatizado definido (`deploy_kind=manual`): produção não é blue-green da biblioteca; decisões de deploy são exclusivas do Alexandre.

## Fontes obrigatórias por tema

- Arquitetura/convenções: `ARCHITECTURE.md` (raiz).
- Estado do projeto e memória de trabalho: workspace do agente (`/data/workspace/projects/agentes/openclawconsole` — `AGENTS.md`, `MEMORY.md`, `memory/`).
- Infraestrutura (binds do Motor, containers): `/data/workspace/INFRA.md` + memória do agente devops.

## Riscos e limitações conhecidos (para o Analista não reinventar)

- O bind do repo no container do Motor foi adicionado em 30/12/2026 — qualquer falha nova de "repo inacessível/not a valid object name" indica container recriado sem o mount, não erro do código do painel.
- `vite.config.ts` e `src/server/*` podem ter mudanças locais não commitiadas de outros fluxos; confira `git status` antes de tocar.
- Scripts `typecheck`/`test` no package.json são dívida registrada (pendem de tarefa dedicada).

## Atualização deste arquivo

Somente a revisão final de uma tarefa deve registrar conhecimento confirmado aqui, na branch de integração (nunca direto na base durante a análise), associado à tarefa e sem duplicar entradas.

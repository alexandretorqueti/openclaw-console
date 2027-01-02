# Arquitetura do Projeto: painel (BFF + Web)

Este projeto usa **Vertical Slice Architecture (VSA)** com **Contratos Estritos (Schema-First)**.
O objetivo é permitir que novas funcionalidades sejam adicionadas ou alteradas com risco mínimo de regressão em partes já prontas.

## 1. Estrutura de Pastas

```text
src/
├── server/
│   ├── index.ts                  # Bootstrap do BFF (Express, porta dev padrão 3015).
│   │                             # Registra as rotas das features e monta as rotas locais
│   │                             # (/api/channels, /api/openclaw-config — routes-openclaw.ts);
│   │                             # o resto de /api/* segue em proxy para o console antigo.
│   ├── routes-openclaw.ts        # Única fonte de verdade de /api/channels + /api/openclaw-config.
├── layouts/                      # App Shells (Header, Sidebar, {children}). Sem regra de negócio.
├── shared/
│   ├── openclaw-client/          # Cliente HTTP/SSE/WS base para falar com o OpenClaw.
│   ├── ui/                       # Componentes puros de UI (tema escuro). Sem chamadas de API.
│   └── utils/                    # Config (.env), logger, helpers genéricos.
└── features/                     # Fatias verticais 100% autocontidas (1 pasta = 1 caso de uso).
    └── <nome-da-feature>/
        ├── schema.ts             # Contrato Zod (única fonte de verdade para BFF e UI).
        ├── bff.ts                # Router/Handler Express da fatia.
        ├── <Nome>View.tsx        # Componente React específico da fatia.
        └── test.ts               # Teste isolado de contrato (Vitest).
```

## 2. Regras de Ouro (Contenção para Agentes de IA)

1. **Isolamento entre Fatias:** Uma pasta em `src/features/A/` **NUNCA** pode importar arquivos de `src/features/B/`.
2. **Fatias Prontas são Somente Leitura:** Não modifique fatias existentes que não fazem parte da tarefa atual.
3. **Proteção de `shared/` e `layouts/`:** Não altere `src/shared/` ou `src/layouts/` sem autorização explícita. Se precisar de um comportamento específico, implemente dentro da fatia atual.
4. **Schema-First:** Toda entrada e saída do `bff.ts` deve ser validada com os schemas Zod definidos em `schema.ts`. Os tipos TypeScript do frontend devem ser inferidos (`z.infer<typeof ...>`) desse mesmo arquivo.
5. **1 Tarefa = 1 Fatia:** Ao criar uma funcionalidade nova, crie apenas uma nova pasta em `src/features/` e registre a rota em `src/server/index.ts`.

## 3. Convenção de Idiomas (PT × EN)

- **Código: 100% em inglês.** Pastas em `src/features/`, nomes de arquivos, componentes, schemas/tipos, props, funções, variáveis, chaves de estilo (CSS) e IDs de navegação usam exclusivamente termos em EN. Ex.: `list-agents/AgentSelect.tsx`, `SessionListView`, `manage-connections/ConnectionsView.tsx`.
- **Rotas da API (`/api/*`): em inglês.** Ex.: `/api/sessions`, `/api/agents`.
- **Textos de UI exibidos ao usuário final: PT-BR.** Labels, mensagens de erro visíveis, títulos de seções e textos de ajuda permanecem em português.
- **Versionamento do cache IndexedDB (`list-sessions/sessionCache.ts`):** DB `openclaw-painel`, versão **2** em diante; object store ativo é **`sessions-list`** (EN). O store legado PT **`sessoes-list`** (v1) é removido automaticamente no `onupgradeneeded` do upgrade v1→v2 — perda de dados aceitável por design (cache TTL curto, ver `CACHE_TTL_MS_PADRAO`). Esse literal PT em `sessionCache.ts` é exceção documentada desta seção, mesma finalidade da regra do proxy abaixo.
- **Exceção documentada (retrocompatibilidade do proxy):** `src/server/index.ts` e `vite.config.ts` mantêm regras de *rewrite* que mapeiam caminhos legados PT do console antigo (`/api/agentes` → `/api/agents`, `/api/sessoes` → `/api/sessions`) para não quebrar consumidores do túnel existente. Esses literais PT são contrato legado do proxy, não código novo; não renomear sem plano de migração do console antigo.

## 4. Verificação Obrigatória

Antes de considerar qualquer tarefa concluída, rode:
- `npm run typecheck` (sem erros de TypeScript)
- `npm run test` (todos os testes de contrato passando)

## 4. Fluxo Dev pós-migração task-p19-1406

O dev não usa mais middleware no Vite: `vite.config.ts` só faz **proxy** de `/api` → BFF local na porta **3015**. O BFF é a única fonte de verdade das rotas `/api/*` (locais ou via proxy ao upstream); não existe cópia dessas rotas no dev-server do Vite.

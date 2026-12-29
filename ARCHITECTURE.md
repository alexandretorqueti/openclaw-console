# Arquitetura do Projeto: painel (BFF + Web)

Este projeto usa **Vertical Slice Architecture (VSA)** com **Contratos Estritos (Schema-First)**.
O objetivo é permitir que novas funcionalidades sejam adicionadas ou alteradas com risco mínimo de regressão em partes já prontas.

## 1. Estrutura de Pastas

```text
src/
├── server/
│   └── index.ts                  # Bootstrap do BFF (Express). Só registra rotas das features.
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

## 3. Verificação Obrigatória

Antes de considerar qualquer tarefa concluída, rode:
- `npm run typecheck` (sem erros de TypeScript)
- `npm run test` (todos os testes de contrato passando)

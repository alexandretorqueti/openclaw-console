# @alexandretorqueti/openclaw-gateway-client (cópia local de desenvolvimento)

Código-fonte copiado de openclaw-console/packages/gateway-client em 2026-12-30.
Esta pasta é **versionada no git de propósito**: o Motor cria worktrees git e
um `file:../fora-do-repo` não resolve nesses worktrees (npm ci gera symlink
pendurado → TS2307 no typecheck do baseline; bloqueio #5454, task-p19-1408).

Conteúdo: src (sem testes), package.json, tsconfig.json e dist pré-buildado
(é o dist que o painel consome via main/types).

Regras da cópia:
- NÃO incluir `src/*.test.ts` — eles usam node:test/tsx; o vitest do painel
  capturaria o arquivo e falharia com "No test suite found".
- NÃO incluir `tsconfig.tsbuildinfo` (artefato de build local).

Para atualizar: recopiar src + package.json + tsconfig + dist de openclaw-console
e rodar `npm run build` aqui (requer `ws`+`@types/ws`; no host eles vêm do
node_modules raiz do openclaw-console).

# Painel — Console web dos agentes OpenClaw (Global Tecnologia)

## Fluxo de desenvolvimento

O BFF dedicado (`src/server/index.ts`, porta **3015**) é a única fonte de verdade das rotas `/api/*`: ele serve o front buildado, faz proxy do que não tem rota local para o console antigo e monta as rotas `/api/channels` + `/api/openclaw-config` (`src/server/routes-openclaw.ts`).

No dev, `npm run dev` sobe os dois processos em paralelo:

| Processo | Porta | Papel |
| --- | --- | --- |
| BFF Express (`tsx src/server/index.ts`) | 3015 | Rotas `/api/*` locais + proxy ao upstream |
| Vite dev server | 5173 | Front com HMR; apenas **proxy** de `/api` → `http://127.0.0.1:3015` |

O `vite.config.ts` atual NÃO carrega mais nenhum middleware/rewrite próprio (os ~425 linhas com rewrites PT→EN e as rotas openclaw foram removidos na task-p19-1406) — não existe manutenção dupla dessas rotas.

## Template original (React + TypeScript + Vite)

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

## React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

## Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])

```

You can also install [eslint-plugin-react-x](https://npmx.dev/package/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://npmx.dev/package/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from 'eslint-plugin-react-x'
import reactDom from 'eslint-plugin-react-dom'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs['recommended-typescript'],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json'],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
])

```

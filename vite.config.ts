import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(() => ({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // O BFF local (src/server/index.ts, porta dev padrão 3015) é a única fonte de verdade:
      // ele aplica os rewrites PT→EN (/api/agentes→/api/agents, /api/sessoes→/api/sessions),
      // injeta o token ao fazer upstream e monta as rotas /api/channels + /api/openclaw-config.
      '/api': {
        target: 'http://127.0.0.1:3015',
        changeOrigin: true,
      },
    },
  },
}));

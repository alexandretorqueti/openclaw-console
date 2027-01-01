import 'dotenv/config';
import express from 'express';
import cors from 'cors';

const app = express();
const PORT = Number(process.env.PORT) || 3001;

app.use(cors());
app.use(express.json());

// Rota básica de verificação do BFF
app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'painel-bff',
    timestamp: new Date().toISOString(),
  });
});

// Registro de fatias (features) entra aqui
// Ex: app.use('/api/sessions', listSessionsRouter);

app.listen(PORT, () => {
  console.log(`[BFF] rodando em http://localhost:${PORT}`);
});

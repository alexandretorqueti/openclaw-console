import { GatewayClient } from '@alexandretorqueti/openclaw-gateway-client';

const gatewayUrl = process.env.OPENCLAW_GATEWAY_URL ?? 'ws://openclaw:18789';
const token = process.env.OPENCLAW_GATEWAY_TOKEN?.trim();

if (!token) {
  throw new Error('OPENCLAW_GATEWAY_TOKEN é obrigatório no .env');
}

export const gateway = new GatewayClient({
  url: gatewayUrl,
  token,
  clientVersion: '0.1.0',
  locale: 'pt-BR',
  userAgent: 'painel-bff/0.1.0',
  reconnect: true,
  scopes: ['operator.read', 'operator.write', 'operator.admin'],
});

export function rpc<T>(method: string, params?: unknown): Promise<T> {
  return gateway.request<T>(method, params);
}

export function startOpenClaw(): void {
  void gateway.start().catch((err: unknown) => {
    console.error('[OpenClaw] falha inicial na conexão:', err);
  });
}

import { describe, it, expect } from 'vitest';
import {
  buildSnippet,
  matchSessionMetadata,
  matchSessionTranscript,
  type SearchableHistoryMessage,
} from './search';
import type { SessionItem } from './schema';

const baseSession: SessionItem = {
  key: 'agent:main:dashboard:chat-01',
  agentId: 'main',
  title: 'Chat 01',
  label: 'Chat 01',
  state: 'idle',
  archived: false,
  pinned: false,
  unread: false,
  hasActiveRun: false,
  contextPercent: 10,
};

describe('busca de sessões por nome, conteúdo e comandos', () => {
  it('encontra pelo nome ignorando acentos e maiúsculas', () => {
    const session: SessionItem = { ...baseSession, label: 'Configuração do servidor' };
    const match = matchSessionMetadata(session, 'configuracao');
    expect(match?.source).toBe('title');
  });

  it('encontra pelo conteúdo das mensagens do chat', () => {
    const messages: SearchableHistoryMessage[] = [
      { role: 'user', content: 'Oi, verifica a memória do host' },
      { role: 'assistant', content: 'A memória RAM está em 62% de uso.' },
    ];
    const match = matchSessionTranscript(messages, 'memoria ram');
    expect(match?.source).toBe('message');
    expect(match?.snippet).toContain('memória RAM');
  });

  it('encontra comandos slash enviados no chat', () => {
    const messages: SearchableHistoryMessage[] = [
      { role: 'user', content: '/model vllm/gpt-oss-20b' },
      { role: 'assistant', content: 'Modelo atualizado.' },
    ];
    const match = matchSessionTranscript(messages, '/model');
    expect(match?.source).toBe('command');
    expect(match?.snippet).toContain('/model vllm/gpt-oss-20b');
  });

  it('encontra comandos e saídas de ferramentas (role tool)', () => {
    const messages: SearchableHistoryMessage[] = [
      {
        role: 'tool',
        toolName: 'exec',
        content: 'docker compose restart vllm\nContainer openclaw-vllm Started',
      },
    ];
    const match = matchSessionTranscript(messages, 'docker compose restart');
    expect(match?.source).toBe('command');
    expect(match?.toolName).toBe('exec');
    expect(match?.snippet).toContain('docker compose restart');
  });

  it('encontra pelo nome da ferramenta (toolName)', () => {
    const messages: SearchableHistoryMessage[] = [
      { role: 'tool', toolName: 'kubectl_get_pods', content: 'ok' },
    ];
    const match = matchSessionTranscript(messages, 'kubectl');
    expect(match?.source).toBe('command');
    expect(match?.toolName).toBe('kubectl_get_pods');
  });

  it('recorta trecho relevante ao redor do termo encontrado', () => {
    const longText =
      'Texto introdutório bem longo antes do comando principal para testar o recorte /abort agora mesmo e continuar depois';
    const snippet = buildSnippet(longText, '/abort', 40);
    expect(snippet).toContain('/abort');
    expect(snippet.length).toBeLessThanOrEqual(42);
  });
});

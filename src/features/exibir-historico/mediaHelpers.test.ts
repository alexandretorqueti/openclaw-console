import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './schema';
import {
  detectPendingBackgroundMediaTask,
  extractInlineMediaAttachments,
  isInternalBackgroundWakeMessage,
} from './mediaHelpers';

function msg(overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>): ChatMessage {
  return overrides;
}

describe('exibir-historico/mediaHelpers', () => {
  it('detecta tarefa de image_generate em andamento enquanto aguarda conclusão', () => {
    const history: ChatMessage[] = [
      msg({ id: 'u1', role: 'user', content: 'me mande uma imagem de um lago' }),
      msg({
        id: 't1',
        role: 'tool',
        toolName: 'image_generate',
        status: 'completed',
        createdAt: 1798564424189,
        content:
          'Background task started for image generation (66cf12ce-09a9-419f-bd4e-b2f3e921680b). Wait for the completion event.',
      }),
    ];

    const pending = detectPendingBackgroundMediaTask(history);
    expect(pending).toEqual({
      kind: 'image',
      label: 'Gerando imagem em segundo plano…',
      taskId: '66cf12ce-09a9-419f-bd4e-b2f3e921680b',
      startedAt: 1798564424189,
    });
  });

  it('limpa o estado pendente assim que o assistente entrega a imagem', () => {
    const history: ChatMessage[] = [
      msg({ id: 'u1', role: 'user', content: 'me mande uma imagem de um lago' }),
      msg({
        id: 't1',
        role: 'tool',
        toolName: 'image_generate',
        status: 'completed',
        content:
          'Background task started for image generation (66cf12ce-09a9-419f-bd4e-b2f3e921680b).',
      }),
      msg({
        id: 'wake1',
        role: 'user',
        content: '[chat.history omitted: message too large]',
      }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: 'Pronto, aqui está a imagem.',
        attachments: [
          {
            kind: 'image',
            url: '/api/media/file/tool-image-generation/qwen_00017.png',
            source: 'tool-image-generation/qwen_00017.png',
          },
        ],
      }),
    ];

    expect(detectPendingBackgroundMediaTask(history)).toBeNull();
  });

  it('oculta mensagens internas de wake de tarefa em segundo plano', () => {
    expect(
      isInternalBackgroundWakeMessage(
        msg({
          id: 'w1',
          role: 'user',
          content: '[chat.history omitted: message too large]',
        }),
      ),
    ).toBe(true);

    expect(
      isInternalBackgroundWakeMessage(
        msg({
          id: 'w2',
          role: 'user',
          content:
            'A background task completed. Use this result to reply to the user in your normal assistant voice.',
        }),
      ),
    ).toBe(true);

    expect(
      isInternalBackgroundWakeMessage(
        msg({
          id: 'u1',
          role: 'user',
          content: 'me mande uma imagem',
        }),
      ),
    ).toBe(false);
  });

  it('extrai MEDIA:/data/.openclaw/media/... como attachment inline sem duplicar', () => {
    const raw = msg({
      id: 'a1',
      role: 'assistant',
      content:
        'Pronto, Alexandre.\n\nMEDIA:/data/.openclaw/media/tool-image-generation/qwen_00017.png',
    });

    const parsed = extractInlineMediaAttachments(raw);
    expect(parsed.content).toBe('Pronto, Alexandre.');
    expect(parsed.attachments).toEqual([
      {
        kind: 'image',
        url: '/api/media/file/tool-image-generation/qwen_00017.png',
        source: 'tool-image-generation/qwen_00017.png',
      },
    ]);
  });
});

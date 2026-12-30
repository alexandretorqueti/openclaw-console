import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './schema';
import { groupToolRuns, type HistoryRenderItem } from './HistoricoView';

function msg(
  overrides: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>,
): ChatMessage {
  return overrides;
}

const tool = (id: string): ChatMessage =>
  msg({ id, role: 'tool', content: `comando ${id}`, toolName: 'exec' });
const user = (id: string): ChatMessage =>
  msg({ id, role: 'user', content: `usuario ${id}` });
const assistant = (id: string): ChatMessage =>
  msg({ id, role: 'assistant', content: `resposta ${id}` });

// Estouro defensivo: se vier run em vez de mensagem, o teste falha com mensagem clara.
function msgId(item: HistoryRenderItem | undefined): string {
  if (!item) throw new Error('item ausente');
  if ('items' in item) throw new Error(`esperava mensagem, veio tool-run (${item.items.length})`);
  return item.id;
}

const toolItem = (id: string) => expect.objectContaining({ id });

describe('exibir-historico/groupToolRuns', () => {
  it('lista vazia produz run vazio (nenhum item)', () => {
    expect(groupToolRuns([])).toEqual([]);
  });

  it('colapsa run no início, mantendo o restante na ordem', () => {
    const out = groupToolRuns([tool('t1'), tool('t2'), user('u1'), assistant('a1')]);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ type: 'tool-run', items: [toolItem('t1'), toolItem('t2')] });
    expect(msgId(out[1])).toBe('u1');
    expect(msgId(out[2])).toBe('a1');
  });

  it('colapsa run no meio entre mensagens não-tool', () => {
    const out = groupToolRuns([user('u1'), tool('t1'), tool('t2'), assistant('a1')]);
    expect(out).toHaveLength(3);
    expect(msgId(out[0])).toBe('u1');
    expect(out[1]).toMatchObject({ type: 'tool-run', items: [toolItem('t1'), toolItem('t2')] });
    expect(msgId(out[2])).toBe('a1');
  });

  it('colapsa run no fim da conversa', () => {
    const out = groupToolRuns([user('u1'), assistant('a1'), tool('t1'), tool('t2')]);
    expect(out).toHaveLength(3);
    expect(msgId(out[0])).toBe('u1');
    expect(msgId(out[1])).toBe('a1');
    expect(out[2]).toMatchObject({ type: 'tool-run', items: [toolItem('t1'), toolItem('t2')] });
  });

  it('runs separados por mensagem não-tool não se fundem', () => {
    const out = groupToolRuns([tool('t1'), tool('t2'), user('u1'), tool('t3')]);
    expect(out).toHaveLength(3);
    expect(out[0]).toMatchObject({ type: 'tool-run', items: [toolItem('t1'), toolItem('t2')] });
    expect(msgId(out[1])).toBe('u1');
    expect(out[2]).toMatchObject({ type: 'tool-run', items: [toolItem('t3')] });
  });

  it('mensagem única de tool vira um run de um item', () => {
    const out = groupToolRuns([user('u1'), tool('t1'), assistant('a1')]);
    expect(out).toHaveLength(3);
    expect(msgId(out[0])).toBe('u1');
    expect(out[1]).toMatchObject({ type: 'tool-run', items: [toolItem('t1')] });
    expect(msgId(out[2])).toBe('a1');
  });

  it('preserva exatamente a ordem original dos itens não-tool', () => {
    const input = [user('u1'), tool('t1'), assistant('a1'), tool('t2'), tool('t3'), user('u2')];
    const out = groupToolRuns(input);
    const ids = out.flatMap((item) =>
      'items' in item ? [`run:${item.items.length}`] : [item.id],
    );
    expect(ids).toEqual(['u1', 'run:1', 'a1', 'run:2', 'u2']);
  });
});

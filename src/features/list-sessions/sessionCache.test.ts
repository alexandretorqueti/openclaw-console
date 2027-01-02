import { describe, it, expect } from 'vitest';
import {
  loadAgentCache,
  saveAgentCache,
  upsertCachedSession,
  patchCachedSession,
  removeCachedSession,
  isCacheFresh,
  setSessionCacheStore,
  mergeSessions,
  removeSessionByKey,
} from './sessionCache';
import type { SessionItem } from './schema';

// Store em memória para testes (mesma interface do IndexedDB real).
const createMemoryStore = (): Map<string, unknown> => new Map();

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

describe('cache local das listas de sessões por agente', () => {
  it('saveAgentCache + loadAgentCache fazem roundtrip do registro completo', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    const gravado = await saveAgentCache('ag-1', {
      sessions: [baseSession],
      nextOffset: 50,
      hasMore: true,
    });
    expect(gravado).toBe(true);

    const read = await loadAgentCache('ag-1');
    expect(read?.sessions).toHaveLength(1);
    expect(read?.nextOffset).toBe(50);
    expect(read?.hasMore).toBe(true);
    expect(typeof read?.savedAt).toBe('number');
  });

  it('loadAgentCache devolve null para agente sem cache', async () => {
    setSessionCacheStore({ read: async () => undefined, write: async () => true });
    const read = await loadAgentCache('ag-vazio');
    expect(read).toBeNull();
  });

  it('upsertCachedSession substitui sessão da mesma key e reordena por recência', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    await saveAgentCache('ag-up', {
      sessions: [
        { ...baseSession, key: 'k-a', updatedAt: 100 },
        { ...baseSession, key: 'k-b', updatedAt: 200 },
      ],
    });

    const ok = await upsertCachedSession('ag-up', {
      ...baseSession,
      key: 'k-a',
      title: 'Chat A atualizado',
      updatedAt: 300,
    });

    expect(ok).toBe(true);
    const read = await loadAgentCache('ag-up');
    expect(read?.sessions).toHaveLength(2); // substituiu k-a em vez de duplicar
    expect(read?.sessions[0]?.key).toBe('k-a'); // mais recente primeiro após upsert
    expect(read?.sessions[0]?.title).toBe('Chat A atualizado');
  });

  it('removeCachedSession remove a sessão da key sem afetar as demais', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    await saveAgentCache('ag-rm', {
      sessions: [
        { ...baseSession, key: 'k-x', updatedAt: 10 },
        { ...baseSession, key: 'k-y', updatedAt: 20 },
      ],
      nextOffset: 40,
      hasMore: true,
    });

    const ok = await removeCachedSession('ag-rm', 'k-x');
    expect(ok).toBe(true);
    const read = await loadAgentCache('ag-rm');
    expect(read?.sessions.map((s) => s.key)).toEqual(['k-y']); // só k-x saiu
    expect(read?.nextOffset).toBe(40); // metadados preservados após remoção
    expect(read?.hasMore).toBe(true);
  });

  it('upsertCachedSession sobre registro inexistente grava entrada não-fresca (força fetch remoto)', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    const ok = await upsertCachedSession('ag-frio', { ...baseSession, key: 'k-nova' });
    expect(ok).toBe(true);

    const read = await loadAgentCache('ag-frio');
    expect(read?.sessions.map((s) => s.key)).toEqual(['k-nova']); // sessão presente no registro
    expect(isCacheFresh(read)).toBe(false); // escrita parcial sem base nunca re-fresca o TTL
  });

  it('upsertCachedSession sobre registro existente preserva o savedAt anterior (não re-fresca)', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    const savedAtOld = Date.now() - 120_000; // registro fora do TTL (60s)
    mem.set('ag-pres', {
      sessions: [{ ...baseSession, key: 'k-velha', updatedAt: 10 }],
      nextOffset: 7,
      hasMore: true,
      savedAt: savedAtOld,
    });

    const ok = await upsertCachedSession('ag-pres', { ...baseSession, key: 'k-nova', updatedAt: 20 });
    expect(ok).toBe(true);

    const read = await loadAgentCache('ag-pres');
    expect(read?.savedAt).toBe(savedAtOld); // frescor original intocado pela escrita parcial
    expect(read?.nextOffset).toBe(7); // metadados do registro existente preservados
    expect(read?.hasMore).toBe(true);
    expect(read?.sessions.map((s) => s.key)).toEqual(['k-nova', 'k-velha']); // merge/order por recência mantidos
    expect(isCacheFresh(read)).toBe(false); // expirado continua expirado ⇒ fetch remoto não é pulado
  });

  it('removeCachedSession com registro existente preserva o savedAt (não re-fresca)', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    const savedAtOld = Date.now() - 120_000;
    mem.set('ag-rm-pres', {
      sessions: [
        { ...baseSession, key: 'k-x', updatedAt: 10 },
        { ...baseSession, key: 'k-y', updatedAt: 20 },
      ],
      savedAt: savedAtOld,
    });

    const ok = await removeCachedSession('ag-rm-pres', 'k-x');
    expect(ok).toBe(true);
    const read = await loadAgentCache('ag-rm-pres');
    expect(read?.sessions.map((s) => s.key)).toEqual(['k-y']);
    expect(read?.savedAt).toBe(savedAtOld); // mesma regra de escrita parcial do upsert
    expect(isCacheFresh(read)).toBe(false);
  });

  it('removeCachedSession sem registro válido é no-op (não escreve nada)', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    const ok = await removeCachedSession('ag-rm-vazio', 'k-qualquer');
    expect(ok).toBe(true); // contrato current: sem registro ⇒ nada a remover, nunca falha
    expect(mem.has('ag-rm-vazio')).toBe(false); // nenhuma escrita feita
    expect(await loadAgentCache('ag-rm-vazio')).toBeNull();
  });

  it('isCacheFresh distingue registro dentro e fora do TTL', () => {
    const freshEntry = { sessions: [baseSession], savedAt: Date.now() };
    const staleEntry = { sessions: [baseSession], savedAt: Date.now() - 120_000 };

    expect(isCacheFresh(freshEntry)).toBe(true); // dentro do TTL padrão de 60s
    expect(isCacheFresh(staleEntry)).toBe(false); // fora da janela
    expect(isCacheFresh(null)).toBe(false); // sem entrada nunca fresh
    expect(isCacheFresh(staleEntry, 300_000)).toBe(true); // TTL maior inclui o registro
  });

  it('payload corrompido vira cache perdido (null) na leitura', async () => {
    setSessionCacheStore({ read: async () => ({ sessions: [{ key: 'x' }] }), write: async () => true });
    const read = await loadAgentCache('ag-corrompido');
    expect(read).toBeNull(); // item inválido ⇒ registro inteiro descartado
  });

  it('sem IndexedDB o módulo não lança: leitura null e escrita no-op', async () => {
    setSessionCacheStore(null); // restaura o store padrão (no-op sem indexedDB no ambiente Node)

    const read = await loadAgentCache('ag-sem-idb');
    expect(read).toBeNull(); // sem IDB ⇒ cache perdido, nunca lança

    const gravado = await saveAgentCache('ag-sem-idb', {
      sessions: [baseSession],
    });
    expect(gravado).toBe(false); // no-op sem IDB — nunca lança

    const upsertOk = await upsertCachedSession('ag-sem-idb', baseSession);
    expect(upsertOk).toBe(false); // write no-op falha silenciosamente — nunca lança
  });

  it('mergeSessions substitui por key e ordena por recência', () => {
    const oldSession: SessionItem = { ...baseSession, key: 'k-1', updatedAt: 10 };
    const newVersion: SessionItem = { ...baseSession, key: 'k-1', updatedAt: 99, title: 'Nova' };
    const otherSession: SessionItem = { ...baseSession, key: 'k-2', updatedAt: 50 };

    const result = mergeSessions([oldSession], [newVersion, otherSession]);

    expect(result).toHaveLength(2); // k-1 substituída em vez de duplicada
    expect(result[0]?.key).toBe('k-1'); // mais recente primeiro (versão 99)
    expect(result[0]?.title).toBe('Nova');
  });

  it('removeSessionByKey remove só a chave informada', () => {
    const list: SessionItem[] = [
      { ...baseSession, key: 'a' },
      { ...baseSession, key: 'b' },
      { ...baseSession, key: 'c' },
    ];

    expect(removeSessionByKey(list, 'b').map((s) => s.key)).toEqual(['a', 'c']);
    expect(list).toHaveLength(3); // entrada original intacta (função pura)
  });

  // Regressão pós-deploy (task-p19-1407): store assíncrono com latência não-nula (5ms)
  const createAsyncStore = (mem: Map<string, unknown>, delayMs = 5) => ({
    read: async (id: string) => {
      await new Promise((r) => setTimeout(r, delayMs));
      return mem.get(id);
    },
    write: async (id: string, entry: unknown) => {
      await new Promise((r) => setTimeout(r, delayMs));
      mem.set(id, entry);
      return true;
    },
  });

  it('CENARIO_1_RACE: com store assíncrono (5ms), aguardar upsertCachedSession antes do loadAgentCache preserva a nova sessão', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore(createAsyncStore(mem, 5));

    await saveAgentCache('main', {
      sessions: [{ ...baseSession, key: 'agent:main:dashboard:old', updatedAt: 100 }],
    });

    const ok = await upsertCachedSession('main', {
      ...baseSession,
      key: 'agent:main:dashboard:new',
      updatedAt: 200,
    });
    expect(ok).toBe(true);

    const read = await loadAgentCache('main');
    const loadedKeys = read?.sessions.map((s) => s.key) ?? [];
    expect(loadedKeys).toContain('agent:main:dashboard:new');
    expect(loadedKeys).toContain('agent:main:dashboard:old');
  });

  it('CENARIO_2_COLD_CREATE: upsert em cache frio com store assíncrono (5ms) não fica isCacheFresh=true com list parcial', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore(createAsyncStore(mem, 5));

    const ok = await upsertCachedSession('main', {
      ...baseSession,
      key: 'agent:main:dashboard:new',
      updatedAt: 200,
    });
    expect(ok).toBe(true);

    const read = await loadAgentCache('main');
    expect(read?.sessions.map((s) => s.key)).toEqual(['agent:main:dashboard:new']);
    expect(isCacheFresh(read)).toBe(false); // força fetch remoto para recuperar demais sessões

    // Revalidação remota traz a list completa e volta a marcar o cache como freshEntry
    await saveAgentCache('main', {
      sessions: [
        { ...baseSession, key: 'agent:main:dashboard:new', updatedAt: 200 },
        { ...baseSession, key: 'agent:main:dashboard:old', updatedAt: 100 },
      ],
    });
    const revalidated = await loadAgentCache('main');
    expect(isCacheFresh(revalidated)).toBe(true);
    expect(revalidated?.sessions.map((s) => s.key)).toEqual([
      'agent:main:dashboard:new',
      'agent:main:dashboard:old',
    ]);
  });

  // --- patchCachedSession (entrega da subtarefa 1): edições parciais fora de rename/upsert completo ---

  it('patchCachedSession aplica merge parcial por key e preserva as demais sessoes', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    await saveAgentCache('ag-patch', {
      sessions: [
        { ...baseSession, key: 'k-a', updatedAt: 200, model: 'antigo', unread: true },
        { ...baseSession, key: 'k-b', updatedAt: 100 },
      ],
      nextOffset: 30,
      hasMore: false,
    });

    const ok = await patchCachedSession('ag-patch', 'k-a', { model: 'novo', modelProvider: 'x' });
    expect(ok).toBe(true);

    const read = await loadAgentCache('ag-patch');
    const ka = read?.sessions.find((s) => s.key === 'k-a');
    expect(ka?.model).toBe('novo'); // patch aplicado
    expect(ka?.modelProvider).toBe('x');
    expect(ka?.unread).toBe(true); // campos fora do patch preservados
    expect(ka?.title).toBe('Chat 01');
    expect(read?.sessions).toHaveLength(2); // k-b intacta
    expect(read?.sessions.find((s) => s.key === 'k-b')?.updatedAt).toBe(100);
    expect(read?.nextOffset).toBe(30); // metadados preservados
    expect(read?.hasMore).toBe(false);
  });

  it('patchCachedSession em key inexistente é no-op sem lançar', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    await saveAgentCache('ag-pmiss', { sessions: [{ ...baseSession, key: 'k-a' }] });
    const antes = JSON.stringify(mem.get('ag-pmiss'));

    const ok = await patchCachedSession('ag-pmiss', 'k-que-nao-existe', { model: 'novo' });
    expect(ok).toBe(false); // no-op sinalizado, sem exceção
    expect(JSON.stringify(mem.get('ag-pmiss'))).toBe(antes); // registro intocado
  });

  it('patchCachedSession sem registro ou com registro invalido é no-op', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    await expect(patchCachedSession('ag-pvazio', 'k-a', { model: 'novo' })).resolves.toBe(false); // registro ausente

    mem.set('ag-pcorrupto', { sessions: [{ key: 'x' }] }); // item inválido ⇒ entry inválida
    await expect(patchCachedSession('ag-pcorrupto', 'k-a', { model: 'novo' })).resolves.toBe(false); // fail-closed, não grava
    expect(mem.get('ag-pcorrupto')).toEqual({ sessions: [{ key: 'x' }] }); // payload corrompido intocado
  });

  it('patchCachedSession falha-fechado: patch que invalida a entry não é gravado', async () => {
    const mem = createMemoryStore();
    setSessionCacheStore({
      read: async (id) => mem.get(id),
      write: async (id, entry) => { mem.set(id, entry); return true; },
    });

    await saveAgentCache('ag-pinv', { sessions: [{ ...baseSession, key: 'k-a' }] });
    const antes = mem.get('ag-pinv');

    const ok = await patchCachedSession('ag-pinv', 'k-a', { state: 'bugiganga' as never });
    expect(ok).toBe(false); // revalidação Zod recusa ⇒ nada gravado
    expect(mem.get('ag-pinv')).toEqual(antes); // registro permanece o original válido
  });

  it('patchCachedSession nunca lança quando o store falha', async () => {
    setSessionCacheStore({
      read: async () => { throw new Error('leitura quebrada'); },
      write: async () => { throw new Error('escrita quebrada'); },
    });

    await expect(patchCachedSession('ag-perr', 'k-a', { model: 'novo' })).resolves.toBe(false);
  });

  // --- Migração IndexedDB v1→v2 coberta indiretamente via testes acima + documentação em ARCHITECTURE.md §3 ---
});

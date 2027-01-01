import { describe, it, expect } from 'vitest';
import {
  QUEUE_CHANGED_EVENT,
  QUEUE_STORAGE_KEY,
  QUEUE_TTL_MS,
  loadPersistedQueue,
  parsePersistedQueue,
  queueClear,
  queueClearAll,
  queueEnqueue,
  queueFinishRun,
  queueFlushState,
  queueMarkRunStarted,
  queueNext,
  queuePending,
  queueRemove,
  queueReturnToIdle,
  reconcileQueueFromStorage,
  savePersistedQueue,
  subscribeQueueChanges,
  type QueueMap,
} from './messageQueue';
import type { SessionQueue } from './schema';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

const NOW = 1_700_000_000_000;

function seed(...items: Array<[string, number]>): QueueMap {
  let map: QueueMap = {};
  for (const [text, offset] of items) {
    map = queueEnqueue(map, 'sessao-1', { id: text, text, sentAt: NOW + offset }, NOW);
  }
  return map;
}

describe('messageQueue — enqueue/ordenação FIFO', () => {
  it('enfileira itens com id, text, sentAt e anexos preservados', () => {
    const map = queueEnqueue(
      {},
      's1',
      {
        id: 'a1',
        text: 'olá   mundo',
        sentAt: NOW,
        attachments: [{ name: 'x.png', mimeType: 'image/png', content: 'Zm9v' }],
      },
      NOW,
    );
    expect(queuePending(map, 's1')).toEqual([
      {
        id: 'a1',
        text: 'olá mundo',
        sentAt: NOW,
        attachments: [{ name: 'x.png', mimeType: 'image/png', content: 'Zm9v' }],
      },
    ]);
    expect(queueFlushState(map, 's1')).toBe('IDLE');
  });

  it('mantém ordem FIFO por sentAt com empates na ordem de inserção', () => {
    const map = seed(['m3', 30], ['m1', 10], ['m2', 10]);
    expect(queuePending(map, 'sessao-1').map((i) => i.id)).toEqual(['m1', 'm2', 'm3']);
  });

  it('filas são independentes por sessão', () => {
    let map = queueEnqueue({}, 's1', { id: 'a', text: 'um', sentAt: NOW }, NOW);
    map = queueEnqueue(map, 's2', { id: 'b', text: 'dois', sentAt: NOW }, NOW);
    expect(queuePending(map, 's1').map((i) => i.id)).toEqual(['a']);
    expect(queuePending(map, 's2').map((i) => i.id)).toEqual(['b']);
  });

  it('enqueue é idempotente por id na mesma sessão', () => {
    let map = queueEnqueue({}, 's1', { id: 'dup', text: 'primeiro', sentAt: NOW }, NOW);
    map = queueEnqueue(map, 's1', { id: 'dup', text: 'repetido', sentAt: NOW + 5 }, NOW);
    expect(queuePending(map, 's1')).toHaveLength(1);
    expect(queuePending(map, 's1')[0].text).toBe('primeiro');
  });

  it('ignora texto vazio ou só espaços (normalização)', () => {
    const map = queueEnqueue({}, 's1', { id: 'e', text: '   \n\t ' , sentAt: NOW }, NOW);
    expect(map).toEqual({});
  });

  it('não muta o mapa de entrada (função pura)', () => {
    const original: QueueMap = {};
    queueEnqueue(original, 's1', { id: 'a', text: 'oi', sentAt: NOW }, NOW);
    expect(original).toEqual({});
  });
});

describe('messageQueue — remove/clear', () => {
  it('remove item pendente pelo id', () => {
    let map = seed(['a', 1], ['b', 2], ['c', 3]);
    map = queueRemove(map, 'sessao-1', 'b', NOW);
    expect(queuePending(map, 'sessao-1').map((i) => i.id)).toEqual(['a', 'c']);
  });

  it('remove de id inexistente não altera o mapa (mesma referência)', () => {
    const map = seed(['a', 1]);
    expect(queueRemove(map, 'sessao-1', 'zzz', NOW)).toBe(map);
  });

  it('clear esvazia a sessão inclusive inflight e estado de flush', () => {
    let map = seed(['a', 1], ['b', 2]);
    map = queueNext(map, 'sessao-1', NOW).map;
    map = queueClear(map, 'sessao-1', NOW);
    expect(map['sessao-1']).toBeUndefined();
    expect(queueFlushState(map, 'sessao-1')).toBe('IDLE');
  });

  it('clearAll esvazia todas as sessões', () => {
    let map: QueueMap = queueEnqueue({}, 's1', { id: 'a', text: 'um', sentAt: NOW }, NOW);
    map = queueEnqueue(map, 's2', { id: 'b', text: 'dois', sentAt: NOW }, NOW);
    expect(queueClearAll(map, NOW)).toEqual({});
  });
});

describe('messageQueue — máquina de estados do flush', () => {
  it('next em IDLE com itens → SENDING com item inflight', () => {
    const map = seed(['a', 1], ['b', 2]);
    const { map: nextMap, item } = queueNext(map, 'sessao-1', NOW);
    expect(item?.id).toBe('a');
    expect(queueFlushState(nextMap, 'sessao-1')).toBe('SENDING');
    expect(nextMap['sessao-1'].inflightItem?.id).toBe('a');
    expect(queuePending(nextMap, 'sessao-1').map((i) => i.id)).toEqual(['b']);
  });

  it('next em fila vazia ou estado não-IDLE não altera nada', () => {
    const empty = queueNext({}, 's1', NOW);
    expect(empty.item).toBeUndefined();
    expect(empty.map).toEqual({});

    let map = seed(['a', 1], ['b', 2]);
    const advanced = queueNext(map, 'sessao-1', NOW);
    map = advanced.map;
    const again = queueNext(map, 'sessao-1', NOW);
    expect(again.item).toBeUndefined();
    expect(again.map).toBe(map);
  });

  it('ciclo completo IDLE → SENDING → WAITING_RUN → IDLE → próximo item', () => {
    let map = seed(['a', 1], ['b', 2]);
    const first = queueNext(map, 'sessao-1', NOW);
    map = first.map;
    expect(first.item?.id).toBe('a');

    map = queueMarkRunStarted(map, 'sessao-1', NOW);
    expect(queueFlushState(map, 'sessao-1')).toBe('WAITING_RUN');

    map = queueFinishRun(map, 'sessao-1', NOW);
    expect(queueFlushState(map, 'sessao-1')).toBe('IDLE');
    expect(map['sessao-1'].inflightItem).toBeUndefined();

    const second = queueNext(map, 'sessao-1', NOW);
    expect(second.item?.id).toBe('b');
  });

  it('transições fora da ordem são ignoradas (idempotência de estado)', () => {
    let map = seed(['a', 1]);
    map = queueFinishRun(map, 'sessao-1', NOW); // IDLE: não deveria mudar
    expect(queueFlushState(map, 'sessao-1')).toBe('IDLE');
    const advanced = queueNext(map, 'sessao-1', NOW);
    map = advanced.map;
    map = queueMarkRunStarted(map, 'sessao-1', NOW);
    map = queueMarkRunStarted(map, 'sessao-1', NOW); // duplicado: mantém WAITING_RUN
    expect(queueFlushState(map, 'sessao-1')).toBe('WAITING_RUN');
    const semInflight = { ...map['sessao-1'], inflightItem: undefined };
    map = { ...map, ['sessao-1']: semInflight }; // slot WAITING_RUN sem item em voo
    map = queueReturnToIdle(map, 'sessao-1', NOW); // sem inflight: permanece no-op
    expect(queueFlushState(map, 'sessao-1')).toBe('WAITING_RUN');
  });

  it('returnToIdle devolve o inflight para a frente da fila (SENDING → IDLE)', () => {
    let map = seed(['a', 1], ['b', 2]);
    map = queueNext(map, 'sessao-1', NOW).map;
    expect(queueFlushState(map, 'sessao-1')).toBe('SENDING');
    map = queueReturnToIdle(map, 'sessao-1', NOW);
    expect(queueFlushState(map, 'sessao-1')).toBe('IDLE');
    expect(map['sessao-1'].inflightItem).toBeUndefined();
    expect(queuePending(map, 'sessao-1').map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('returnToIdle também funciona a partir de WAITING_RUN (run terminou em erro)', () => {
    let map = seed(['a', 1], ['b', 2]);
    map = queueNext(map, 'sessao-1', NOW).map; // SENDING com item 'a' em voo
    map = queueMarkRunStarted(map, 'sessao-1', NOW); // WAITING_RUN (envio aceito)
    expect(queueFlushState(map, 'sessao-1')).toBe('WAITING_RUN');
    map = queueReturnToIdle(map, 'sessao-1', NOW);
    expect(queueFlushState(map, 'sessao-1')).toBe('IDLE');
    expect(map['sessao-1'].inflightItem).toBeUndefined();
    expect(queuePending(map, 'sessao-1').map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('returnToIdle é no-op quando flush já está IDLE ou não há inflight', () => {
    const idle = seed(['a', 1]); // IDLE sem inflight
    const afterNoop = queueReturnToIdle(idle, 'sessao-1', NOW);
    expect(afterNoop).toBe(idle);
    expect(queuePending(afterNoop, 'sessao-1').map((i) => i.id)).toEqual(['a']);

    let map = seed(['a', 1], ['b', 2]);
    map = queueNext(map, 'sessao-1', NOW).map; // SENDING com item em voo
    map = queueReturnToIdle(map, 'sessao-1', NOW); // → IDLE (item devolvido)
    const again = queueReturnToIdle(map, 'sessao-1', NOW); // IDLE: segunda chamada no-op
    expect(again).toBe(map);
  });

  it('terminal de erro com item em WAITING_RUN devolve o slot à frente da fila (WAITING_RUN → IDLE)', () => {
    // Caminho real do onTerminal(state='error') na tarefa postdeploy-b2215ca8:
    // envio aceito pelo gateway (queueMarkRunStarted → WAITING_RUN), run termina em
    // erro e a consolidação usa queueReturnToIdle — que ANTES do fix só aceitava
    // flush === 'SENDING' e virava no-op para WAITING_RUN, travando a fila.
    let map = seed(['a', 1], ['b', 2]);
    map = queueNext(map, 'sessao-1', NOW).map; // SENDING, item 'a' em voo
    map = queueMarkRunStarted(map, 'sessao-1', NOW); // WAITING_RUN (run iniciado)
    expect(queueFlushState(map, 'sessao-1')).toBe('WAITING_RUN');

    const afterError = queueReturnToIdle(map, 'sessao-1', NOW + 1000);

    expect(queueFlushState(afterError, 'sessao-1')).toBe('IDLE');
    expect(afterError['sessao-1'].inflightItem).toBeUndefined();
    // Item devolvido À FRENTE da fila: próximo drain reenvia exatamente o item que falhou.
    expect(queuePending(afterError, 'sessao-1').map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('sessão com fila esgotada some do mapa após finishRun', () => {
    let map = seed(['a', 1]);
    map = queueNext(map, 'sessao-1', NOW).map;
    map = queueMarkRunStarted(map, 'sessao-1', NOW);
    map = queueFinishRun(map, 'sessao-1', NOW);
    expect(map['sessao-1']).toBeUndefined();
  });
});

describe('messageQueue — persistência (localStorage)', () => {
  it('salva e carrega round-trip pela chave painel:chat-queue:v1', () => {
    const storage = createMemoryStorage();
    let map: QueueMap = queueEnqueue({}, 's1', { id: 'a', text: 'oi', sentAt: NOW }, NOW);
    map = queueEnqueue(map, 's1', { id: 'b', text: 'tudo bem?', sentAt: NOW + 1 }, NOW);
    savePersistedQueue(map, storage);

    expect(storage.getItem(QUEUE_STORAGE_KEY)).toBeTruthy();
    const loaded = loadPersistedQueue(storage, NOW);
    expect(queuePending(loaded, 's1').map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('remove a chave quando todas as filas ficam vazias', () => {
    const storage = createMemoryStorage();
    const map = queueEnqueue({}, 's1', { id: 'a', text: 'oi', sentAt: NOW }, NOW);
    savePersistedQueue(map, storage);
    savePersistedQueue(queueClear(map, 's1', NOW), storage);
    expect(storage.getItem(QUEUE_STORAGE_KEY)).toBeNull();
  });

  it('expira itens e sessões além do TTL no parse', () => {
    const stale = {
      s1: {
        sessionKey: 's1',
        items: [
          { id: 'old', text: 'velha', sentAt: NOW - QUEUE_TTL_MS - 1 },
          { id: 'fresh', text: 'nova', sentAt: NOW - 1000 },
        ],
        flush: 'IDLE',
        updatedAt: NOW - 1000,
      },
      s2: {
        sessionKey: 's2',
        items: [{ id: 'x', text: 'conteúdo', sentAt: NOW - 1000 }],
        flush: 'IDLE',
        updatedAt: NOW - QUEUE_TTL_MS - 1,
      },
    };
    const parsed = parsePersistedQueue(JSON.stringify(stale), NOW);
    expect(parsed.s2).toBeUndefined();
    expect(queuePending(parsed, 's1').map((i) => i.id)).toEqual(['fresh']);
  });

  it('sobrevive a JSON corrompido, tipos errados e shape inválido', () => {
    expect(parsePersistedQueue('{json quebrado', NOW)).toEqual({});
    expect(parsePersistedQueue('null', NOW)).toEqual({});
    expect(parsePersistedQueue('"string"', NOW)).toEqual({});
    expect(parsePersistedQueue('[1,2,3]', NOW)).toEqual({});
    expect(
      parsePersistedQueue(
        JSON.stringify({ s1: { sessionKey: 's1', items: 'não-é-array', flush: 'IDLE', updatedAt: NOW } }),
        NOW,
      ),
    ).toEqual({});
    expect(
      parsePersistedQueue(
        JSON.stringify({ s1: { sessionKey: 's1', items: [], flush: 'BOGUS', updatedAt: NOW } }),
        NOW,
      ),
    ).toEqual({});
  });

  it('normaliza texto no parse e descarta itens com texto vazio ou id duplicado', () => {
    const raw = JSON.stringify({
      s1: {
        sessionKey: 's1',
        items: [
          { id: 'a', text: '  espaço   dup  ', sentAt: NOW },
          { id: 'b', text: '   ', sentAt: NOW },
          { id: 'a', text: 'duplicado', sentAt: NOW },
        ],
        flush: 'IDLE',
        updatedAt: NOW,
      },
    });
    const parsed = parsePersistedQueue(raw, NOW);
    expect(queuePending(parsed, 's1')).toEqual([
      { id: 'a', text: 'espaço dup', sentAt: NOW },
    ]);
  });

  it('sanear inconsistências de estado: flush não-IDLE sem inflight vira IDLE', () => {
    const raw = JSON.stringify({
      s1: {
        sessionKey: 's1',
        items: [{ id: 'a', text: 'oi', sentAt: NOW }],
        flush: 'WAITING_RUN',
        updatedAt: NOW,
      },
    });
    const parsed = parsePersistedQueue(raw, NOW);
    expect(queueFlushState(parsed, 's1')).toBe('IDLE');
  });

  it('inflight expirado derruba o estado para IDLE', () => {
    const raw = JSON.stringify({
      s1: {
        sessionKey: 's1',
        items: [],
        flush: 'WAITING_RUN',
        inflightItem: { id: 'a', text: 'velha', sentAt: NOW - QUEUE_TTL_MS - 1 },
        updatedAt: NOW - 1000,
      },
    });
    const parsed = parsePersistedQueue(raw, NOW);
    expect(parsed.s1).toBeUndefined();
  });

  it('loadPersistedQueue não lança sem storage ou com storage vazio', () => {
    expect(loadPersistedQueue(undefined, NOW)).toEqual({});
    expect(loadPersistedQueue(createMemoryStorage(), NOW)).toEqual({});
  });
});

describe('messageQueue — sincronização cross-tab (reconcile)', () => {
  const makeQueue = (overrides: Partial<SessionQueue> = {}): SessionQueue => ({
    sessionKey: 's1',
    items: [{ id: 'a', text: 'oi', sentAt: NOW }],
    flush: 'IDLE',
    updatedAt: NOW - 5000,
    ...overrides,
  });

  it('snapshot remoto mais recente vence a fila local', () => {
    const prev: QueueMap = {};
    const local: QueueMap = { s1: makeQueue({ updatedAt: NOW - 5000 }) };
    const remote: QueueMap = {
      s1: { ...makeQueue({ items: [{ id: 'z', text: 'nova aba', sentAt: NOW }], updatedAt: NOW - 100 }) },
    };
    const merged = reconcileQueueFromStorage(local, prev, remote, NOW);
    expect(queuePending(merged, 's1').map((i) => i.id)).toEqual(['z']);
  });

  it('fila local mais nova que o último snapshot conhecido é preservada', () => {
    const persistedAt: QueueMap = { s1: makeQueue({ updatedAt: NOW - 5000 }) };
    const local: QueueMap = {
      s1: makeQueue({ items: [{ id: 'a', text: 'oi', sentAt: NOW }, { id: 'b', text: 'acréscimo local', sentAt: NOW + 1 }], updatedAt: NOW - 1000 }),
    };
    const remote: QueueMap = { s1: makeQueue({ updatedAt: NOW - 5000 }) };
    const merged = reconcileQueueFromStorage(local, persistedAt, remote, NOW);
    expect(merged).toBe(local);
  });

  it('remoção remota (outra aba esvaziou) limpa a sessão local quando local é mais antiga', () => {
    const persistedAt: QueueMap = { s1: makeQueue({ updatedAt: NOW - 5000 }) };
    const local: QueueMap = { s1: makeQueue({ updatedAt: NOW - 5000 }) };
    const merged = reconcileQueueFromStorage(local, persistedAt, {}, NOW);
    expect(merged.s1).toBeUndefined();
  });

  it('sessão não tocada permanece intacta e referência é estável sem mudanças', () => {
    const local: QueueMap = { s1: makeQueue() };
    expect(reconcileQueueFromStorage(local, {}, {}, NOW)).toBe(local);
    const otherRemote: QueueMap = { s2: makeQueue({ sessionKey: 's2' }) };
    const merged = reconcileQueueFromStorage(local, {}, otherRemote, NOW);
    expect(merged.s1).toBe(local.s1);
    expect(merged.s2).toBeDefined();
  });
});

describe('messageQueue — notificação interna (mesma aba)', () => {
  it('emite notificação para assinantes em cada caminho de escrita persistido', () => {
    const store = createMemoryStorage();
    const events: QueueMap[] = [];
    const unsubscribe = subscribeQueueChanges((snapshot) => {
      events.push(snapshot);
    });

    try {
      // 1. enqueue
      let state = queueEnqueue({}, 's1', { id: 'id-1', text: 'msg 1' }, NOW);
      savePersistedQueue(state, store);
      expect(events).toHaveLength(1);
      expect(queuePending(events[0], 's1').map((i) => i.id)).toEqual(['id-1']);

      // 2. enqueue segundo item + remove
      state = queueEnqueue(state, 's1', { id: 'id-2', text: 'msg 2' }, NOW + 1);
      savePersistedQueue(state, store);
      expect(events).toHaveLength(2);

      state = queueRemove(state, 's1', 'id-2', NOW + 2);
      savePersistedQueue(state, store);
      expect(events).toHaveLength(3);
      expect(queuePending(events[2], 's1').map((i) => i.id)).toEqual(['id-1']);

      // 3. queueNext (IDLE → SENDING)
      let nextResult = queueNext(state, 's1', NOW + 3);
      state = nextResult.map;
      savePersistedQueue(state, store);
      expect(events).toHaveLength(4);
      expect(events[3].s1?.inflightItem?.id).toBe('id-1');

      // 4. queueReturnToIdle (SENDING → IDLE, devolve item à frente)
      state = queueReturnToIdle(state, 's1', NOW + 4);
      savePersistedQueue(state, store);
      expect(events).toHaveLength(5);
      expect(events[4].s1?.flush).toBe('IDLE');
      expect(queuePending(events[4], 's1').map((i) => i.id)).toEqual(['id-1']);

      // 5. queueNext + queueMarkRunStarted (SENDING → WAITING_RUN)
      nextResult = queueNext(state, 's1', NOW + 5);
      state = queueMarkRunStarted(nextResult.map, 's1', NOW + 6);
      savePersistedQueue(state, store);
      expect(events).toHaveLength(6);
      expect(events[5].s1?.flush).toBe('WAITING_RUN');

      // 6. queueFinishRun (WAITING_RUN → IDLE, remove última entrada e limpa storage)
      state = queueFinishRun(state, 's1', NOW + 7);
      savePersistedQueue(state, store);
      expect(events).toHaveLength(7);
      expect(events[6].s1).toBeUndefined();
      expect(store.getItem(QUEUE_STORAGE_KEY)).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it('cancela assinatura sem vazar listeners após unsubscribe', () => {
    const store = createMemoryStorage();
    let calls = 0;
    const unsubscribe = subscribeQueueChanges(() => {
      calls += 1;
    });

    const state = queueEnqueue({}, 's1', { id: 'id-1', text: 'oi' }, NOW);
    savePersistedQueue(state, store);
    expect(calls).toBe(1);

    unsubscribe();
    savePersistedQueue(state, store);
    expect(calls).toBe(1);
  });

  it('dispara CustomEvent no window quando disponível e mantém a chave v1', () => {
    const store = createMemoryStorage();
    expect(QUEUE_STORAGE_KEY).toBe('painel:chat-queue:v1');

    const prevWindow = (globalThis as { window?: unknown }).window;
    const dispatched: Array<{ type: string; detail: unknown }> = [];
    (globalThis as { window?: unknown }).window = {
      dispatchEvent: (ev: Event) => {
        dispatched.push({ type: ev.type, detail: (ev as CustomEvent).detail });
        return true;
      },
    };

    try {
      const state = queueEnqueue({}, 's1', { id: 'id-ev', text: 'evento' }, NOW);
      savePersistedQueue(state, store);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0].type).toBe(QUEUE_CHANGED_EVENT);
      expect(queuePending(dispatched[0].detail as QueueMap, 's1').map((i) => i.id)).toEqual(['id-ev']);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });
});

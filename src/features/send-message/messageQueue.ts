/**
 * Domínio da fila de mensagens (envio enquanto o agente está ocupado).
 *
 * Módulo PURO: sem React, sem fetch, sem efeitos colaterais além do
 * localStorage injetável (padrão de pendingMessages.ts). Cada sessão tem uma
 * fila FIFO de itens validados pelo schema Zod da fatia (schema.ts) e uma
 * máquina de estados de flush:
 *
 *   IDLE --(next)--> SENDING --(markRunStarted)--> WAITING_RUN --(finishRun)--> IDLE --> próximo
 *
 * A persistência segue o contrato `painel:chat-queue:v1` com TTL, parse
 * defensivo e reconciliação cross-tab (o evento `storage` é escutado pelo
 * consumidor; aqui oferecemos apenas funções puras de merge).
 */

import {
  PersistedQueueSchema,
  QueueEnqueueRequestSchema,
  type QueueFlushState,
  type QueueItem,
  type SessionQueue,
} from './schema';

export const QUEUE_STORAGE_KEY = 'painel:chat-queue:v1';
export const QUEUE_CHANGED_EVENT = 'painel:chat-queue-changed';
export const QUEUE_TTL_MS = 30 * 60 * 1000;

export type QueueChangeListener = (map: QueueMap) => void;

const queueChangeListeners = new Set<QueueChangeListener>();

/**
 * Inscreve um ouvinte para ser notificado na mesma aba sempre que
 * `savePersistedQueue` persistir uma alteração. Retorna a função de cancelamento.
 */
export function subscribeQueueChanges(listener: QueueChangeListener): () => void {
  queueChangeListeners.add(listener);
  return () => {
    queueChangeListeners.delete(listener);
  };
}

function emitQueueChanged(map: QueueMap): void {
  for (const listener of queueChangeListeners) {
    listener(map);
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent<QueueMap>(QUEUE_CHANGED_EVENT, { detail: map }));
  }
}

export type QueueMap = Record<string, SessionQueue>;

export interface EnqueueInput {
  id: string;
  text: string;
  sentAt?: number;
  attachments?: QueueItem['attachments'];
}

export interface NextResult {
  map: QueueMap;
  item?: QueueItem;
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function emptyQueue(sessionKey: string, now: number): SessionQueue {
  return { sessionKey, items: [], flush: 'IDLE', updatedAt: now };
}

function isQueueEmpty(queue: SessionQueue | undefined): boolean {
  if (!queue) return true;
  return queue.items.length === 0 && queue.inflightItem === undefined && queue.flush === 'IDLE';
}

function commit(map: QueueMap, sessionKey: string, queue: SessionQueue, now: number): QueueMap {
  const nextMap: QueueMap = { ...map };
  if (isQueueEmpty(queue)) {
    delete nextMap[sessionKey];
    return nextMap;
  }
  nextMap[sessionKey] = { ...queue, updatedAt: now };
  return nextMap;
}

/**
 * Adiciona um item à fila da sessão mantendo a ordem FIFO por `sentAt`.
 * - Texto é normalizado (trim + espaços colapsados); texto vazio não enfileira.
 * - `id` repetido na mesma sessão é ignorado (enqueue idempotente).
 * - Não altera o estado de flush existente (itens entram atrás do inflight).
 */
export function queueEnqueue(
  map: QueueMap,
  sessionKey: string,
  input: EnqueueInput,
  now: number = Date.now(),
): QueueMap {
  const parsed = QueueEnqueueRequestSchema.safeParse({
    sessionKey,
    id: input.id,
    text: input.text,
    sentAt: input.sentAt,
    attachments: input.attachments,
  });
  if (!parsed.success) return map;

  const text = normalizeText(parsed.data.text);
  if (!text) return map;

  const current = map[sessionKey] ?? emptyQueue(sessionKey, now);
  if (current.items.some((item) => item.id === parsed.data.id)) return map;
  if (current.inflightItem?.id === parsed.data.id) return map;

  const item: QueueItem = {
    id: parsed.data.id,
    text,
    sentAt: parsed.data.sentAt ?? now,
    ...(parsed.data.attachments && parsed.data.attachments.length > 0
      ? { attachments: parsed.data.attachments }
      : {}),
  };

  const items = [...current.items, item];
  // Estável: empates de sentAt preservam a ordem de inserção.
  items.sort((a, b) => a.sentAt - b.sentAt);

  return commit(map, sessionKey, { ...current, items }, now);
}

/**
 * Remove um item pendente pelo id. Itens em envio/execução (inflightItem) não
 * pertencem mais à fila e não são afetados.
 */
export function queueRemove(map: QueueMap, sessionKey: string, id: string, now: number = Date.now()): QueueMap {
  const current = map[sessionKey];
  if (!current) return map;
  const items = current.items.filter((item) => item.id !== id);
  if (items.length === current.items.length) return map;
  return commit(map, sessionKey, { ...current, items }, now);
}

/** Esvazia a fila de uma sessão (inclusive o estado de flush e o inflight). */
export function queueClear(map: QueueMap, sessionKey: string, _now: number = Date.now()): QueueMap {
  if (!map[sessionKey]) return map;
  const nextMap: QueueMap = { ...map };
  delete nextMap[sessionKey];
  return nextMap;
}

/** Esvazia todas as filas. */
export function queueClearAll(_map: QueueMap, _now: number = Date.now()): QueueMap {
  return {};
}

/**
 * Avança a fila: IDLE → SENDING movendo o primeiro item para `inflightItem` e
 * devolvendo-o para o consumidor enviar. Em qualquer outro estado (ou fila
 * vazia) retorna `item: undefined` e o mapa sem alteração.
 */
export function queueNext(map: QueueMap, sessionKey: string, now: number = Date.now()): NextResult {
  const current = map[sessionKey];
  if (!current || current.flush !== 'IDLE' || current.items.length === 0) {
    return { map, item: undefined };
  }
  const [item, ...rest] = current.items;
  const nextMap = commit(
    map,
    sessionKey,
    { ...current, items: rest, inflightItem: item, flush: 'SENDING' },
    now,
  );
  return { map: nextMap, item };
}

/** SENDING → WAITING_RUN (requisição de envio aceita; agente começou a processar). */
export function queueMarkRunStarted(map: QueueMap, sessionKey: string, now: number = Date.now()): QueueMap {
  const current = map[sessionKey];
  if (!current || current.flush !== 'SENDING') return map;
  return commit(map, sessionKey, { ...current, flush: 'WAITING_RUN' }, now);
}

/** WAITING_RUN → IDLE: item concluído; se houver próximos, chamador repete `queueNext`. */
export function queueFinishRun(map: QueueMap, sessionKey: string, now: number = Date.now()): QueueMap {
  const current = map[sessionKey];
  if (!current || current.flush !== 'WAITING_RUN') return map;
  const { inflightItem: _drop, ...rest } = current;
  return commit(map, sessionKey, { ...rest, flush: 'IDLE' }, now);
}

/** SENDING ou WAITING_RUN → IDLE com o item em voo devolvido à frente da fila.
 * Cobre falha de envio antes do run e término do run em erro (o slot pode já
 * ter avançado para WAITING_RUN via `queueMarkRunStarted`). No-op quando o
 * estado é IDLE ou não há inflight. */
export function queueReturnToIdle(map: QueueMap, sessionKey: string, now: number = Date.now()): QueueMap {
  const current = map[sessionKey];
  if (
    !current ||
    (current.flush !== 'SENDING' && current.flush !== 'WAITING_RUN') ||
    !current.inflightItem
  ) {
    return map;
  }
  const item = current.inflightItem;
  const { inflightItem: _drop, ...rest } = current;
  return commit(map, sessionKey, { ...rest, flush: 'IDLE', items: [item, ...rest.items] }, now);
}

/** Estado de flush da sessão (IDLE quando a sessão não tem fila). */
export function queueFlushState(map: QueueMap, sessionKey: string): QueueFlushState {
  return map[sessionKey]?.flush ?? 'IDLE';
}

/** Itens pendentes (não inflight) de uma sessão, em ordem FIFO. */
export function queuePending(map: QueueMap, sessionKey: string): QueueItem[] {
  return map[sessionKey]?.items ?? [];
}

export interface QueueRuntimeState {
  processing?: boolean;
  aborting?: boolean;
  /** Erro visível da sessão (falha de envio ou run encerrado em erro). Quando presente e não vazio, interrompe a cadeia de auto-flush. */
  error?: string | null;
}

export interface QueueResumableInput {
  runtimeStates: Record<string, QueueRuntimeState>;
  previousStates?: Record<string, QueueRuntimeState>;
  queueMap: QueueMap;
  now?: number;
}

/**
 * Decide quais sessões podem retomar o flush da fila de mensagens.
 *
 * Função pura: sem React, sem fetch e sem localStorage (o chamador passa o
 * mapa já carregado). Retorna chaves de sessão que:
 * - não estão `processing` nem `aborting` no estado atual E não têm `error` não vazio
 *   (falha de envio ou run encerrado em erro interrompe a cadeia — o erro precisa
 *   permanecer visível e nenhuma requisição nova é disparada até o usuário interagir);
 *   quando há histórico anterior (`previousStates` definido), exige transição observada
 *   nesta janela (`processing: true → false` estrita: `prev?.processing === true` e
 *   `runtime?.processing !== true`) — a variante "já estava ocioso" (`alreadyIdle`)
 *   NÃO existe mais: só vale quando o chamador não fornece histórico (mount/reload);
 * - têm fila em flush `IDLE` com itens pendentes (`queuePending` não vazio).
 *
 * Motivo da remoção do ramo `alreadyIdle` no watcher reativo (subtarefa 3, tarefa
 * postdeploy-b2215ca8): qualquer mudança incidental em runtime states com sessão
 * ociosa + fila IDLE disparava drain imediato, contornando a guarda de mount
 * (janela de 900ms + verifyRemoteSessionStatus/hidratação) e arriscando envio contra
 * sessão com run ativo remoto. A variante tautológica (`becameIdle || alreadyIdle`
 * ≡ `P || !P`) chegou a tornar `previousStates` código morto no bundle de produção —
 * proibido reintroduzir. A retomada pós-mount/reload continua via efeito de 900ms,
 * que chama esta função SEM `previousStates`. Guarda de `error`: sem ela, o catch de
 * falha de envio (queueReturnToIdle + processing:false + error) fazia o watcher
 * re-disparar `POST /api/chat/send` em loop sem backoff no render seguinte.
 * Decisão documentada aqui para não reintroduzir o bypass sem aprovação.
 */
export function queueResumableSessions(input: QueueResumableInput): string[] {
  const { runtimeStates, previousStates, queueMap } = input;
  const resumable: string[] = [];

  for (const [sessionKey, entry] of Object.entries(queueMap)) {
    if (entry.flush !== 'IDLE' || entry.items.length === 0) continue;

    const runtime = runtimeStates[sessionKey];
    if (runtime?.processing || runtime?.aborting) continue;
    // Guarda de erro: sessão com erro visível (falha de envio/run em erro) nunca retoma
    // automaticamente — interrompe a cadeia e mantém o erro visível até interação manual.
    if (runtime?.error) continue;

    if (previousStates) {
      const prev = previousStates[sessionKey];
      const becameIdle = prev?.processing === true && runtime?.processing !== true;
      // Sem `alreadyIdle`: com histórico presente só transição real true→false retoma —
      // ver doc da função (guarda anti-bypass do watcher).
      if (!becameIdle) continue;
    }

    resumable.push(sessionKey);
  }

  return resumable;
}

// ---------------------------------------------------------------------------
// Persistência (localStorage) — padrão de pendingMessages.ts
// ---------------------------------------------------------------------------

function isValidTimestamp(value: number, now: number): boolean {
  return Number.isFinite(value) && value >= 0 && now - value <= QUEUE_TTL_MS;
}

/**
 * Parse defensivo do snapshot persistido: JSON corrompido → {}, entradas
 * inválidas/expiradas são descartadas ou saneadas (nunca lança).
 */
export function parsePersistedQueue(
  raw: string | null | undefined,
  now: number = Date.now(),
): QueueMap {
  if (!raw) return {};

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch {
    return {};
  }

  const parsed = PersistedQueueSchema.safeParse(parsedUnknown);
  if (!parsed.success) return {};

  const result: QueueMap = {};
  for (const [sessionKey, value] of Object.entries(parsed.data)) {
    if (!isValidTimestamp(value.updatedAt, now)) continue;

    const items: QueueItem[] = [];
    const seen = new Set<string>();
    for (const item of value.items) {
      const text = normalizeText(item.text);
      if (!text || !isValidTimestamp(item.sentAt, now) || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push({ ...item, text });
    }
    items.sort((a, b) => a.sentAt - b.sentAt);

    let flush: QueueFlushState = value.flush;
    let inflightItem = value.inflightItem;
    if (inflightItem) {
      const text = normalizeText(inflightItem.text);
      if (!text || !isValidTimestamp(inflightItem.sentAt, now)) {
        inflightItem = undefined;
        if (flush === 'WAITING_RUN') flush = 'IDLE';
      } else {
        inflightItem = { ...inflightItem, text };
      }
    }
    // Sem inflight não existe envio/run em andamento; e fila vazia em SENDING
    // é inconsistência de snapshot → normaliza para IDLE.
    if (!inflightItem) flush = 'IDLE';
    if (inflightItem && items.length === 0 && flush === 'IDLE') flush = 'SENDING';

    if (items.length === 0 && !inflightItem) continue;

    result[sessionKey] = {
      sessionKey,
      items,
      flush,
      ...(inflightItem ? { inflightItem } : {}),
      updatedAt: value.updatedAt,
    };
  }
  return result;
}

export function loadPersistedQueue(
  storage?: Pick<Storage, 'getItem'>,
  now: number = Date.now(),
): QueueMap {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
  if (!store) return {};
  try {
    return parsePersistedQueue(store.getItem(QUEUE_STORAGE_KEY), now);
  } catch {
    return {};
  }
}

export function savePersistedQueue(
  map: QueueMap,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
  if (!store) return;

  const compact: QueueMap = {};
  for (const [sessionKey, queue] of Object.entries(map)) {
    if (isQueueEmpty(queue)) continue;
    compact[sessionKey] = queue;
  }

  try {
    if (Object.keys(compact).length === 0) {
      store.removeItem(QUEUE_STORAGE_KEY);
    } else {
      store.setItem(QUEUE_STORAGE_KEY, JSON.stringify(compact));
    }
    emitQueueChanged(compact);
  } catch {
    // Ignora falhas de cota ou modo privado
  }
}

/**
 * Reconcilia o estado em memória com o snapshot lido do localStorage
 * (disparado pelo evento `storage` de outra aba). Para cada sessão tocada,
 * vence o snapshot mais recente por `updatedAt`; sessões não tocadas ficam
 * intactas. Retorna o mesmo objeto quando nada muda (referência estável).
 */
export function reconcileQueueFromStorage(
  prevMap: QueueMap,
  previousPersisted: QueueMap,
  currentPersisted: QueueMap,
  _now: number = Date.now(),
): QueueMap {
  const touchedKeys = new Set([
    ...Object.keys(previousPersisted),
    ...Object.keys(currentPersisted),
  ]);
  if (touchedKeys.size === 0) return prevMap;

  let changed = false;
  let nextMap: QueueMap | null = null;
  const target = (): QueueMap => {
    if (!nextMap) nextMap = { ...prevMap };
    return nextMap;
  };

  for (const key of touchedKeys) {
    const local = prevMap[key];
    const remote = currentPersisted[key];
    const map = target();

    if (!remote) {
      // Outra aba esvaziou/cancelou a fila desta sessão.
      if (!local) continue;
      if ((local.updatedAt ?? 0) > (previousPersisted[key]?.updatedAt ?? 0)) continue;
      delete map[key];
      changed = true;
      continue;
    }

    if (!local) {
      map[key] = remote;
      changed = true;
      continue;
    }

    if (remote.updatedAt > local.updatedAt) {
      map[key] = remote;
      changed = true;
    }
  }

  return changed && nextMap ? nextMap : prevMap;
}

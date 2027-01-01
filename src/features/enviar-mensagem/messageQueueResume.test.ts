import { describe, it, expect } from 'vitest';
import {
  queueEnqueue,
  queueFinishRun,
  queueFlushState,
  queueMarkRunStarted,
  queueNext,
  queuePending,
  queueResumableSessions,
  queueReturnToIdle,
  type QueueMap,
} from './messageQueue';

const NOW = 1_700_000_000_000;

function seed(sessionKey: string, ...items: string[]): QueueMap {
  let map: QueueMap = {};
  items.forEach((text, index) => {
    map = queueEnqueue(map, sessionKey, { id: text, text, sentAt: NOW + index }, NOW);
  });
  return map;
}

describe('queueResumableSessions — decisão pura de retomada do auto-flush', () => {
  it('retorna a chave quando fila está IDLE com 2 itens e sessão ficou recém-ociosa (processing true → false)', () => {
    const queueMap = seed('s1', 'm1', 'm2');
    const resumable = queueResumableSessions({
      previousStates: { s1: { processing: true, aborting: false } },
      runtimeStates: { s1: { processing: false, aborting: false } },
      queueMap,
      now: NOW,
    });
    expect(resumable).toEqual(['s1']);
  });

  it('não retorna a chave quando processing ainda está true', () => {
    const queueMap = seed('s1', 'm1');
    const resumable = queueResumableSessions({
      previousStates: { s1: { processing: true, aborting: false } },
      runtimeStates: { s1: { processing: true, aborting: false } },
      queueMap,
      now: NOW,
    });
    expect(resumable).toEqual([]);
  });

  it('não retorna a chave quando aborting está true', () => {
    const queueMap = seed('s1', 'm1');
    const resumable = queueResumableSessions({
      previousStates: { s1: { processing: true, aborting: false } },
      runtimeStates: { s1: { processing: false, aborting: true } },
      queueMap,
      now: NOW,
    });
    expect(resumable).toEqual([]);
  });

  it('não retorna a chave quando flush está em SENDING ou WAITING_RUN', () => {
    const sendingMap = queueNext(seed('s1', 'm1', 'm2'), 's1', NOW).map;
    expect(queueFlushState(sendingMap, 's1')).toBe('SENDING');
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: sendingMap,
        now: NOW,
      }),
    ).toEqual([]);

    const waitingMap = queueMarkRunStarted(sendingMap, 's1', NOW);
    expect(queueFlushState(waitingMap, 's1')).toBe('WAITING_RUN');
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: waitingMap,
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('não retorna nada quando a fila está vazia ou inexistente', () => {
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: {},
        now: NOW,
      }),
    ).toEqual([]);
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: { s1: { sessionKey: 's1', items: [], flush: 'IDLE', updatedAt: NOW } },
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('retorna a chave quando item foi devolvido à frente via queueReturnToIdle e sessão está ociosa', () => {
    let map = seed('s1', 'm1', 'm2');
    map = queueNext(map, 's1', NOW).map;
    map = queueReturnToIdle(map, 's1', NOW);

    expect(queueFlushState(map, 's1')).toBe('IDLE');
    expect(queuePending(map, 's1').map((i) => i.id)).toEqual(['m1', 'm2']);
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual(['s1']);
  });

  it('simula a cadeia completa do auto-flush drenando todos os itens sem interação do usuário', () => {
    const delivered: string[] = [];
    let map = seed('s1', 'm1', 'm2');

    // Run inicial em andamento termina → watcher detecta s1 como resumable
    let prev = { s1: { processing: true, aborting: false } };
    let curr = { s1: { processing: false, aborting: false } };

    for (let step = 0; step < 5; step++) {
      const resumable = queueResumableSessions({
        previousStates: prev,
        runtimeStates: curr,
        queueMap: map,
        now: NOW + step,
      });
      if (resumable.length === 0) break;

      const next = queueNext(map, resumable[0], NOW + step);
      if (!next.item) break;
      map = next.map;
      delivered.push(next.item.id);

      // Envio aceito → run inicia (processing=true, flush=WAITING_RUN)
      map = queueMarkRunStarted(map, resumable[0], NOW + step);
      prev = curr;
      curr = { s1: { processing: true, aborting: false } };

      // Enquanto processing=true e WAITING_RUN, não retoma prematuramente
      expect(
        queueResumableSessions({
          previousStates: prev,
          runtimeStates: curr,
          queueMap: map,
          now: NOW + step,
        }),
      ).toEqual([]);

      // Run termina (onTerminal) → finishRun + processing=false
      map = queueFinishRun(map, resumable[0], NOW + step);
      prev = curr;
      curr = { s1: { processing: false, aborting: false } };
    }

    expect(delivered).toEqual(['m1', 'm2']);
    expect(map.s1).toBeUndefined();
  });
});

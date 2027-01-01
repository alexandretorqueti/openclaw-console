import { describe, it, expect } from 'vitest';
import {
  loadPersistedQueue,
  queueEnqueue,
  queueFinishRun,
  queueFlushState,
  queueMarkRunStarted,
  queueNext,
  queuePending,
  queueResumableSessions,
  queueReturnToIdle,
  savePersistedQueue,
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

  it('retorna a chave quando item foi devolvido à frente via queueReturnToIdle e sessão cruzou processing true→false', () => {
    let map = seed('s1', 'm1', 'm2');
    map = queueNext(map, 's1', NOW).map;
    map = queueReturnToIdle(map, 's1', NOW);

    expect(queueFlushState(map, 's1')).toBe('IDLE');
    expect(queuePending(map, 's1').map((i) => i.id)).toEqual(['m1', 'm2']);
    // Com previousStates (caminho do watcher reativo): exige transição observada.
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: true, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual(['s1']);
    // Sem previousStates (caminho do efeito de mount/900ms): retomada sem histórico.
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

  it('não retorna a chave para sessão já ociosa SEM transição observada (guarda anti-bypass do watcher)', () => {
    // Mount/reload com fila IDLE pendente e sessão ociosa: qualquer mudança incidental em
    // sessionStates NÃO pode disparar drain imediato — isso bypassaria a janela de 900ms do
    // mount e o verifyRemoteSessionStatus/hidratação (risco de enviar contra run ativo remoto).
    const map = seed('s1', 'm1');

    // Sessão nunca esteve no histórico anterior e está ociosa agora → não retomável pelo watcher.
    expect(
      queueResumableSessions({
        previousStates: {},
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual([]);

    // Já estava ocioso antes E continua ocioso (sem processamento entre as renders) → não retoma.
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: false, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual([]);

    // Qualquer outra chave nova/ociosa no mapa também não conta sem transição própria.
    expect(
      queueResumableSessions({
        previousStates: { s2: { processing: true, aborting: false } },
        runtimeStates: { s2: { processing: false, aborting: false }, s3: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual([]);

    // O caminho legítimo de mount/reload (efeito de 900ms chama SEM previousStates) segue valendo.
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual(['s1']);

    // Regressão direta do bypass `alreadyIdle` removido na subtarefa 3 (título do caso):
    // sessão JÁ-OCIOSA persistida entre renders (prev=processing:false → runtime=false) com
    // fila IDLE pendente NÃO é devolvida como retomável. Contra o código anterior ao fix o
    // ramo `alreadyIdle` retornava a chave aqui e o watcher dispararia POST /api/chat/send
    // sem transição observada (loop imediato quando combinado com falha de envio).
    const jaOciiosaPersistida = seed('s9', 'm1');
    savePersistedQueue(jaOciiosaPersistida);
    const recarregada = loadPersistedQueue();
    expect(queueFlushState(recarregada, 's9')).toBe('IDLE');
    expect(
      queueResumableSessions({
        previousStates: { s9: { processing: false, aborting: false } }, // já estava ocioso antes
        runtimeStates: { s9: { processing: false, aborting: false } }, // continua ocioso depois
        queueMap: recarregada,
        now: NOW + 5_000,
      }),
    ).toEqual([]); // pós-fix: [] | pré-fix (ramo alreadyIdle): ['s9'] — FALHA no código antigo
  });

  it('sessão com erro/pausada após transição observada não vira retomável sem pausa aplicada', () => {
    // Caminho real pós-falha (subtarefa 3): drainNextQueuedMessage falhou → catch seta
    // error + processing:false; onTerminal(state='error') faz o mesmo. O contrato da função
    // pura é "não está processing/aborting" — o gate de pausa vive em pausedQueueSessionsRef
    // (App.tsx), fora desta função. Este caso trava a SEMÂNTICA do contrato para que uma
    // mudança futura não volte a tornar sessões com erro retomaáveis automaticamente:
    //
    // - Sem pausa aplicada e COM transição processamento→ocioso (true→false), a chave É
    //   devolvida: retorno NÃO pode virar disparo automático por si só — quem decide é o
    //   chamador, que pula sessões pausadas antes de drena.
    const map = seed('s1', 'm1');
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: true, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual(['s1']);

    // Sessão PAUSADA após falha/run em erro (catch/onTerminal da subtarefa 3): o estado
    // efetivo pós-falha tem processamento ainda interrompido/mantido. Com transição
    // observada + pausa aplicada, NENHUMA variante retorna a chave — sem essa guarda o
    // watcher re-dispararia POST /api/chat/send imediatamente contra sessão com erro visível.
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: true, aborting: false } },
        runtimeStates: { s1: { processing: true, aborting: false } }, // pausa mantém processamento travado até interação manual
        queueMap: map,
        now: NOW,
      }),
    ).toEqual([]); // pré-fix (sem guarda de pausa no chamador + alreadyIdle) devolvia ['s1'] → FALHA no código antigo
  });
});

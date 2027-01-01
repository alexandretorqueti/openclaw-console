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
  type QueueRuntimeState,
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

  it('sessão com runtime.error não vira retomável mesmo em transição válida true→false (guarda de erro)', () => {
    // Regressão REQ6 (loop de reenvio): no catch de falha de envio e em onTerminal com
    // state='error', o chamador seta error + processing:false. Sem a guarda de erro dentro
    // da função pura, o watcher detectaria a transição e re-dispararia POST /api/chat/send
    // imediatamente (loop sem backoff) ou drenaria após run encerrado em erro.
    const map = seed('s1', 'm1');

    // Transição válida (true→false) MAS erro presente → nunca retoma.
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: true, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false, error: 'POST /api/chat/send falhou' } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual([]);

    // Erro string vazio é tratado como ausência (contrato: error?: string | null; falsy não bloqueia).
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: true, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false, error: '' } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual(['s1']);

    // error: null explícito (sem erro visível) + transição válida → retoma normalmente.
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: true, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false, error: null } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual(['s1']);

    // Caminho de mount (sem previousStates) também respeita a guarda de erro.
    expect(
      queueResumableSessions({
        runtimeStates: { s1: { processing: false, aborting: false, error: 'run encerrado em erro' } },
        queueMap: map,
        now: NOW,
      }),
    ).toEqual([]);
  });

  it('mount inicial com prev===next (mesma referência de objeto) não retorna sessão alguma', () => {
    // Regressão REQ6 (disparo em 0ms no primeiro mount): o watcher pode rodar com
    // previousStates apontando para o MESMO objeto de runtimeStates. Com transição
    // estrita isso nunca retorna chave — sessão ociosa + fila IDLE persistida não fura
    // a janela de 900ms.
    const map = seed('s1', 'm1', 'm2');
    const states: Record<string, QueueRuntimeState> = { s1: { processing: false, aborting: false } };
    expect(queueResumableSessions({ previousStates: states, runtimeStates: states, queueMap: map, now: NOW })).toEqual([]);
  });

  it('sessão já-ociosa com estado recriado (ex.: timer de reloadKey) não retoma sem transição', () => {
    // Regressão REQ6 (re-disparo em updates incidentais): sessionStates sofre update
    // (reloadKey/timer/SSE de outra sessão) e a sessão ociosa ganha um objeto NOBO de
    // estado com os mesmos campos. `prev?.processing === true` é false → já-ociosa é
    // sempre excluída (ramo alreadyIdle não existe mais).
    const map = seed('s1', 'm1');
    expect(
      queueResumableSessions({
        previousStates: { s1: { processing: false, aborting: false } },
        runtimeStates: { s1: { processing: false, aborting: false } }, // objeto novo, mesmos valores
        queueMap: map,
        now: NOW + 60_000,
      }),
    ).toEqual([]);
  });

  it('REQ6 cadeia simulada com falha: erro após drenagem interrompe a cadeia (erro→parada)', () => {
    // Drena m1 com sucesso inicial, depois o envio de m2 falha: o catch devolve o item à
    // frente (queueReturnToIdle) e seta error + processing:false. O watcher NÃO pode
    // re-disparar; a retomada só volta a ser possível quando o erro for limpo.
    let map = seed('s1', 'm1', 'm2');

    // Run inicial termina (true→false sem erro) → watcher retoma e drena m1.
    let prev: Record<string, QueueRuntimeState> = { s1: { processing: true, aborting: false } };
    let curr: Record<string, QueueRuntimeState> = { s1: { processing: false, aborting: false } };
    expect(queueResumableSessions({ previousStates: prev, runtimeStates: curr, queueMap: map, now: NOW })).toEqual(['s1']);
    const n1 = queueNext(map, 's1', NOW);
    expect(n1.item?.id).toBe('m1');
    map = queueMarkRunStarted(n1.map, 's1', NOW);
    map = queueFinishRun(map, 's1', NOW); // m1 entregue

    // Ciclo seguinte: run termina e o envio de m2 FALHA (catch: returnToIdle + error).
    prev = curr;
    curr = { s1: { processing: true, aborting: false } };
    prev = curr;
    const n2 = queueNext(map, 's1', NOW);
    expect(n2.item?.id).toBe('m2');
    map = queueReturnToIdle(n2.map, 's1', NOW); // item devolvido à frente, flush IDLE
    curr = { s1: { processing: false, aborting: false, error: 'network down' } };

    // Transição true→false haveria, mas o erro presente para a cadeia.
    expect(queueFlushState(map, 's1')).toBe('IDLE');
    expect(queuePending(map, 's1').map((i) => i.id)).toEqual(['m2']);
    expect(queueResumableSessions({ previousStates: prev, runtimeStates: curr, queueMap: map, now: NOW })).toEqual([]);

    // Usuário limpa o erro (Interação manual → error:null) + nova transição válida → retoma.
    prev = { s1: { processing: true, aborting: false, error: null } };
    curr = { s1: { processing: false, aborting: false, error: null } };
    expect(queueResumableSessions({ previousStates: prev, runtimeStates: curr, queueMap: map, now: NOW })).toEqual(['s1']);
  });

  it('cadeia completa de drenagem final→próximo mantém semântica de transição estrita', () => {
    // Regressão REQ6 (encadeamento): a cada onTerminal final bem-sucedido o chamador faz
    // finishRun + processing:false; o watcher só retoma pelo ramo de transição verdadeira,
    // e NUNCA por já-ociosia entre passos (prev/curr alternam 100% do tempo).
    const map = seed('s1', 'm1', 'm2');
    let prev: Record<string, QueueRuntimeState> = { s1: { processing: false, aborting: false } };
    let curr: Record<string, QueueRuntimeState> = { s1: { processing: false, aborting: false } };
    // Nenhum passo "ocioso→ocioso" (como timers de reloadKey entre renders) retorna chave.
    expect(queueResumableSessions({ previousStates: prev, runtimeStates: curr, queueMap: map, now: NOW })).toEqual([]);
    // Somente o cruzamento processing:true → false libera a drenagem.
    prev = { s1: { processing: true, aborting: false } };
    expect(queueResumableSessions({ previousStates: prev, runtimeStates: curr, queueMap: map, now: NOW })).toEqual(['s1']);
  });
});

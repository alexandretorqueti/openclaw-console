// Rastreador de runs ATIVOS de modelos no BFF. O console relays os eventos
// `chat` do Gateway; dai estimamos tokens/s ao vivo por provider e "ultimo
// uso". Runs iniciados FORA do console (CLI, Telegram) nao passam por aqui —
// esses sao cobertos pelo sessions.list (hasActiveRun) na tela de providers.
// Estimativa: ~4 chars/token (portugues aproxima bem); e sinal informativo,
// nao contabilidade.

export interface ActiveRun {
  runId: string;
  sessionKey: string;
  startedAt: number;
  lastDeltaAt: number;
  chars: number;
}

export interface ChatEventLike {
  runId?: string;
  sessionKey?: string;
  state: string;
  deltaText?: string;
  replace?: boolean;
}

export interface FinishedRun {
  sessionKey: string;
  modelRef?: string;
  startedAt: number;
  endedAt: number;
  chars: number;
}

const FINISHED_RING = 40;
const RUN_STALE_MS = 5 * 60_000;      // run sem delta ha 5min considered morto
const MODEL_HINT_TTL_MS = 24 * 60 * 60_000;
const CHARS_PER_TOKEN = 4;

export function providerIdOf(modelRef: string): string {
  const slash = modelRef.indexOf("/");
  return slash > 0 ? modelRef.slice(0, slash) : modelRef;
}

export class RunActivity {
  private runs = new Map<string, ActiveRun>();
  private sessionModel = new Map<string, { ref: string; at: number }>();
  private lastEndByProvider = new Map<string, number>();
  private finishedRing: FinishedRun[] = [];

  /** Modelo escolhido no chat.send (por sessao) — hint para atribuir runs. */
  noteSend(sessionKey: string, modelRef: string | undefined, now = Date.now()): void {
    if (sessionKey && modelRef && modelRef.includes("/")) this.sessionModel.set(sessionKey, { ref: modelRef, at: now });
  }

  noteChat(event: ChatEventLike, now = Date.now()): void {
    if (!event.runId || !event.sessionKey) return;
    if (event.state === "delta") {
      const run = this.runs.get(event.runId) ?? {
        runId: event.runId, sessionKey: event.sessionKey, startedAt: now, lastDeltaAt: now, chars: 0,
      };
      const text = event.deltaText ?? "";
      run.chars = event.replace ? text.length : run.chars + text.length;
      run.lastDeltaAt = now;
      this.runs.set(run.runId, run);
      return;
    }
    if (event.state === "final" || event.state === "aborted" || event.state === "error") {
      const run = this.runs.get(event.runId);
      this.runs.delete(event.runId);
      const ref = run ? this.sessionModel.get(run.sessionKey)?.ref : this.sessionModel.get(event.sessionKey)?.ref;
      if (ref) this.lastEndByProvider.set(providerIdOf(ref), now);
      if (run) {
        this.finishedRing.unshift({
          sessionKey: run.sessionKey,
          ...(ref ? { modelRef: ref } : {}),
          startedAt: run.startedAt,
          endedAt: now,
          chars: run.chars,
        });
        if (this.finishedRing.length > FINISHED_RING) this.finishedRing.length = FINISHED_RING;
      }
    }
  }

  modelHint(sessionKey: string): string | undefined {
    const hint = this.sessionModel.get(sessionKey);
    return hint && Date.now() - hint.at < MODEL_HINT_TTL_MS ? hint.ref : undefined;
  }

  active(): ActiveRun[] {
    return [...this.runs.values()];
  }

  /** Runs encerrados ha no maximo maxAgeMs (mais recentes primeiro). */
  recentlyFinished(maxAgeMs = 15 * 60_000, now = Date.now()): FinishedRun[] {
    return this.finishedRing.filter((run) => now - run.endedAt <= maxAgeMs);
  }

  /** Rate de um run ativo (chars estimados sobre o tempo de geracao). */
  static runRate(run: ActiveRun, now = Date.now()): number {
    const seconds = Math.max(0.5, (Math.min(now, run.lastDeltaAt) - run.startedAt) / 1000);
    return run.chars / CHARS_PER_TOKEN / seconds;
  }

  /** Rate por sessao (apenas runs ativos com modelo conhecido). */
  rateBySession(now = Date.now()): Map<string, number> {
    const out = new Map<string, number>();
    for (const run of this.runs.values()) {
      if (!this.sessionModel.has(run.sessionKey)) continue;
      out.set(run.sessionKey, RunActivity.runRate(run, now));
    }
    return out;
  }

  /** tokens/s aproximados por provider (soma dos runs ativos dele). */
  tokPerSecByProvider(now = Date.now()): Map<string, number> {
    const out = new Map<string, number>();
    for (const run of this.runs.values()) {
      const ref = this.sessionModel.get(run.sessionKey)?.ref;
      if (!ref) continue;
      const providerId = providerIdOf(ref);
      out.set(providerId, (out.get(providerId) ?? 0) + RunActivity.runRate(run, now));
    }
    return out;
  }

  /** Ultima atividade conhecida por provider (delta em andamento ou fim recente). */
  lastUsedByProvider(now = Date.now()): Map<string, number> {
    const out = new Map<string, number>(this.lastEndByProvider);
    for (const run of this.runs.values()) {
      const ref = this.sessionModel.get(run.sessionKey)?.ref;
      if (!ref) continue;
      const providerId = providerIdOf(ref);
      out.set(providerId, Math.max(out.get(providerId) ?? 0, run.lastDeltaAt));
    }
    return out;
  }

  sweep(now = Date.now()): void {
    for (const [id, run] of this.runs) if (now - run.lastDeltaAt > RUN_STALE_MS) this.runs.delete(id);
    for (const [key, hint] of this.sessionModel) if (now - hint.at > MODEL_HINT_TTL_MS) this.sessionModel.delete(key);
    for (const [providerId, at] of this.lastEndByProvider) if (now - at > MODEL_HINT_TTL_MS) this.lastEndByProvider.delete(providerId);
    while (this.finishedRing.length > 0 && this.finishedRing[this.finishedRing.length - 1].endedAt < now - MODEL_HINT_TTL_MS) this.finishedRing.pop();
  }
}

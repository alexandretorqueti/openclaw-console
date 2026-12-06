// Tela Providers (2026-12-02): snapshot dos provedores de modelo da config do
// Gateway enriquecido com o container que serve cada um (Docker via socket
// local) e os modelos carregados em cada backend.
//
// Fontes de verdade:
//   - `config.get` (RPC do Gateway) → models.providers (id, api, baseUrl,
//     models) e agents.defaults.models (alias + params de runtime por ref).
//   - Docker (`/var/run/docker.sock`, sem dependência: http.ClientRequest com
//     socketPath) → estado do container, Cmd de carga (args nativos), mapeamento
//     provider→container por nome do host do baseUrl ou por porta publicada.
//   - HTTP do próprio backend → /v1/models (vllm/llama.cpp: o que está
//     residente), /api/v0/models + `lms ps --json` (LM Studio).
//
// O container do console roda com network_mode: host, então os baseUrls da
// config (escritos para a rede do container `openclaw`: http://vllm:8000,
// http://172.17.0.1:1237) precisam ser reescritos para alcançáveis do host
// (IP do container / 127.0.0.1) — ver probeBaseUrl().
//
// Segurança: start/stop SOMENTE para containers mapeados a um provider da
// config (whitelist derivada de models.providers); nada de nome arbitrário.
// Sem socket acessível → docker.available:false e a UI desabilita start/stop
// (o resto da tela continua funcionando).

import { execFile } from "node:child_process";
import http from "node:http";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DockerContainerInfo {
  name: string;
  image?: string;
  state: string;
  status?: string;
  /** "healthy" | "unhealthy" | "starting" | "none" */
  health?: string;
  /** IP do container na bridge (primeiro não vazio). */
  ips: string[];
  /** Portas expostas/publicadas (números, tcp). */
  ports: number[];
  /** Cmd do container (args de carga nativos). */
  cmd: string[];
}

export interface LmsLoadedModel {
  identifier: string;
  modelKey: string;
  status: string;
  sizeBytes: number;
}

export interface LmStudioModelInfo {
  id: string;
  state?: string;
  quantization?: string | null;
}

export interface OpenAiModelInfo {
  id: string;
  created?: number;
  maxModelLen?: number;
  root?: string;
}

/** Devolve um map nome→container; lança quando o socket não está acessível. */
export async function dockerListContainers(socketPath: string, all = true): Promise<Map<string, DockerContainerInfo>> {
  const query = all ? "?all=1" : "";
  const rows = await dockerRequest<unknown[]>(socketPath, "GET", `/containers/json${query}`);
  const byName = new Map<string, DockerContainerInfo>();
  for (const value of rows ?? []) {
    const row = asRecord(value);
    const names = Array.isArray(row.Names) ? (row.Names as unknown[]).flatMap((n) => (typeof n === "string" ? [n.replace(/^\//, "")] : [])) : [];
    const name = names[0];
    if (!name) continue;
    const image = typeof row.Image === "string" ? row.Image : undefined;
    const state = typeof row.State === "string" ? row.State : "unknown";
    const status = typeof row.Status === "string" ? row.Status : undefined;
    const labels = asRecord(row.Labels);
    const health = typeof labels["health"] === "string" ? (labels["health"] as string) : "none";
    const networkSettings = asRecord(asRecord(row.NetworkSettings).Networks);
    const ips: string[] = [];
    for (const net of Object.values(networkSettings)) {
      const ip = asRecord(net).IPAddress;
      if (typeof ip === "string" && ip) ips.push(ip);
    }
    const ports: number[] = [];
    if (Array.isArray(row.Ports)) {
      for (const port of row.Ports) {
        const p = asRecord(port);
        if (typeof p.PublicPort === "number") ports.push(p.PublicPort);
        else if (typeof p.IP === "number") ports.push(p.IP);
      }
    }
    byName.set(name, { name, image, state, status, health, ips, ports, cmd: [] });
  }
  return byName;
}

/** Cmd real de carga (inspecionar um container específico; failures são ignoradas). */
export async function dockerContainerCmd(socketPath: string, name: string): Promise<string[]> {
  try {
    const info = await dockerRequest<unknown>(socketPath, "GET", `/containers/${encodeURIComponent(name)}/json`);
    const cmd = asRecord(asRecord(info).Config).Cmd;
    return Array.isArray(cmd) ? cmd.filter((part): part is string => typeof part === "string") : [];
  } catch {
    return [];
  }
}

export async function dockerContainerAction(socketPath: string, name: string, action: "start" | "stop", timeoutSeconds?: number): Promise<string> {
  if (action === "start") {
    await dockerRequest<void>(socketPath, "POST", `/containers/${encodeURIComponent(name)}/start`);
  } else {
    const query = timeoutSeconds !== undefined ? `?t=${timeoutSeconds}` : "";
    await dockerRequest<void>(socketPath, "POST", `/containers/${encodeURIComponent(name)}/stop${query}`);
  }
  // Estado efetivo depois da ação (o Docker responde 204 antes de estabilizar).
  for (const delay of [300, 700, 1400]) {
    await new Promise((done) => setTimeout(done, delay));
    const containers = await dockerListContainers(socketPath, true).catch(() => undefined);
    const state = containers?.get(name)?.state;
    if (state && (action === "start" ? state === "running" : state !== "running")) return state;
  }
  return (await dockerListContainers(socketPath, true).catch(() => undefined))?.get(name)?.state ?? "unknown";
}

function dockerRequest<T>(socketPath: string, method: "GET" | "POST", path: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request = http.request(
      { socketPath, method, path, headers: { Host: "docker" } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const status = response.statusCode ?? 0;
          // Docker: 2xx normal; 304 em start/stop = já estava no estado pedido.
          if (status >= 200 && status < 400) {
            if (!body) return resolve(undefined as T);
            try { resolve(JSON.parse(body) as T); } catch { reject(new Error(`resposta inválida do Docker (HTTP ${status})`)); }
          } else {
            let message = body.slice(0, 300);
            try { message = (JSON.parse(body) as { message?: string }).message ?? message; } catch { /* corpo pode ser texto */ }
            reject(Object.assign(new Error(message || `Docker HTTP ${status}`), { code: "DOCKER_ERROR", status }));
          }
        });
      },
    );
    request.setTimeout(5_000, () => request.destroy(new Error("timeout do Docker")));
    request.on("error", (error) => reject(mapSocketError(error)));
    request.end();
  });
}

function mapSocketError(error: unknown): Error {
  const code = (error as { code?: string }).code;
  if (code === "ENOENT") return Object.assign(new Error("socket do Docker não acessível neste ambiente"), { code: "DOCKER_UNAVAILABLE" });
  if (code === "EACCES" || code === "ECONNREFUSED") return Object.assign(new Error(`sem acesso ao socket do Docker (${code})`), { code: "DOCKER_UNAVAILABLE" });
  return error instanceof Error ? error : new Error(String(error));
}

// ── Config do Gateway ─────────────────────────────────────────────────────────

export interface RawProviderConfig {
  id: string;
  api?: string;
  baseUrl?: string;
  modelIds: string[];
}

export interface RawModelDefault {
  ref: string; // "<provider>/<modelId>"
  alias?: string;
  params?: Record<string, string | number | boolean | null>;
}

/** models.providers + agents.defaults.models da config snapshot do Gateway. */
export function readProviderConfig(config: unknown): { providers: RawProviderConfig[]; defaults: RawModelDefault[] } {
  const root = asRecord(asRecord(config).models).providers;
  const providers: RawProviderConfig[] = [];
  for (const [id, value] of Object.entries(asRecord(root))) {
    const provider = asRecord(value);
    providers.push({
      id,
      api: typeof provider.api === "string" ? provider.api : undefined,
      baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : undefined,
      modelIds: Array.isArray(provider.models)
        ? (provider.models as unknown[]).flatMap((m) => { const row = asRecord(m); return typeof row.id === "string" ? [row.id] : []; })
        : [],
    });
  }
  const defaults: RawModelDefault[] = [];
  const models = asRecord(asRecord(asRecord(config).agents).defaults).models;
  for (const [ref, value] of Object.entries(asRecord(models))) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const params: Record<string, string | number | boolean | null> = {};
    const rawParams = asRecord(row.params);
    for (const [key, param] of Object.entries(rawParams)) {
      if (typeof param === "string" || typeof param === "boolean" || (typeof param === "number" && Number.isFinite(param)) || param === null) {
        params[key] = param as string | number | boolean | null;
      }
    }
    defaults.push({
      ref,
      alias: typeof row.alias === "string" ? row.alias : undefined,
      ...(Object.keys(params).length > 0 ? { params } : {}),
    });
  }
  return { providers, defaults };
}

// ── Classificação e mapeamento provider→container ─────────────────────────────

const HOST_LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "host.docker.internal", "gateway.docker.internal"]);
const HOST_GATEWAY_IPS = new Set(["172.17.0.1", "172.18.0.1", "host-gateway"]);

export function hostnameFromBaseUrl(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  try { return new URL(baseUrl).hostname.toLowerCase(); } catch { return undefined; }
}

export function portFromBaseUrl(baseUrl: string | undefined): number | undefined {
  if (!baseUrl) return undefined;
  try {
    const url = new URL(baseUrl);
    if (url.port) { const n = Number.parseInt(url.port, 10); return Number.isFinite(n) ? n : undefined; }
    return url.protocol === "https:" ? 443 : 80;
  } catch { return undefined; }
}

export function isPrivateHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  if (HOST_LOOPBACK.has(hostname)) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname)) return true;
  return !hostname.includes("."); // nome curto de container na rede docker
}

/** container (nome no baseUrl), host-process (loopback) ou cloud. */
export function classifyProvider(baseUrl: string | undefined): "container" | "host-process" | "cloud" {
  const hostname = hostnameFromBaseUrl(baseUrl);
  if (!hostname) return "cloud";
  if (HOST_LOOPBACK.has(hostname)) return "host-process";
  if (!isPrivateHost(hostname)) return "cloud";
  return "container";
}

/** Nome do container candidato pelo host do baseUrl (exato; senão busca por porta — nunca para nuvem). */
export function matchContainer(
  provider: { id: string; baseUrl?: string },
  containers: Map<string, DockerContainerInfo>,
  options: { allowPortMatch?: boolean } = {},
): string | undefined {
  const hostname = hostnameFromBaseUrl(provider.baseUrl);
  if (hostname && containers.has(hostname)) return hostname;
  const port = portFromBaseUrl(provider.baseUrl);
  if (port && options.allowPortMatch !== false) {
    for (const container of containers.values()) {
      if (container.ports.includes(port)) return container.name;
    }
  }
  return undefined;
}

/** URL alcançável DO CONSOLE (host network) para o baseUrl do provider. */
export function probeBaseUrl(baseUrl: string | undefined, container: DockerContainerInfo | undefined): string | undefined {
  if (!baseUrl) return undefined;
  let url: URL;
  try { url = new URL(baseUrl); } catch { return undefined; }
  const hostname = url.hostname.toLowerCase();
  // console roda em network_mode: host. Loopback/host-gateway = portas
  // publicadas valem 127.0.0.1 (NÃO reescrever para IP do container: a porta
  // do baseUrl é a publicada, não a interna). Nome de container da rede do
  // openclaw não resolve no host → IP real do container na porta interna.
  if (HOST_LOOPBACK.has(hostname) || HOST_GATEWAY_IPS.has(hostname)) url.hostname = "127.0.0.1";
  else if (container) {
    const port = portFromBaseUrl(baseUrl);
    if (port && container.ports.includes(port)) url.hostname = "127.0.0.1";
    else if (hostname === container.name && container.ips.length > 0) url.hostname = container.ips[0];
  }
  return url.toString().replace(/\/$/, "");
}

/** Caminho OpenAI-compatível sem o sufixo /v1 (LM Studio usa /api/v0). */
export function originOf(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const probe = baseUrl.replace(/\/+$/, "");
  return probe.replace(/\/v1$/, "").replace(/\/api\/v0$/, "") || undefined;
}

// ── Modelos carregados por backend ────────────────────────────────────────────

export function normalizeOpenAiModels(payload: unknown): OpenAiModelInfo[] {
  const rows = Array.isArray(asRecord(payload).data) ? (asRecord(payload).data as unknown[]) : [];
  return rows.flatMap((value) => {
    const row = asRecord(value);
    if (typeof row.id !== "string" || !row.id.trim()) return [];
    const maxLen = row.max_model_len ?? asRecord(row).max_context_length;
    return [{
      id: row.id.trim(),
      ...(typeof row.created === "number" ? { created: row.created } : {}),
      ...(typeof maxLen === "number" && Number.isFinite(maxLen) ? { maxModelLen: maxLen } : {}),
      ...(typeof row.root === "string" ? { root: row.root } : {}),
    }];
  });
}

export function normalizeLmStudioModels(payload: unknown): LmStudioModelInfo[] {
  const rows = Array.isArray(asRecord(payload).data) ? (asRecord(payload).data as unknown[]) : [];
  return rows.flatMap((value) => {
    const row = asRecord(value);
    if (typeof row.id !== "string" || !row.id.trim()) return [];
    return [{
      id: row.id.trim(),
      ...(typeof row.state === "string" ? { state: row.state } : {}),
      ...(typeof row.quantization === "string" || row.quantization === null ? { quantization: row.quantization as string | null } : {}),
    }];
  });
}

/** `lms ps --json` → identificador/modelo carregado (tolerante). */
export async function lmsLoadedModels(lmsPath: string, home: string | undefined, log: { warn: (obj: unknown, msg?: string) => void }): Promise<LmsLoadedModel[]> {
  try {
    const { stdout } = await execFileAsync(lmsPath, ["ps", "--json"], {
      timeout: 10_000,
      ...(home ? { env: { ...process.env, HOME: home } } : {}),
    });
    const parsed = JSON.parse(stdout) as unknown;
    const rows = Array.isArray(parsed) ? parsed : Array.isArray(asRecord(parsed).models) ? (asRecord(parsed).models as unknown[]) : [];
    return rows.flatMap((value) => {
      const row = asRecord(value);
      const identifier = typeof row.identifier === "string" ? row.identifier : typeof row.id === "string" ? row.id : undefined;
      if (!identifier) return [];
      return [{
        identifier,
        modelKey: typeof row.modelKey === "string" ? row.modelKey : typeof row.model === "string" ? row.model : identifier,
        status: typeof row.status === "string" ? row.status.toLowerCase() : "unknown",
        sizeBytes: typeof row.sizeBytes === "number" && Number.isFinite(row.sizeBytes) ? row.sizeBytes : 0,
      }];
    });
  } catch (error) {
    log.warn({ err: error }, "lms ps indisponível para a tela de providers");
    return [];
  }
}

// ── Log do container (streaming via socket Docker) ────────────────────────

export interface DockerLogLine { stream: "stdout" | "stderr"; ts?: number; text: string }

export interface DockerLogState { mode: "unknown" | "mux" | "raw"; buffer: Buffer; tail?: string }

function extractTimestamp(line: string): { ts?: number; text: string } {
  const match = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)\s/.exec(line);
  if (!match) return { text: line };
  const ts = Date.parse(match[1].endsWith("Z") ? match[1] : `${match[1]}Z`);
  return Number.isFinite(ts) ? { ts, text: line.slice(match[0].length) } : { text: line };
}

function pushLines(state: DockerLogState, stream: DockerLogLine["stream"], chunk: Buffer, out: DockerLogLine[]): void {
  const pending = (state.tail ?? "") + chunk.toString("utf8");
  const lines = pending.split("\n");
  state.tail = lines.pop() ?? "";
  for (const raw of lines) {
    if (raw === "") continue;
    const { ts, text } = extractTimestamp(raw);
    out.push({ stream, ...(ts !== undefined ? { ts } : {}), text });
  }
}

/**
 * Desmonta o stream do Docker (frames de 8 bytes: magic+stream, tam BE) ou
 * texto cru quando o container e TTY. Stateful: chama a cada chunk.
 */
export function demuxDockerLog(state: DockerLogState, chunk: Buffer): DockerLogLine[] {
  const out: DockerLogLine[] = [];
  if (state.mode === "unknown") {
    const looksMux = chunk.length >= 8 && chunk[0] <= 2 && chunk[1] === 0 && chunk[2] === 0 && chunk[3] === 0;
    state.mode = looksMux ? "mux" : "raw";
  }
  if (state.mode === "raw") {
    pushLines(state, "stdout", chunk, out);
    return out;
  }
  state.buffer = Buffer.concat([state.buffer, chunk]);
  while (state.buffer.length >= 8) {
    const size = state.buffer.readUInt32BE(4);
    if (state.buffer.length < 8 + size) break;
    const stream: DockerLogLine["stream"] = state.buffer[0] === 2 ? "stderr" : "stdout";
    const payload = state.buffer.subarray(8, 8 + size);
    state.buffer = state.buffer.subarray(8 + size);
    pushLines(state, stream, payload, out);
  }
  return out;
}

export function dockerLogsStream(options: {
  socketPath: string;
  container: string;
  tail?: number;
  onLine: (line: DockerLogLine) => void;
  onError: (error: Error) => void;
  onEnd?: () => void;
}): { close: () => void } {
  let closed = false;
  let request: http.ClientRequest | undefined;
  const state: DockerLogState = { mode: "unknown", buffer: Buffer.alloc(0) };
  const path = `/containers/${encodeURIComponent(options.container)}/logs?stdout=1&stderr=1&timestamps=1&follow=1&tail=${options.tail ?? 300}`;
  request = http.request({ socketPath: options.socketPath, path, agent: false }, (response) => {
    const status = response.statusCode ?? 0;
    if (status >= 400) {
      options.onError(Object.assign(new Error(`Docker recusou os logs (HTTP ${status})`), { code: "DOCKER_ERROR" }));
      return;
    }
    response.on("data", (chunk: Buffer) => {
      for (const line of demuxDockerLog(state, chunk)) options.onLine(line);
    });
    response.on("end", () => { if (!closed) options.onEnd?.(); });
    response.on("error", (error) => { if (!closed) options.onError(mapSocketError(error)); });
  });
  request.on("error", (error) => { if (!closed) options.onError(mapSocketError(error)); });
  request.end();
  return {
    close: () => { closed = true; try { request?.destroy(); } catch { /* ja fechado */ } },
  };
}

// ── Métricas nativas (sondas extras por provider) ────────────────────

/** Prometheus texto → mapa nome→valor (amostra sem labels ou soma de series). */
export function parsePrometheusMetrics(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line.startsWith("#") || line.trim() === "") continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+(\S+)(?:\s+\d+)?$/.exec(line.trim());
    if (!match) continue;
    const value = Number.parseFloat(match[2]);
    if (!Number.isFinite(value)) continue;
    out.set(match[1], (out.get(match[1]) ?? 0) + value);
  }
  return out;
}

export interface VllmMetrics { running?: number; waiting?: number; genTokPerSec?: number; kvPct?: number }

/** vLLM: tok/s reais por delta do contador entre sondas. */
export function vllmMetrics(
  samples: Map<string, { at: number; generated: number }>,
  key: string,
  metrics: Map<string, number>,
  now = Date.now(),
): VllmMetrics {
  const out: VllmMetrics = {};
  const running = metrics.get("vllm:num_requests_running");
  const waiting = metrics.get("vllm:num_requests_waiting");
  if (running !== undefined) out.running = running;
  if (waiting !== undefined) out.waiting = waiting;
  const kv = metrics.get("vllm:gpu_cache_usage_perc") ?? metrics.get("vllm:kv_cache_usage_perc");
  if (kv !== undefined) out.kvPct = Math.round(kv * 1000) / 10;
  const generated = metrics.get("vllm:generation_tokens_total") ?? metrics.get("vllm:request_success_total");
  if (generated !== undefined) {
    const previous = samples.get(key);
    if (previous && now > previous.at && generated >= previous.generated) {
      const seconds = (now - previous.at) / 1000;
      out.genTokPerSec = Math.round((generated - previous.generated) / seconds * 10) / 10;
    }
    samples.set(key, { at: now, generated });
  }
  return out;
}

/** llama-server /slots: algum slot fora de idle => gerando agora. */
export function slotsBusy(payload: unknown): boolean | undefined {
  if (!Array.isArray(payload)) return undefined;
  const rows = payload.flatMap((value) => {
    const row = value as Record<string, unknown>;
    return row && typeof row === "object" && typeof row.state === "string" ? [row.state.toLowerCase()] : [];
  });
  if (rows.length === 0) return undefined;
  return rows.some((state) => state !== "idle");
}

// ── Localização (VRAM/RAM) a partir dos args de carga ─────────────────────────

/**
 * llama-server: `-ngl N` (0/ausente = RAM; >=900 = VRAM cheia; parcial = mixed).
 * vllm: sempre GPU. Returns undefined quando o provider não expõe args.
 */
export function locationFromLaunchArgs(cmd: string[]): "vram" | "ram" | "mixed" | undefined {
  if (cmd.length === 0) return undefined;
  const joined = cmd.join(" ");
  if (/--gpu-memory-utilization|vllm/i.test(joined)) return "vram";
  const ngl = matchFlag(cmd, ["-ngl", "--n-gpu-layers"]);
  if (ngl === undefined) return "ram";
  const layers = Number.parseInt(ngl, 10);
  if (!Number.isFinite(layers)) return undefined;
  if (layers <= 0) return "ram";
  if (layers >= 900) return "vram";
  return "mixed";
}

export function contextFromLaunchArgs(cmd: string[]): number | undefined {
  for (const raw of matchAllFlags(cmd, ["-c", "--ctx-size", "--max-model-len"])) {
    const value = Number.parseInt(raw, 10);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

export function modelFromLaunchArgs(cmd: string[]): string | undefined {
  return matchFlag(cmd, ["-m", "--model"]) ?? matchFlag(cmd, ["--served-model-name"]);
}

function matchAllFlags(cmd: string[], flags: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < cmd.length; i += 1) {
    for (const flag of flags) {
      if (cmd[i] === flag && i + 1 < cmd.length) out.push(cmd[i + 1]);
      else if (cmd[i].startsWith(`${flag}=`)) out.push(cmd[i].slice(flag.length + 1));
    }
  }
  // forma embutida: /bin/sh -c "... -ngl 0 ..." (containers llama-cpu usam shell)
  for (const part of cmd) {
    if (!/\s/.test(part)) continue;
    for (const flag of flags) {
      const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = new RegExp(`(?:^|\\s)${escaped}(?:=|\\s+)(\\S+)`).exec(part);
      if (match) out.push(match[1]);
    }
  }
  return out;
}

function matchFlag(cmd: string[], flags: string[]): string | undefined {
  return matchAllFlags(cmd, flags)[0];
}

/** Reconstrói a linha de comando shell-quota para exibição. */
export function formatCmd(cmd: string[]): string {
  return cmd.map((part) => (/^[A-Za-z0-9_./:=@+,-]+$/.test(part) ? part : `'${part.replace(/'/g, "'\\''")}'`)).join(" ");
}

// ── Patch de params na config do Gateway ──────────────────────────────────────

/**
 * Merge em `agents.defaults.models[ref].params` via config.patch (hot-reload).
 * null remove a chave específica; demais params são preservados.
 */
export function buildModelParamsPatch(modelRef: string, params: Record<string, string | number | boolean | null>): string {
  return JSON.stringify({ agents: { defaults: { models: { [modelRef]: { params } } } } });
}

export function normalizeContainerState(state: string | undefined): DockerContainerInfo["state"] {
  const known = ["running", "restarting", "paused", "exited", "dead", "created", "removing"];
  return state && known.includes(state) ? (state as DockerContainerInfo["state"]) : "unknown";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

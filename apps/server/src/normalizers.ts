import {
  AgentSchema,
  ChatActivityEventSchema,
  ChatEventSchema,
  ChatMessageSchema,
  SessionSchema,
  type Agent,
  type ChatActivityEvent,
  type ChatEvent,
  type ChatMessage,
  type Session,
  type SessionsResponse,
} from "@alexandretorqueti/openclaw-console-contracts";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { statSync } from "node:fs";
import type { GatewayEventFrame } from "@alexandretorqueti/openclaw-gateway-client";

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function bool(value: unknown): boolean | undefined { return typeof value === "boolean" ? value : undefined; }
function number(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
function timestamp(value: unknown): number | undefined {
  const result = number(value);
  if (result !== undefined) return Math.max(0, Math.trunc(result));
  if (typeof value === "string") { const parsed = Date.parse(value); if (Number.isFinite(parsed)) return parsed; }
  return undefined;
}
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  // O Gateway grava a resposta de uma mesma mensagem em múltiplos blocos de
  // texto (split de streaming em pontos arbitrários, por vezes intercalando
  // `thinking` entre eles). São fragmentos contíguos do MESMO texto: a quebra
  // de linha entre eles nunca existiu na mensagem original. Unir com "" preserva
  // as keywords de contrato do Motor ("VEREDITO:", "::DONE::") de serem rasgadas
  // no meio da palavra. Apenas saídas de ferramenta ("toolresult") são
  // artefatos independentes e continuam separadas por "\n".
  type Segment = { fragment: boolean; s: string };
  const segments: Segment[] = [];
  for (const part of value) {
    if (typeof part === "string") {
      if (part) segments.push({ fragment: true, s: part });
      continue;
    }
    const item = record(part);
    const type = text(item.type)?.toLowerCase().replace(/[_-]/g, "");
    if (type === "thinking" || type === "reasoning" || isToolCallType(type)) continue;
    const raw = typeof item.text === "string" ? item.text
      : typeof item.content === "string" ? item.content
      : type === "toolresult" && typeof item.output === "string" ? item.output
      : undefined;
    if (raw && raw.trim()) segments.push({ fragment: type !== "toolresult", s: raw });
  }
  let out = "";
  let prevFragment: boolean | undefined;
  for (const seg of segments) {
    if (!out) out = seg.s;
    else out += prevFragment && seg.fragment ? seg.s : `\n${seg.s}`;
    prevFragment = seg.fragment;
  }
  return out;
}
function thinkingText(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  const thinking = value.map((part) => {
    const item = record(part);
    const type = text(item.type)?.toLowerCase().replace(/[_-]/g, "");
    if (type !== "thinking" && type !== "reasoning") return undefined;
    return text(item.thinking) ?? text(item.text) ?? text(item.content);
  }).filter((value): value is string => Boolean(value)).join("\n");
  return text(thinking);
}
function isToolCallType(type?: string): boolean {
  return type === "toolcall" || type === "tooluse" || type === "functioncall";
}

function safeParseJson(value: unknown): unknown {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

// Canvas exibido em bolhas de chat. O Gateway persiste o preview como JSON no
// texto do tool (ferramenta `canvas`); aqui extraímos a URL + título para o
// front renderizar como card. Mantido em espelho com `coerceCanvasPreview`
// do OpenClaw (src/chat/canvas-render.ts).
function canvasPreviewFromText(raw: unknown): ChatMessage["canvas"] {
  const parsed = record(safeParseJson(raw));
  if (text(parsed.kind)?.trim().toLowerCase() !== "canvas") return undefined;
  const view = record(parsed.view);
  const source = record(parsed.source);
  const presentation = record(parsed.presentation);
  const url = text(view.url) ?? text(view.entryUrl) ?? (text(source.type)?.toLowerCase() === "url" ? text(source.url) : undefined);
  if (!url) return undefined;
  const title = text(presentation.title) ?? text(view.title);
  const viewId = text(view.id) ?? text(view.docId);
  return { url, ...(title ? { title } : {}), ...(viewId ? { viewId } : {}) };
}

// Referências de mídia que o Gateway coloca no texto das mensagens. Duas formas:
// - `media://inbound/<id>` / `MEDIA:<id>` — imagens recebidas (arquivo em
//   `<state>/media/inbound/<id>`); viram `/api/media/inbound/<id>`.
// - `MEDIA:/caminho/absoluto` — mídia gerada por ferramenta (ex.: `image_generate`),
//   arquivo em `<state>/media/<subpasta>/<arquivo>` (ex.: `generated/`,
//   `tool-image-generation/`); viram `/api/media/file/<subpasta>/<arquivo>`.
// Fora da raiz de mídia, com travessia ou extensão não-imagem: ignorado (o texto do
// caminho permanece na mensagem). O front renderiza anexos como `<img>`. A raiz usa o
// mesmo env do BFF (`defaultAgentWorkspaceRoot` em index.ts).
function mediaStoreRoot(): string {
  return resolve(process.env.OPENCLAW_AGENT_WORKSPACE_ROOT?.trim() || "/data/.openclaw", "media");
}

const MEDIA_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".avif"]);

// Placeholder que o Gateway devolve no lugar de mensagens do transcript acima
// de 256 KB (ex.: conclusão de image_generate com a imagem em base64). O BFF
// recupera as referências de mídia direto do transcript (oversized-media.ts).
export const OVERSIZED_HISTORY_PLACEHOLDER = "[chat.history omitted: message too large]";

// Contexto para montar as URLs públicas de mídia. O BFF vive atrás de um túnel
// (`OPENCLAW_PUBLIC_URL`, ex.: https://openclaw-api.webconnect.com.br) e os <img>
// do console NÃO enviam header Authorization — por isso a URL devolvida precisa
// ser ABSOLUTA e levar o token no query (`?token=`), que o hook de auth já aceita.
// Sem publicUrl/token (dev local, front e BFF no mesmo host), mantém caminho relativo.
interface MediaUrlContext { publicUrl?: string; token?: string; }
let mediaUrlCtx: MediaUrlContext = {};
export function setMediaUrlContext(ctx: MediaUrlContext): void { mediaUrlCtx = ctx; }
function absoluteMediaUrl(path: string): string {
  const base = mediaUrlCtx.publicUrl?.trim();
  if (!base) return path;
  const url = new URL(path, base.replace(/\/$/, ""));
  if (mediaUrlCtx.token) url.searchParams.set("token", mediaUrlCtx.token);
  return url.toString();
}

function mediaFileExists(absPath: string): boolean {
  try { return statSync(absPath).isFile(); } catch { return false; }
}

function classifyMediaRef(token: string): { source: string; url: string; exists?: boolean } | undefined {
  // Token solto (sem `media://inbound/`) só vale como id de inbound se parecer
  // arquivo de imagem: sem isso, qualquer palavra capturada pelo scan (ex.: o
  // "there" de "Wikimedia: there are…") virava anexo fantasma com 404 na tela.
  const dot = token.lastIndexOf(".");
  const bareImageId = dot > 0 && MEDIA_IMAGE_EXTS.has(token.slice(dot).toLowerCase()) ? token : undefined;
  // `media://inbound/<id>` é uma referência ESTRUTURADA do Gateway (anexo que
  // realmente foi persistido) — trataremos como autoritativa.
  const explicitInbound = token.match(/^media:\/\/inbound\/([A-Za-z0-9._-]+)$/i)?.[1];
  if (explicitInbound) return { source: explicitInbound, url: absoluteMediaUrl(`/api/media/inbound/${encodeURIComponent(explicitInbound)}`) };
  // Token solto citado pelo modelo em texto livre (ex.: `MEDIA: webcam-2026-12-07-10-31-33.jpg`):
  // o Gateway pode citar um nome que nunca foi gravado (a captura da tool voltou só
  // como base64 no contexto). Sem o arquivo em `<state>/media/inbound/`, o proxy dá
  // 404 e o front mostra o chip "imagem indisponível" — marcamos exists=false aqui.
  const bareInbound = /^[A-Za-z0-9._-]+$/.test(token) ? bareImageId : undefined;
  if (bareInbound) {
    return {
      source: bareInbound,
      url: absoluteMediaUrl(`/api/media/inbound/${encodeURIComponent(bareInbound)}`),
      exists: mediaFileExists(resolve(mediaStoreRoot(), "inbound", bareInbound)),
    };
  }
  if (token.startsWith("/")) {
    const rel = relative(mediaStoreRoot(), token);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    const segments = rel.split("/");
    if (segments.length !== 2 || segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment))) return undefined;
    const dot = segments[1].lastIndexOf(".");
    if (dot < 0 || !MEDIA_IMAGE_EXTS.has(segments[1].slice(dot).toLowerCase())) return undefined;
    // O Gateway pode citar um MEDIA: cujo arquivo nunca foi gravado (ex.: modelo
    // antecipa o caminho antes do task de geração concluir). Sem o arquivo, a
    // rota de proxy daria 404 e o <img> apareceria quebrado na bolha. Marcamos
    // como inexistente: a linha MEDIA: sai do texto, mas nenhum anexo é criado.
    const exists = mediaFileExists(resolve(mediaStoreRoot(), rel));
    return { source: rel, url: absoluteMediaUrl(`/api/media/file/${segments.map(encodeURIComponent).join("/")}`), exists };
  }
  return undefined;
}

export type MediaRef = { source: string; url: string; raw: string; mimeType?: string; exists?: boolean };

export function extractMediaRefs(value: unknown): MediaRef[] {
  const refs: MediaRef[] = [];
  const seen = new Set<string>();
  const add = (token: string, raw: string, mimeType?: string) => {
    const classified = classifyMediaRef(token.trim());
    if (!classified || seen.has(classified.source)) return;
    seen.add(classified.source);
    refs.push({ ...classified, raw, ...(mimeType ? { mimeType } : {}) });
  };
  const scan = (value: unknown) => {
    if (typeof value !== "string") return;
    // `(?<![A-Za-z0-9_])` exige fronteira antes de MEDIA: — sem ela, o regex
    // case-insensitive casava o "media:" de "Wikimedia: there…" e criava anexo
    // fantasma a partir de texto comum.
    for (const match of value.matchAll(/media:\/\/inbound\/[A-Za-z0-9_.-]+|(?<![A-Za-z0-9_])MEDIA:[ \t]*\S+/gi)) {
      const full = match[0];
      const token = /^media:\/\//i.test(full) ? full : full.slice(full.indexOf(":") + 1).trim();
      add(token, full);
    }
  };
  if (typeof value === "string") { scan(value); return refs; }
  if (Array.isArray(value)) {
    for (const part of value) {
      const item = record(part);
      const type = text(item.type)?.toLowerCase().replace(/[_-]/g, "");
      if (type === "image" || type === "file") {
        const source = text(item.source) ?? text(item.url) ?? text(item.id);
        if (source) add(source, source, text(item.mimeType));
        continue;
      }
      scan(item.text);
      scan(item.content);
      scan(item.output);
    }
  }
  return refs;
}

// Remove do texto do assistente as referências `MEDIA:...` já convertidas em anexo,
// para o caminho bruto do arquivo não aparecer na tela.
function stripConvertedMediaRefs(content: string, refs: MediaRef[]): string {
  let out = content;
  for (const ref of refs) {
    if (!/^MEDIA:/i.test(ref.raw)) continue;
    out = out.split(ref.raw).join("");
  }
  if (out === content) return content;
  return out.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
}

export function toMessageAttachment(ref: MediaRef): NonNullable<ChatMessage["attachments"]>[number] {
  return {
    kind: "image",
    url: ref.url,
    source: ref.source,
    ...(ref.mimeType ? { mimeType: ref.mimeType } : {}),
  };
}

// task-p19-1432 (Anexo no chat): além do texto, o Gateway grava no registro do
// usuário os campos estruturados `MediaPath`/`MediaPaths` (+ `MediaType`/
// `MediaTypes`) apontando para o arquivo em `<state>/media/inbound/<arquivo>`.
// Quando a mensagem chega sem referência `media://` no conteúdo (ex.: o próprio
// console envia legenda fallback "(anexo)"; canais de mídia usam
// "[User sent media without caption]"), nada virava attachment e a bolha
// mostrava só a palavra. Este mapeamento aplica a mesma política de
// `classifyMediaRef`: caminho sob a raiz inbound (sem travessia), mídia
// image/* (tipo declarado ou extensão de imagem) e arquivo EXISTENTE em disco
// — inexistente não vira attachment. Caminhos não-imagem (ex.: PDF) seguem
// com o comportamento atual (texto preservado, nenhum anexo).
const USER_MEDIA_PLACEHOLDERS = new Set(["(anexo)", "[User sent media without caption]"]);
const MAX_MESSAGE_ATTACHMENTS = 8; // ChatMessageSchema.attachments.max(8)

function userInboundMediaAttachments(
  row: Record<string, unknown>,
  nested: Record<string, unknown>,
): NonNullable<ChatMessage["attachments"]> {
  const rawPaths: unknown[] = Array.isArray(row.MediaPaths) ? row.MediaPaths
    : Array.isArray(nested.MediaPaths) ? nested.MediaPaths
    : [row.MediaPath ?? nested.MediaPath];
  if (rawPaths.length === 0) return [];
  const rawTypes: unknown[] = Array.isArray(row.MediaTypes) ? row.MediaTypes
    : Array.isArray(nested.MediaTypes) ? nested.MediaTypes
    : [];
  const fallbackType = text(row.MediaType) ?? text(nested.MediaType);
  const inboundRoot = resolve(mediaStoreRoot(), "inbound");
  const out: NonNullable<ChatMessage["attachments"]> = [];
  const seen = new Set<string>();
  rawPaths.forEach((rawPath, index) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const candidate = isAbsolute(rawPath)
      ? resolve(rawPath)
      // Caminhos sandbox-relative (ex.: `media/inbound/<arquivo>` do staging
      // de ferramentas) só valem quando terminam em inbound/<arquivo>.
      : /(?:^|\/)media\/inbound\/[^/]+$/.test(rawPath)
        ? resolve(inboundRoot, basename(rawPath))
        : undefined;
    if (!candidate) return;
    const rel = relative(inboundRoot, candidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes("/")) return;
    const type = (typeof rawTypes[index] === "string" ? rawTypes[index] : undefined)
      ?? (rawPaths.length === 1 ? fallbackType : undefined);
    const mimeType = type?.trim();
    const dot = rel.lastIndexOf(".");
    const imageByExt = dot > 0 && MEDIA_IMAGE_EXTS.has(rel.slice(dot).toLowerCase());
    if (mimeType && !/^image\//i.test(mimeType)) return;
    if (!mimeType && !imageByExt) return;
    if (!mediaFileExists(resolve(inboundRoot, rel))) return;
    if (seen.has(rel)) return;
    seen.add(rel);
    out.push({
      kind: "image",
      url: absoluteMediaUrl(`/api/media/inbound/${encodeURIComponent(rel)}`),
      source: rel,
      ...(mimeType ? { mimeType } : {}),
    });
  });
  return out;
}

function toolCalls(value: unknown): Array<{ name: string; input?: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((part) => {
    const item = record(part);
    const type = text(item.type)?.toLowerCase().replace(/[_-]/g, "");
    if (!isToolCallType(type)) return [];
    const name = text(item.name) ?? text(item.toolName) ?? "ferramenta";
    const rawInput = item.arguments ?? item.args ?? item.input;
    if (rawInput === undefined) return [{ name }];
    try { return [{ name, input: typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput, null, 2) }]; }
    catch { return [{ name }]; }
  });
}
function normalizedRole(value: string): "user" | "assistant" | "system" | "tool" | "unknown" {
  const role = value.toLowerCase().replace(/[_-]/g, "");
  if (role === "user" || role === "assistant" || role === "system") return role;
  if (role === "tool" || role === "toolresult" || role === "function") return "tool";
  return "unknown";
}
function normalizeModel(value: unknown): string | undefined {
  if (typeof value === "string") return text(value);
  const model = record(value);
  return text(model.primary) ?? text(model.id);
}

export function normalizeAgents(payload: unknown): { agents: Agent[]; defaultAgentId?: string; mainSessionKey?: string } {
  const root = record(payload);
  const rows = Array.isArray(root.agents) ? root.agents : Array.isArray(payload) ? payload : [];
  const defaultAgentId = text(root.defaultId) ?? text(root.defaultAgentId);
  const agents = rows.flatMap((value, index) => {
    const row = record(value); const identity = record(row.identity);
    const id = text(row.id); if (!id) return [];
    const parsed = AgentSchema.safeParse({
      id,
      name: text(row.name) ?? text(identity.name) ?? id,
      role: text(identity.theme) ?? text(row.role),
      emoji: text(identity.emoji),
      avatar: text(identity.avatarUrl) ?? text(identity.avatar),
      model: normalizeModel(row.model),
      workspace: text(row.workspace),
      status: index === 0 || id === defaultAgentId ? "online" : "unknown",
      isDefault: id === defaultAgentId,
    });
    return parsed.success ? [parsed.data] : [];
  });
  return { agents, ...(defaultAgentId ? { defaultAgentId } : {}), ...(text(root.mainKey) ? { mainSessionKey: text(root.mainKey) } : {}) };
}

export function normalizeSessions(payload: unknown): SessionsResponse {
  const root = record(payload);
  const rows = Array.isArray(root.sessions) ? root.sessions : Array.isArray(payload) ? payload : [];
  const sessions = rows.flatMap((value) => {
    const row = record(value);
    const key = text(row.key) ?? text(row.sessionKey); const agentId = agentFromKey(key) ?? text(row.agentId);
    if (!key || !agentId) return [];
    const active = bool(row.active) ?? bool(row.hasActiveRun) ?? false;
    const archived = bool(row.archived) ?? false;
    const contextTokens = number(row.contextTokens);
    const totalTokens = number(row.totalTokens);
    const suppliedContextPercent = number(row.contextPercent);
    const contextPercent = suppliedContextPercent ?? (
      contextTokens !== undefined && contextTokens > 0 && totalTokens !== undefined
        ? (totalTokens / contextTokens) * 100
        : 0
    );
    const parsed = SessionSchema.safeParse({
      key, agentId,
      title: text(row.displayName) ?? text(row.title) ?? text(row.derivedTitle) ?? text(row.label) ?? text(row.lastMessagePreview) ?? key,
      sessionId: text(row.sessionId), label: text(row.label), category: text(row.category),
      state: archived ? "archived" : active ? "active" : "idle",
      updatedAt: timestamp(row.updatedAt) ?? timestamp(row.updatedAtMs), createdAt: timestamp(row.createdAt) ?? timestamp(row.createdAtMs),
      archived, pinned: bool(row.pinned) ?? false, unread: bool(row.unread) ?? false,
      lastReadAt: timestamp(row.lastReadAt), lastActivityAt: timestamp(row.lastActivityAt), hasActiveRun: active,
      status: text(row.status), endedAt: timestamp(row.endedAt) ?? timestamp(row.endedAtMs),
      parentSessionKey: text(row.parentSessionKey) ?? text(row.forkedFromParent), spawnedBy: text(row.spawnedBy),
      model: normalizeModel(row.model), modelProvider: text(row.modelProvider), contextTokens, totalTokens,
      contextPercent: Math.max(0, Math.min(100, contextPercent)),
      lastMessagePreview: text(row.lastMessagePreview) ?? text(record(row.lastMessage).text),
    });
    return parsed.success ? [parsed.data] : [];
  });
  return {
    sessions,
    count: number(root.count) ?? sessions.length,
    ...(number(root.totalCount) !== undefined ? { totalCount: number(root.totalCount) } : {}),
    ...(bool(root.hasMore) !== undefined ? { hasMore: bool(root.hasMore) } : {}),
    ...(number(root.nextOffset) !== undefined ? { nextOffset: number(root.nextOffset) } : {}),
  };
}
function agentFromKey(key?: string): string | undefined {
  if (!key?.startsWith("agent:")) return undefined;
  return text(key.split(":")[1]);
}

export function normalizeMessage(value: unknown): ChatMessage | undefined {
  const row = record(value);
  const nested = record(row.message);
  const gatewayMetadata = record(row.__openclaw);
  // `chat.message.get` only accepts the Gateway's persisted message id. Do not
  // manufacture one from the position/timestamp: it looks valid to consumers,
  // but can never be used to retrieve a truncated message in full.
  // Gateway history responses store the canonical id in `__openclaw.id`.
  const id = text(row.id) ?? text(row.messageId) ?? text(row.message_id)
    ?? text(nested.id) ?? text(nested.messageId)
    ?? text(gatewayMetadata.id) ?? text(gatewayMetadata.messageId);
  if (!id) return undefined;
  const roleValue = text(row.role) ?? text(nested.role) ?? "unknown";
  let role = normalizedRole(roleValue);
  const body = row.content ?? nested.content ?? row.text;
  const thinking = role === "assistant" ? thinkingText(body) : undefined;
  const calls = role === "assistant" ? toolCalls(body) : [];
  let content = contentText(body);
  let toolName = text(row.toolName) ?? text(row.tool_name) ?? text(row.name);
  let status = text(row.status);
  if (role === "assistant" && !content.trim() && calls.length > 0) {
    role = "tool";
    toolName = calls.map((call) => call.name).join(", ");
    content = calls.map((call) => call.input ? `${call.name}\n${call.input}` : call.name).join("\n\n");
    status = "requested";
  } else if (role === "assistant" && !content.trim() && !thinking) {
    return undefined;
  }
  if (role === "tool") {
    const isError = bool(row.isError) ?? bool(row.is_error) ?? false;
    status = isError ? "error" : status ?? "completed";
  }
  // Canvas: o Gateway injeta o preview como JSON no texto do tool (ferramenta
  // `canvas`) e também como bloco `{type:"canvas"}` no content da mensagem
  // assistente (chat-display-projection). Extraímos a URL/título para o front
  // renderizar como card; a URL aponta para `/__openclaw__/canvas/...` do
  // próprio host do console.
  let canvas = role === "tool" ? canvasPreviewFromText(content) : undefined;
  if (!canvas && Array.isArray(body)) {
    for (const part of body) {
      const item = record(part);
      if (text(item.type)?.toLowerCase() === "canvas") {
        const preview = record(item.preview);
        const url = text(preview.url) ?? text(preview.entryUrl);
        if (url) {
          const title = text(preview.title);
          const viewId = text(preview.viewId) ?? text(preview.id);
          canvas = { url, ...(title ? { title } : {}), ...(viewId ? { viewId } : {}) };
          break;
        }
      }
    }
  }
  // Mídia nas mensagens: imagens recebidas (`media://inbound/<id>`) e geradas por
  // ferramenta (`MEDIA:/caminho/absoluto` sob o media store). O BFF expõe em
  // `/api/media/inbound/<id>` e `/api/media/file/<subpasta>/<arquivo>` (proxies
  // autenticados). No texto do assistente, as referências convertidas saem do
  // texto (a imagem aparece como anexo, não como caminho).
  const mediaRefs = extractMediaRefs(body);
  const attachments = mediaRefs.filter((ref) => ref.exists !== false).map(toMessageAttachment);
  if (role === "assistant" && mediaRefs.length > 0) content = stripConvertedMediaRefs(content, mediaRefs);
  if (role === "user") {
    // Mescla os attachments estruturados de mídia do usuário com os refs já
    // extraídos do conteúdo, deduplicando por url/source e respeitando o teto
    // de 8 do schema. Quando o placeholder de legenda some em favor da imagem,
    // a bolha mostra o anexo (precedente: OVERSIZED_PLACEHOLDER no painel).
    const inboundAttachments = userInboundMediaAttachments(row, nested);
    if (inboundAttachments.length > 0) {
      const seenSources = new Set(attachments.map((attachment) => attachment.source));
      const seenUrls = new Set(attachments.map((attachment) => attachment.url));
      for (const attachment of inboundAttachments) {
        if (seenSources.has(attachment.source) || seenUrls.has(attachment.url)) continue;
        seenSources.add(attachment.source);
        seenUrls.add(attachment.url);
        attachments.push(attachment);
      }
      if (attachments.length > MAX_MESSAGE_ATTACHMENTS) attachments.splice(MAX_MESSAGE_ATTACHMENTS);
      if (USER_MEDIA_PLACEHOLDERS.has(content.trim())) content = "";
    }
  }
  const createdAt = timestamp(row.timestamp) ?? timestamp(row.createdAt) ?? timestamp(row.ts);
  const parsed = ChatMessageSchema.safeParse({
    id,
    role, content, ...(thinking ? { thinking } : {}), author: text(row.author) ?? text(row.name), createdAt,
    runId: text(row.runId), status, stopReason: text(row.stopReason), toolName,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(canvas ? { canvas } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

export function normalizeHistory(payload: unknown, sessionKey: string) {
  const root = record(payload);
  const rows = Array.isArray(root.messages) ? root.messages : [];
  return {
    sessionKey,
    ...(text(root.sessionId) ? { sessionId: text(root.sessionId) } : {}),
    messages: rows.flatMap((value) => { const message = normalizeMessage(value); return message ? [message] : []; }),
    ...(bool(root.hasMore) !== undefined ? { hasMore: bool(root.hasMore) } : {}),
    ...(number(root.nextOffset) !== undefined ? { nextOffset: number(root.nextOffset) } : {}),
  };
}

// ── Atividade ao vivo (eventos `agent` do Gateway) ──────────────────────────
// O Gateway transmite ferramentas/pensamento como eventos `agent` (streams
// "tool"/"thinking"); o chat delta só carrega texto. Sem isso, os blocos
// "Atividade técnica"/"Pensando" só aparecem quando o histórico persistido é
// rebuscado no fim da execução (ou num F5). Reempacamos como ChatMessage para
// reaproveitar a renderização do histórico, com ids `live-*` determinísticos
// (upsert por id no front; o loadHistory terminal substitui tudo pela versão
// persistida).
const LIVE_CONTENT_LIMIT = 16_000;
const LIVE_THINKING_LIMIT = 24_000;
const LIVE_ARGS_LIMIT = 6_000;

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}\n… (truncado)` : value;
}

function liveResultText(value: unknown): string {
  if (typeof value === "string") return truncate(value, LIVE_CONTENT_LIMIT);
  if (Array.isArray(value)) {
    const text = contentText(value);
    if (text) return truncate(text, LIVE_CONTENT_LIMIT);
  }
  const row = record(value);
  if (Object.keys(row).length === 0) return typeof value === "object" && value !== null ? "" : String(value ?? "");
  const content = row.content !== undefined ? contentText(row.content) : "";
  if (content) return truncate(content, LIVE_CONTENT_LIMIT);
  try { return truncate(JSON.stringify(value, null, 2) ?? "", LIVE_CONTENT_LIMIT); }
  catch { return ""; }
}

function liveArgsText(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return truncate(value, LIVE_ARGS_LIMIT);
  try { return truncate(JSON.stringify(value, null, 2) ?? "", LIVE_ARGS_LIMIT); }
  catch { return ""; }
}

export function normalizeAgentEvent(frame: GatewayEventFrame): ChatActivityEvent | undefined {
  if (frame.event !== "agent") return undefined;
  const payload = record(frame.payload);
  const runId = text(payload.runId);
  const sessionKey = text(payload.sessionKey);
  const stream = text(payload.stream);
  const data = record(payload.data);
  if (!runId || !sessionKey) return undefined;
  const ts = timestamp(payload.ts) ?? Date.now();
  const agentId = text(payload.agentId);
  const seq = number(payload.seq) ?? frame.seq ?? 0;
  let message: ChatMessage | undefined;
  let resultChars: number | undefined;
  if (stream === "tool") {
    const phase = text(data.phase)?.toLowerCase();
    const name = text(data.name) ?? text(data.toolName) ?? "ferramenta";
    const toolCallId = text(data.toolCallId) ?? `${runId}:${seq}`;
    const id = `live-tool-${toolCallId}`;
    if (phase === "start") {
      const args = liveArgsText(data.args ?? data.input);
      message = { id, role: "tool", content: args ? `${name}\n${args}` : name, status: "requested", toolName: name, runId, createdAt: ts };
    } else if (phase === "update") {
      const partial = data.partialResult;
      if (partial === undefined) return undefined;
      message = { id, role: "tool", content: liveResultText(partial), status: "running", toolName: name, runId, createdAt: ts };
    } else if (phase === "result") {
      message = {
        id, role: "tool", content: liveResultText(data.result),
        status: bool(data.isError) ? "error" : "completed", toolName: name, runId, createdAt: ts,
      };
      // Tamanho real do resultado (antes do truncamento de exibição) — sinal
      // p/ o guardião detectar "arquivo inteiro/test sem filtro no contexto".
      const rawResult = data.result;
      resultChars = typeof rawResult === "string" ? rawResult.length : (() => {
        try { return JSON.stringify(rawResult ?? "").length; } catch { return 0; }
      })();
    }
  } else if (stream === "item") {
    // Gateway 2026.7.1+ emite ferramentas como `stream:"item"` (kind "tool" e
    // um espelho kind "command") em vez de `stream:"tool"`. Sem este ramo o
    // guardião ficava CEGO para tool-calls (loop de tool nunca contava) e a
    // atividade ao vivo do chat parava de aparecer. `meta` traz o resumo dos
    // argumentos (humano, ~64 chars) — único sinal de args no broadcast.
    const kind = text(data.kind)?.toLowerCase();
    const phase = text(data.phase)?.toLowerCase();
    const name = text(data.name) ?? text(data.toolName) ?? "ferramenta";
    const toolCallId = text(data.toolCallId) ?? text(data.itemId)?.replace(/^[^:]+:/, "") ?? `${runId}:${seq}`;
    const id = `live-tool-${toolCallId}`;
    if (kind === "tool" && phase === "start") {
      const args = liveArgsText(data.meta);
      message = { id, role: "tool", content: args ? `${name}\n${args}` : name, status: "requested", toolName: name, runId, createdAt: ts };
    } else if (kind === "tool" && phase === "end") {
      const status = text(data.status)?.toLowerCase();
      message = { id, role: "tool", content: "", status: status === "error" || status === "failed" ? "error" : "completed", toolName: name, runId, createdAt: ts };
    }
  } else if (stream === "command_output") {
    // Saída real do comando (só existe no stream de command_output): o mesmo
    // id do card da tool faz upsert no front e devolve o `resultChars` que o
    // xerife de contexto usa.
    const phase = text(data.phase)?.toLowerCase();
    // command_output NÃO traz `name`; não fabricar "ferramenta" no upsert — o
    // card já foi criado pelo item(start) com o nome real.
    const name = text(data.name) ?? text(data.toolName) ?? "";
    const toolCallId = text(data.toolCallId) ?? text(data.itemId)?.replace(/^[^:]+:/, "") ?? `${runId}:${seq}`;
    if (phase === "end") {
      const rawOutput = data.output;
      message = {
        id: `live-tool-${toolCallId}`, role: "tool", content: liveResultText(rawOutput),
        status: bool(data.isError) || text(data.status)?.toLowerCase() === "error" ? "error" : "completed", ...(name ? { toolName: name } : {}), runId, createdAt: ts,
      };
      resultChars = typeof rawOutput === "string" ? rawOutput.length : (() => {
        try { return JSON.stringify(rawOutput ?? "").length; } catch { return 0; }
      })();
    } else if (phase === "delta" && data.output !== undefined) {
      // Progresso ao vivo do comando (equivalente ao antigo tool/update).
      message = { id: `live-tool-${toolCallId}`, role: "tool", content: liveResultText(data.output), status: "running", ...(name ? { toolName: name } : {}), runId, createdAt: ts };
    }
  } else if (stream === "thinking") {
    const thinking = text(data.text);
    if (thinking) message = { id: `live-thinking-${runId}`, role: "assistant", content: "", thinking: truncate(thinking, LIVE_THINKING_LIMIT), runId, createdAt: ts };
  }
  if (!message) return undefined;
  const parsed = ChatActivityEventSchema.safeParse({
    runId, sessionKey, ...(agentId ? { agentId } : {}), seq, message,
    ...(resultChars !== undefined ? { resultChars } : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

export function normalizeChatEvent(frame: GatewayEventFrame): ChatEvent | undefined {
  if (frame.event !== "chat") return undefined;
  const payload = record(frame.payload); const state = text(payload.state);
  if (!state || !["delta", "final", "aborted", "error"].includes(state)) return undefined;
  const message = payload.message === undefined ? undefined : normalizeMessage(payload.message);
  const stopReasonOut = ["final", "aborted", "error"].includes(state) ? text(payload.stopReason) : undefined;
  const declaredErrorKind = ["refusal", "timeout", "rate_limit", "context_length", "unknown"].includes(String(payload.errorKind))
    ? String(payload.errorKind)
    : undefined;
  // Gateway 2026.7.1 marca turno incompleto por teto de saída como stopReason="length"
  // sem errorKind (ou "unknown"). Cutucar "continue" não resolve limite de tamanho —
  // classifica como context_length para o watchdog pular a continuação e logar o motivo.
  const errorKindOut = state === "error"
    ? (declaredErrorKind && declaredErrorKind !== "unknown" ? declaredErrorKind : stopReasonOut === "length" ? "context_length" : declaredErrorKind)
    : undefined;
  const candidate = {
    runId: text(payload.runId), sessionKey: text(payload.sessionKey), agentId: text(payload.agentId),
    seq: number(payload.seq) ?? frame.seq ?? 0, state,
    ...(message ? { message } : {}),
    ...(state === "delta" ? { deltaText: typeof payload.deltaText === "string" ? payload.deltaText : "", replace: bool(payload.replace) } : {}),
    ...(stopReasonOut !== undefined ? { stopReason: stopReasonOut } : {}),
    ...(["aborted", "error"].includes(state) ? { errorMessage: text(payload.errorMessage) } : {}),
    ...(errorKindOut ? { errorKind: errorKindOut } : {}),
  };
  const parsed = ChatEventSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

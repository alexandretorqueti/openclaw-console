import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAgentEvent, normalizeChatEvent, normalizeHistory, normalizeMessage, normalizeSessions, record, setMediaUrlContext } from "./normalizers.js";

// Cria uma raiz de workspace temporária com um arquivo de mídia real, para os
// testes do ramo `MEDIA:/absoluto` (o normalizador verifica existência em disco).
function mediaRootWith(...relPaths: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "oc-media-"));
  for (const rel of relPaths) {
    const abs = join(root, "media", rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  return root;
}

test("derives context percentage and keeps each session model independent", () => {
  const result = normalizeSessions({ sessions: [
    { key: "agent:main:dashboard:a", model: "gpt-5.6-sol", modelProvider: "openai", totalTokens: 51_899, contextTokens: 372_000 },
    { key: "agent:main:dashboard:b", model: "gpt-oss:20b", modelProvider: "ollama", totalTokens: 67_447, contextTokens: 131_072 },
  ] });

  assert.deepEqual(result.sessions.map(({ model, modelProvider, contextPercent }) => ({ model, modelProvider, contextPercent })), [
    { model: "gpt-5.6-sol", modelProvider: "openai", contextPercent: 51_899 / 372_000 * 100 },
    { model: "gpt-oss:20b", modelProvider: "ollama", contextPercent: 67_447 / 131_072 * 100 },
  ]);
});

test("projects tool activity compactly and preserves available thinking", () => {
  const history = normalizeHistory({ messages: [
    { id: "message-1", role: "assistant", content: [{ type: "thinking", thinking: "internal" }] },
    { id: "message-2", role: "assistant", timestamp: 1, content: [{ type: "thinking", thinking: "internal" }, { type: "toolCall", name: "exec", arguments: { command: "pwd" } }] },
    { id: "message-3", role: "toolResult", timestamp: 2, toolName: "exec", isError: false, content: [{ type: "text", text: "/app" }] },
    { id: "message-4", role: "toolResult", timestamp: 3, toolName: "read", isError: true, content: [{ type: "text", text: "not found" }] },
    { id: "message-5", role: "assistant", timestamp: 4, content: [{ type: "text", text: "Resposta final" }] },
  ] }, "agent:main:test");

  assert.deepEqual(history.messages.map(({ role, toolName, status, content, thinking }) => ({ role, toolName, status, content, thinking })), [
    { role: "assistant", toolName: undefined, status: undefined, content: "", thinking: "internal" },
    { role: "tool", toolName: "exec", status: "requested", content: "exec\n{\n  \"command\": \"pwd\"\n}", thinking: "internal" },
    { role: "tool", toolName: "exec", status: "completed", content: "/app", thinking: undefined },
    { role: "tool", toolName: "read", status: "error", content: "not found", thinking: undefined },
    { role: "assistant", toolName: undefined, status: undefined, content: "Resposta final", thinking: undefined },
  ]);
});

test("preserves the Gateway message id used to retrieve truncated history entries", () => {
  const sessionKey = "agent:main:test";
  const history = normalizeHistory({ messages: [
    { id: "gateway-message-123", role: "assistant", content: "...(truncated)..." },
  ] }, sessionKey);

  assert.equal(history.messages[0]?.id, "gateway-message-123");
});

test("accepts every Gateway message-id shape without synthesizing a replacement", () => {
  const sessionKey = "agent:main:test";
  const cases = [
    [{ id: "row-id", role: "assistant", content: "a" }, "row-id"],
    [{ messageId: "row-message-id", role: "assistant", content: "a" }, "row-message-id"],
    [{ message_id: "row-message-id-snake", role: "assistant", content: "a" }, "row-message-id-snake"],
    [{ message: { id: "nested-id", role: "assistant", content: "a" } }, "nested-id"],
    [{ message: { messageId: "nested-message-id", role: "assistant", content: "a" } }, "nested-message-id"],
    [{ __openclaw: { id: "gateway-metadata-id" }, role: "assistant", content: "a" }, "gateway-metadata-id"],
    [{ __openclaw: { messageId: "gateway-metadata-message-id" }, role: "assistant", content: "a" }, "gateway-metadata-message-id"],
  ] as const;

  for (const [payload, expectedId] of cases) {
    assert.equal(normalizeHistory({ messages: [payload] }, sessionKey).messages[0]?.id, expectedId);
  }
  assert.deepEqual(normalizeHistory({ messages: [{ role: "assistant", content: "a" }] }, sessionKey).messages, []);
});

test("uses the same Gateway id for history and full-message responses", () => {
  const sessionKey = "agent:main:test";
  const history = normalizeHistory({ messages: [
    { message_id: "gateway-message-123", role: "assistant", content: "...(truncated)..." },
  ] }, sessionKey);
  const complete = normalizeMessage({ message: {
    messageId: "gateway-message-123", role: "assistant", content: "A mensagem integral retornada pelo Gateway.",
  } });

  assert.equal(history.messages[0]?.id, "gateway-message-123");
  assert.equal(complete?.id, history.messages[0]?.id);
  assert.equal(complete?.content, "A mensagem integral retornada pelo Gateway.");
});

test("Gateway history ids retrieve the matching complete message", async () => {
  const sessionKey = "agent:main:test";
  let requestedMessageId: string | undefined;
  const rpc = async (method: string, params: Record<string, unknown>) => {
    if (method === "chat.history") {
      assert.equal(params.sessionKey, sessionKey);
      return { messages: [{ messageId: "gateway-message-123", role: "assistant", content: "...(truncated)..." }] };
    }
    assert.equal(method, "chat.message.get");
    assert.equal(params.sessionKey, sessionKey);
    requestedMessageId = typeof params.messageId === "string" ? params.messageId : undefined;
    return { ok: true, message: { id: "gateway-message-123", role: "assistant", content: "A mensagem integral retornada pelo Gateway." } };
  };

  const history = normalizeHistory(await rpc("chat.history", { sessionKey }), sessionKey);
  const messageId = history.messages[0]?.id;
  assert.equal(messageId, "gateway-message-123");
  const detail = record(await rpc("chat.message.get", { sessionKey, messageId }));
  const complete = normalizeMessage(detail.message);

  assert.equal(requestedMessageId, messageId);
  assert.equal(complete?.id, messageId);
  assert.equal(complete?.content, "A mensagem integral retornada pelo Gateway.");
});

test("preserves cursor metadata for infinite session pagination", () => {
  const result = normalizeSessions({ sessions: [{ key: "agent:main:a" }], count: 1, totalCount: 73, hasMore: true, nextOffset: 10 });
  assert.deepEqual({ count: result.count, totalCount: result.totalCount, hasMore: result.hasMore, nextOffset: result.nextOffset }, { count: 1, totalCount: 73, hasMore: true, nextOffset: 10 });
});

test("prefers a supplied percentage and clamps it to the contract range", () => {
  const result = normalizeSessions({ sessions: [
    { key: "agent:main:dashboard:a", contextPercent: 125, totalTokens: 1, contextTokens: 100 },
  ] });
  assert.equal(result.sessions[0]?.contextPercent, 100);
});

test("new sessions start with zero context instead of an unknown percentage", () => {
  const result = normalizeSessions({ sessions: [{ key: "agent:main:dashboard:new" }] });
  assert.equal(result.sessions[0]?.contextPercent, 0);
});

test("session key is authoritative for the owning agent", () => {
  const result = normalizeSessions({ sessions: [{ key: "agent:programador-senior:subagent:abc", agentId: "main" }] });
  assert.equal(result.sessions[0]?.agentId, "programador-senior");
});

test("SSE chat events preserve the run lifecycle fields required by the motor", () => {
  const final = normalizeChatEvent({
    type: "event",
    event: "chat",
    seq: 12,
    payload: {
      state: "final",
      runId: "run-final",
      sessionKey: "agent:main:motor",
      stopReason: "completed",
      message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
    },
  });
  assert.equal(final?.state, "final");
  assert.deepEqual(final && final.state === "final" && { state: final.state, runId: final.runId, sessionKey: final.sessionKey, stopReason: final.stopReason }, {
    state: "final",
    runId: "run-final",
    sessionKey: "agent:main:motor",
    stopReason: "completed",
  });

  const error = normalizeChatEvent({
    type: "event",
    event: "chat",
    payload: {
      state: "error",
      runId: "run-error",
      sessionKey: "agent:main:motor",
      stopReason: "failed",
      errorMessage: "model unavailable",
    },
  });
  assert.equal(error?.state, "error");
  assert.deepEqual(error && error.state === "error" && { state: error.state, runId: error.runId, sessionKey: error.sessionKey, stopReason: error.stopReason, errorMessage: error.errorMessage }, {
    state: "error",
    runId: "run-error",
    sessionKey: "agent:main:motor",
    stopReason: "failed",
    errorMessage: "model unavailable",
  });
});

test("live agent activity: tool start/result become upsertable ChatMessages", () => {
  const start = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 3,
    payload: {
      runId: "run-1", sessionKey: "agent:main:dashboard:x", agentId: "main", ts: 1_700_000_000_000,
      stream: "tool",
      data: { phase: "start", name: "exec", toolCallId: "call-1", args: { command: "pwd" } },
    },
  });
  assert.ok(start);
  assert.deepEqual({ id: start.message.id, role: start.message.role, status: start.message.status, toolName: start.message.toolName, content: start.message.content }, {
    id: "live-tool-call-1", role: "tool", status: "requested", toolName: "exec", content: "exec\n{\n  \"command\": \"pwd\"\n}",
  });

  const result = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 5,
    payload: {
      runId: "run-1", sessionKey: "agent:main:dashboard:x", seq: 5,
      stream: "tool",
      data: { phase: "result", name: "exec", toolCallId: "call-1", isError: true, result: { content: [{ type: "text", text: "boom" }] } },
    },
  });
  assert.ok(result);
  assert.deepEqual({ id: result.message.id, role: result.message.role, status: result.message.status, content: result.message.content }, {
    id: "live-tool-call-1", role: "tool", status: "error", content: "boom",
  });
});

test("live agent activity: thinking carries cumulative text and unknown streams are ignored", () => {
  const thinking = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 2,
    payload: {
      runId: "run-2", sessionKey: "agent:main:dashboard:y", seq: 2,
      stream: "thinking",
      data: { text: "vou pensar", delta: "pensar" },
    },
  });
  assert.ok(thinking);
  assert.deepEqual({ id: thinking.message.id, role: thinking.message.role, content: thinking.message.content, thinking: thinking.message.thinking }, {
    id: "live-thinking-run-2", role: "assistant", content: "", thinking: "vou pensar",
  });

  assert.equal(normalizeAgentEvent({ type: "event", event: "agent", payload: { runId: "r", sessionKey: "s", stream: "lifecycle", data: { phase: "start" } } }), undefined);
  assert.equal(normalizeAgentEvent({ type: "event", event: "agent", payload: { runId: "r", stream: "tool", data: { phase: "start", name: "exec" } } }), undefined); // sem sessionKey
  assert.equal(normalizeAgentEvent({ type: "event", event: "chat", payload: { state: "delta", runId: "r", sessionKey: "s" } }), undefined);
});

test("live agent activity: tool update keeps the card alive and truncates huge payloads", () => {
  const update = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 4,
    payload: {
      runId: "run-3", sessionKey: "agent:main:dashboard:z", seq: 4,
      stream: "tool",
      data: { phase: "update", name: "exec", toolCallId: "call-9", partialResult: "x".repeat(20_000) },
    },
  });
  assert.ok(update);
  assert.equal(update.message.id, "live-tool-call-9");
  assert.equal(update.message.status, "running");
  assert.ok(update.message.content.length < 20_000 && update.message.content.endsWith("(truncado)"));
});

test("live agent activity: gateway 2026.7.1 `item`/`command_output` streams feed the watchdog", () => {
  //shape real observado no Gateway 2026.7.1: ferramentas chegam como stream:"item"
  // (kind "tool" + espelho kind "command") e a saída em stream:"command_output".
  // Sem este mapeamento o guardião de loop nunca via tool-call.
  const start = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 11,
    payload: {
      runId: "run-item", sessionKey: "agent:main:dashboard:item", agentId: "main", ts: 1_700_000_000_011,
      stream: "item",
      data: { itemId: "tool:call-a1", kind: "tool", phase: "start", status: "running", name: "exec", meta: "run echo x → pipe wc", toolCallId: "call-a1" },
    },
  });
  assert.ok(start);
  assert.deepEqual({ id: start.message.id, role: start.message.role, status: start.message.status, toolName: start.message.toolName, content: start.message.content }, {
    id: "live-tool-call-a1", role: "tool", status: "requested", toolName: "exec", content: "exec\nrun echo x → pipe wc",
  });

  // O espelho kind "command" NÃO pode gerar segundo evento (contaria 2× por call).
  const mirror = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 12,
    payload: {
      runId: "run-item", sessionKey: "agent:main:dashboard:item", ts: 1_700_000_000_012,
      stream: "item",
      data: { itemId: "command:call-a1", kind: "command", phase: "start", status: "running", name: "exec", meta: "run echo x → pipe wc", toolCallId: "call-a1" },
    },
  });
  assert.equal(mirror, undefined);

  const end = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 13,
    payload: {
      runId: "run-item", sessionKey: "agent:main:dashboard:item", ts: 1_700_000_000_013,
      stream: "item",
      data: { itemId: "tool:call-a1", kind: "tool", phase: "end", status: "completed", name: "exec", toolCallId: "call-a1" },
    },
  });
  assert.ok(end);
  assert.deepEqual({ id: end.message.id, status: end.message.status }, { id: "live-tool-call-a1", status: "completed" });

  const output = normalizeAgentEvent({
    type: "event",
    event: "agent",
    seq: 14,
    payload: {
      runId: "run-item", sessionKey: "agent:main:dashboard:item", ts: 1_700_000_000_014,
      stream: "command_output",
      data: { itemId: "command:call-a1", phase: "end", status: "completed", name: "exec", toolCallId: "call-a1", output: "x".repeat(500) },
    },
  });
  assert.ok(output);
  assert.equal(output.message.id, "live-tool-call-a1"); // upsert no mesmo card
  assert.equal(output.resultChars, 500); // sinal do xerife de contexto
  assert.equal(output.message.status, "completed");
});

test("normalizes media://inbound refs in user content into attachments", () => {
  const msg = normalizeMessage({
    id: "m-media-1",
    role: "user",
    content: "MEDIA:media://inbound/teste---d221f5b0-63d8-4b88-890f-12a35d862561.png",
  });
  assert.ok(msg);
  assert.equal(msg.content, "MEDIA:media://inbound/teste---d221f5b0-63d8-4b88-890f-12a35d862561.png");
  assert.ok(Array.isArray(msg.attachments) && msg.attachments.length === 1);
  assert.equal(msg.attachments[0].kind, "image");
  assert.equal(msg.attachments[0].source, "teste---d221f5b0-63d8-4b88-890f-12a35d862561.png");
  assert.ok(msg.attachments[0].url.includes("/api/media/inbound/"));
});

test("normalizes canvas JSON in tool content into canvas card", () => {
  const canvasJson = JSON.stringify({
    kind: "canvas",
    view: { url: "/__openclaw__/canvas/documents/cv_123/index.html", id: "cv_123", title: "Diagrama" },
  });
  const msg = normalizeMessage({
    id: "m-canvas-1",
    role: "tool",
    content: canvasJson,
    toolName: "canvas",
  });
  assert.ok(msg);
  assert.ok(msg.canvas);
  assert.equal(msg.canvas.url, "/__openclaw__/canvas/documents/cv_123/index.html");
  assert.equal(msg.canvas.title, "Diagrama");
  assert.equal(msg.canvas.viewId, "cv_123");
});

test("normalizes canvas block in assistant content array", () => {
  const msg = normalizeMessage({
    id: "m-canvas-2",
    role: "assistant",
    content: [
      { type: "text", text: "Pronto, criei o diagrama." },
      { type: "canvas", preview: { url: "/__openclaw__/canvas/documents/cv_456/index.html", title: "Fluxo" } },
    ],
  });
  assert.ok(msg);
  assert.equal(msg.content, "Pronto, criei o diagrama.");
  assert.ok(msg.canvas);
  assert.equal(msg.canvas.url, "/__openclaw__/canvas/documents/cv_456/index.html");
  assert.equal(msg.canvas.title, "Fluxo");
});

test("ignores non-canvas JSON in tool content", () => {
  const msg = normalizeMessage({
    id: "m-canvas-3",
    role: "tool",
    content: JSON.stringify({ kind: "other", view: { url: "http://x" } }),
    toolName: "canvas",
  });
  assert.ok(msg);
  assert.equal(msg.canvas, undefined);
});

test("dedupes repeated media refs in content array", () => {
  const msg = normalizeMessage({
    id: "m-media-2",
    role: "user",
    content: [
      { type: "text", text: "olha" },
      { type: "image", source: "media://inbound/abc.png" },
      { type: "text", text: "MEDIA: abc.png" },
    ],
  });
  assert.ok(msg);
  assert.ok(Array.isArray(msg.attachments));
  assert.equal(msg.attachments.length, 1);
  assert.equal(msg.attachments[0].source, "abc.png");
});

test("normalizes generated-media MEDIA absolute paths into /api/media/file attachments and strips them from assistant text", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith("tool-image-generation/arvore-solitaria---21990f8d.png");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-media-gen-1",
      role: "assistant",
      content: `Pronta! 🌲 Neve por todo lado.\n\nMEDIA:${root}/media/tool-image-generation/arvore-solitaria---21990f8d.png`,
    });
    assert.ok(msg);
    assert.equal(msg.content, "Pronta! 🌲 Neve por todo lado.");
    assert.ok(Array.isArray(msg.attachments) && msg.attachments.length === 1);
    assert.equal(msg.attachments[0].kind, "image");
    assert.equal(msg.attachments[0].source, "tool-image-generation/arvore-solitaria---21990f8d.png");
    assert.equal(msg.attachments[0].url, "/api/media/file/tool-image-generation/arvore-solitaria---21990f8d.png");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("builds absolute media URLs with public host + token when the BFF public URL is set", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith("tool-image-generation/arvore---21990f8d.png");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  setMediaUrlContext({ publicUrl: "https://openclaw-api.webconnect.com.br", token: "tok-123" });
  try {
    const msg = normalizeMessage({
      id: "m-media-abs-1",
      role: "assistant",
      content: `MEDIA:${root}/media/tool-image-generation/arvore---21990f8d.png`,
    });
    assert.ok(msg);
    assert.equal(msg.attachments?.[0]?.url, "https://openclaw-api.webconnect.com.br/api/media/file/tool-image-generation/arvore---21990f8d.png?token=tok-123");
  } finally {
    setMediaUrlContext({});
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("keeps MEDIA references outside the media store (or non-image) as plain text", () => {  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith("generated/ok---1.png");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-media-gen-2",
      role: "assistant",
      content: [
        { type: "text", text: `valores\nMEDIA:/etc/passwd\nMEDIA:${root}/media/generated/nota.mp3\nMEDIA:${root}/media/generated/ok---1.png` },
      ],
    });
    assert.ok(msg);
    assert.ok(Array.isArray(msg.attachments) && msg.attachments.length === 1);
    assert.equal(msg.attachments[0].source, "generated/ok---1.png");
    assert.ok(msg.content.includes("MEDIA:/etc/passwd"));
    assert.ok(msg.content.includes(`${root}/media/generated/nota.mp3`));
    assert.ok(!msg.content.includes("ok---1.png"));
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("MEDIA path that does not exist on disk: line is stripped but no broken attachment is created", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith();
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-media-gen-3",
      role: "assistant",
      content: `Claro! Aqui está a imagem.\n\nMEDIA:${root}/media/tool-image-generation/fluxcpu_00005---5f8c5a3d.png`,
    });
    assert.ok(msg);
    assert.equal(msg.attachments, undefined);
    assert.equal(msg.content, "Claro! Aqui está a imagem.");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

// Regressão: o scan case-insensitive casava "Wikimedia: there are…" e criava
// o anexo fantasma /api/media/inbound/there (404 → chip de imagem quebrada).
test("does not treat word-internal 'media:' (e.g. Wikimedia: there) as a media reference", () => {
  const msg = normalizeMessage({
    id: "m-media-false-positive",
    role: "assistant",
    content: "Wikimedia: there are public domain portrait photos; known stable URL: https://upload.wikimedia.org/...",
  });
  assert.ok(msg);
  assert.equal(msg.attachments, undefined);
  assert.ok(msg.content.startsWith("Wikimedia: there are"));
});

// Regressão (jarbas 2026-12-07): tool de captura devolve só base64, mas o modelo
// reemite `MEDIA: webcam-<stamp>.jpg` — sem o arquivo em media/inbound o proxy dá
// 404 e aparece o chip "imagem indisponível". Token solto agora exige existência.
test("bare MEDIA image token with file present in media/inbound becomes an attachment", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith("inbound/webcam-2026-12-07-10-31-33.jpg");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-media-bare-ok",
      role: "assistant",
      content: "Foto enviada.\n\nMEDIA: webcam-2026-12-07-10-31-33.jpg",
    });
    assert.ok(msg);
    assert.equal(msg.content, "Foto enviada.");
    assert.equal(msg.attachments?.length, 1);
    assert.equal(msg.attachments?.[0]?.url, "/api/media/inbound/webcam-2026-12-07-10-31-33.jpg");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("bare MEDIA image token with missing file: line stripped, no phantom attachment", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith();
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-media-bare-missing",
      role: "assistant",
      content: "Foto enviada.\n\nMEDIA: webcam-2026-12-07-10-31-33.jpg",
    });
    assert.ok(msg);
    assert.equal(msg.content, "Foto enviada.");
    assert.equal(msg.attachments, undefined);
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("explicit media://inbound reference stays authoritative even without the file on disk", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith();
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-media-explicit-inbound",
      role: "user",
      content: [{ type: "image", source: "media://inbound/foto-recebida.png" }],
    });
    assert.ok(msg);
    assert.equal(msg.attachments?.length, 1);
    assert.equal(msg.attachments?.[0]?.source, "foto-recebida.png");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("rejects bare words without image extension as inbound ids but keeps bare image filenames", () => {
  const word = normalizeMessage({ id: "m-media-bare-word", role: "assistant", content: "MEDIA: there" });
  assert.ok(word);
  assert.equal(word.attachments, undefined);
  // Bare image filename só vira anexo se o arquivo existe em media/inbound (2026-12-07).
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = mediaRootWith("inbound/foto---abc.png");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const file = normalizeMessage({ id: "m-media-bare-file", role: "user", content: "MEDIA: foto---abc.png" });
    assert.ok(file);
    assert.equal(file.attachments?.[0]?.url, "/api/media/inbound/foto---abc.png");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});


test("concatena blocos de texto fragmentados da mesma mensagem sem inserir quebras (streaming split)", () => {
  // Regressão do bug do veredito pós-deploy (2026-12-15): o Gateway grava a
  // resposta final em blocos contíguos intercalados por thinking; o join com
  // "\n" rasgava keywords de contrato ("VER" + "EDITO: CONSISTENTE").
  const history = normalizeHistory({ messages: [
    { id: "m-1", role: "assistant", timestamp: 1, content: [
      { type: "thinking", thinking: "raciocínio parcial" },
      { type: "text", text: "VER" },
      { type: "thinking", thinking: "raciocínio final" },
      { type: "text", text: "EDITO: CONSISTENTE\n\nCorpo da resposta." },
    ] },
  ] }, "agent:main:test");
  assert.equal(history.messages[0]?.content, "VEREDITO: CONSISTENTE\n\nCorpo da resposta.");
});

test("preserva fragmentos vazios/whitespace sem colapsar palavras e mantém toolresults separados", () => {
  const history = normalizeHistory({ messages: [
    { id: "m-1", role: "assistant", timestamp: 1, content: [
      { type: "text", text: "Primeira linha\n" },
      { type: "text", text: "   " },
      { type: "text", text: "segunda linha" },
    ] },
    { id: "m-2", role: "toolResult", timestamp: 2, toolName: "exec", isError: false, content: [
      { type: "toolresult", output: "saída-a" },
      { type: "toolresult", output: "saída-b" },
    ] },
  ] }, "agent:main:test");
  assert.equal(history.messages[0]?.content, "Primeira linha\nsegunda linha");
  assert.equal(history.messages[1]?.content, "saída-a\nsaída-b");
});

// ── Gateway 2026.7.1: turno incompleto por teto de saída (stopReason=length) ──
// Chega como chat/state=error SEM errorKind (ou "unknown"); o watchdog cutucava
// "continue" 2× à toa (task-p2-1359, 26/12). Classificar como context_length.
test("erro com stopReason=length sem errorKind vira context_length", () => {
  const out = normalizeChatEvent({
    type: "event", event: "chat",
    payload: {
      state: "error", runId: "run-length", sessionKey: "agent:programador-senior:dev-x",
      stopReason: "length", errorMessage: "⚠️ Agent couldn't generate a response. Please try again.",
    },
  });
  assert.equal(out?.state, "error");
  assert.equal((out as { errorKind?: string }).errorKind, "context_length");
});

test("errorKind declarado tem prioridade sobre o palpite do stopReason", () => {
  const out = normalizeChatEvent({
    type: "event", event: "chat",
    payload: { state: "error", runId: "run-timeout", sessionKey: "agent:x:y", stopReason: "length", errorKind: "timeout" },
  });
  assert.equal((out as { errorKind?: string }).errorKind, "timeout");
});

test("erro sem stopReason=length mantém unknown/ausente", () => {
  const out = normalizeChatEvent({
    type: "event", event: "chat",
    payload: { state: "error", runId: "run-e", sessionKey: "agent:x:y", errorMessage: "boom" },
  });
  const kind = (out as { errorKind?: string }).errorKind;
  assert.ok(kind === undefined || kind === "unknown");
});

// task-p19-1432 — MediaPath(s) do registro do usuário no chat.history viram
// attachments de imagem (anexo visível no chat, não a palavra "(anexo)").
function inboundMediaRootWith(...files: string[]): string {
  return mediaRootWith(...files.map((file) => join("inbound", file)));
}

test("user MediaPath field becomes an image attachment when the inbound file exists", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = inboundMediaRootWith("foto-01.jpg");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-mp-1",
      role: "user",
      content: "olha essa foto",
      MediaPath: `${root}/media/inbound/foto-01.jpg`,
      MediaType: "image/jpeg",
    });
    assert.ok(msg);
    assert.equal(msg.content, "olha essa foto");
    assert.equal(msg.attachments?.length, 1);
    assert.equal(msg.attachments?.[0]?.kind, "image");
    assert.equal(msg.attachments?.[0]?.url, "/api/media/inbound/foto-01.jpg");
    assert.equal(msg.attachments?.[0]?.source, "foto-01.jpg");
    assert.equal(msg.attachments?.[0]?.mimeType, "image/jpeg");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("user MediaPaths list maps every existing image (parallel MediaTypes)", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = inboundMediaRootWith("a.png", "b.webp");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-mp-2",
      role: "user",
      content: "duas imagens",
      MediaPaths: [
        `${root}/media/inbound/a.png`,
        `${root}/media/inbound/b.webp`,
      ],
      MediaTypes: ["image/png", "image/webp"],
    });
    assert.ok(msg);
    assert.deepEqual(msg.attachments?.map((a) => a.source), ["a.png", "b.webp"]);
    assert.equal(msg.attachments?.[0]?.mimeType, "image/png");
    assert.equal(msg.attachments?.[1]?.url, "/api/media/inbound/b.webp");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("user MediaPath without the file on disk does not create an attachment", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = inboundMediaRootWith();
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-mp-3",
      role: "user",
      content: "fantasma",
      MediaPath: `${root}/media/inbound/sumiu.jpg`,
      MediaType: "image/jpeg",
    });
    assert.ok(msg);
    assert.equal(msg.attachments, undefined);
    assert.equal(msg.content, "fantasma");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("user MediaPath duplicates an existing media://inbound ref in content (dedupe by source)", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = inboundMediaRootWith("dup.png");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-mp-4",
      role: "user",
      content: "MEDIA:media://inbound/dup.png",
      MediaPath: `${root}/media/inbound/dup.png`,
      MediaType: "image/png",
    });
    assert.ok(msg);
    assert.equal(msg.attachments?.length, 1);
    assert.equal(msg.attachments?.[0]?.source, "dup.png");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("non-image user MediaPaths (pdf) keep the current behavior: no attachment", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = inboundMediaRootWith("doc.pdf");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-mp-5",
      role: "user",
      content: "segue o contrato",
      MediaPaths: [`${root}/media/inbound/doc.pdf`],
      MediaTypes: ["application/pdf"],
    });
    assert.ok(msg);
    assert.equal(msg.attachments, undefined);
    assert.equal(msg.content, "segue o contrato");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

test("(anexo) placeholder disappears once the MediaPath becomes an attachment", () => {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  const root = inboundMediaRootWith("shot.png");
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try {
    const msg = normalizeMessage({
      id: "m-mp-6",
      role: "user",
      content: "(anexo)",
      MediaPath: `${root}/media/inbound/shot.png`,
      MediaType: "image/png",
    });
    assert.ok(msg);
    assert.equal(msg.content, "");
    assert.equal(msg.attachments?.length, 1);
    assert.equal(msg.attachments?.[0]?.source, "shot.png");

    const gatewayPlaceholder = normalizeMessage({
      id: "m-mp-7",
      role: "user",
      content: "[User sent media without caption]",
      MediaPaths: [`${root}/media/inbound/shot.png`],
      MediaTypes: ["image/png"],
    });
    assert.ok(gatewayPlaceholder);
    assert.equal(gatewayPlaceholder.content, "");
    assert.equal(gatewayPlaceholder.attachments?.length, 1);

    // Legenda real ao lado do anexo NÃO é removida.
    const withCaption = normalizeMessage({
      id: "m-mp-8",
      role: "user",
      content: "veja (anexo) aqui",
      MediaPath: `${root}/media/inbound/shot.png`,
      MediaType: "image/png",
    });
    assert.ok(withCaption);
    assert.equal(withCaption.content, "veja (anexo) aqui");
    assert.equal(withCaption.attachments?.length, 1);
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
});

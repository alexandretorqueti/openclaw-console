import assert from "node:assert/strict";
import test from "node:test";
import { createSttTranscriber, sttBaseUrl, sttExtensionFor } from "./stt.js";

test("sttBaseUrl remove barra final e respeita env", () => {
  const previous = process.env.OPENCLAW_STT_URL;
  try {
    process.env.OPENCLAW_STT_URL = "http://172.19.0.1:8881/";
    assert.equal(sttBaseUrl(), "http://172.19.0.1:8881");
    assert.equal(sttBaseUrl("http://explicit:1/"), "http://explicit:1");
  } finally {
    if (previous === undefined) delete process.env.OPENCLAW_STT_URL;
    else process.env.OPENCLAW_STT_URL = previous;
  }
});

test("sttExtensionFor escolhe extensão pelo mime do MediaRecorder", () => {
  assert.equal(sttExtensionFor("audio/webm;codecs=opus"), "webm");
  assert.equal(sttExtensionFor("audio/mp4"), "m4a");
  assert.equal(sttExtensionFor(undefined), "webm");
});

test("transcribe envia multipart com file+language e devolve texto limpo", async () => {
  let capturedUrl = "";
  let capturedForm: FormData | undefined;
  const transcribe = createSttTranscriber({
    url: "http://whisper.test:8881",
    fetchImpl: async (url, init) => {
      capturedUrl = String(url);
      capturedForm = init?.body as FormData;
      return new Response(JSON.stringify({ text: "  olá mundo  ", language: "pt", duration: 1.25, model: "large-v3" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const result = await transcribe(Buffer.from("fake-audio-bytes"), "audio/webm;codecs=opus");
  assert.equal(capturedUrl, "http://whisper.test:8881/v1/audio/transcriptions");
  assert.equal(result.text, "olá mundo");
  assert.equal(result.language, "pt");
  assert.equal(result.duration, 1.25);
  const file = capturedForm?.get("file");
  assert.ok(file instanceof Blob);
  assert.equal((file as File).name, "ditado.webm");
  assert.equal(capturedForm?.get("language"), "pt");
});

test("transcribe envia hotwords via initial_prompt (gatilho em recorte curto)", async () => {
  let capturedForm: FormData | undefined;
  const transcribe = createSttTranscriber({
    url: "http://whisper.test",
    fetchImpl: async (_url, init) => {
      capturedForm = init?.body as FormData;
      return new Response(JSON.stringify({ text: "ok" }), { status: 200 });
    },
  });
  await transcribe(Buffer.from("x"), "audio/webm");
  assert.ok(String(capturedForm?.get("initial_prompt") ?? "").includes("Jarbas"));
  // override por env/option e desligamento com ""
  const off = createSttTranscriber({
    url: "http://whisper.test",
    initialPrompt: "",
    fetchImpl: async (_url, init) => {
      capturedForm = init?.body as FormData;
      return new Response(JSON.stringify({ text: "ok" }), { status: 200 });
    },
  });
  await off(Buffer.from("x"), "audio/webm");
  assert.equal(capturedForm?.get("initial_prompt"), null);
});

test("transcribe propaga erro do upstream com status", async () => {
  const transcribe = createSttTranscriber({
    url: "http://whisper.test",
    fetchImpl: async () => new Response(JSON.stringify({ detail: "modelo ainda carregando" }), { status: 503 }),
  });
  await assert.rejects(
    () => transcribe(Buffer.from("x"), "audio/webm"),
    (error: unknown) => {
      const e = error as { status?: number; message?: string };
      return e.status === 503 && /carregando/.test(e.message ?? "");
    },
  );
});

test("transcribe vira 503 quando o serviço não responde (rede)", async () => {
  const transcribe = createSttTranscriber({
    url: "http://whisper.test",
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  await assert.rejects(
    () => transcribe(Buffer.from("x"), "audio/webm"),
    (error: unknown) => (error as { status?: number }).status === 503,
  );
});

test("transcribe rejeita áudio vazio sem chamar upstream", async () => {
  let called = false;
  const transcribe = createSttTranscriber({
    fetchImpl: async () => {
      called = true;
      return new Response("{}");
    },
  });
  await assert.rejects(() => transcribe(Buffer.alloc(0), "audio/webm"), (error: unknown) => (error as { status?: number }).status === 400);
  assert.equal(called, false);
});

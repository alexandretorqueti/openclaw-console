import { test } from "node:test";
import assert from "node:assert/strict";

import { createFaceClient, faceBaseUrl, isNoFaceDetail, normalizeSubject, parseIdentifyResponse } from "./face.js";

function stubFetch(status: number, json: unknown, capture?: (url: string, init: RequestInit) => void): typeof fetch {
  return (async (url: string | URL, init: RequestInit) => {
    capture?.(String(url), init ?? {});
    return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

test("faceBaseUrl usa env e remove barras finais", () => {
  const prev = process.env.OPENCLAW_FACE_URL;
  process.env.OPENCLAW_FACE_URL = "http://127.0.0.1:8890/";
  assert.equal(faceBaseUrl(), "http://127.0.0.1:8890");
  assert.equal(faceBaseUrl("http://host:9/"), "http://host:9");
  if (prev === undefined) delete process.env.OPENCLAW_FACE_URL;
  else process.env.OPENCLAW_FACE_URL = prev;
});

test("normalizeSubject limpa controles, colapsa espaços e recusa sem letra", () => {
  assert.equal(normalizeSubject("  Bruno \t da Silva "), "Bruno da Silva");
  assert.equal(normalizeSubject("Ana\u0007|Maria"), "Ana Maria");
  assert.equal(normalizeSubject("123"), null);
  assert.equal(normalizeSubject("   "), null);
  assert.equal(normalizeSubject("x".repeat(60)), null);
});

test("parseIdentifyResponse monta veredito de pessoa conhecida", () => {
  const v = parseIdentifyResponse({ matched: "Bruno", similarity: 0.71, threshold: 0.5, all_scores: [{ subject: "Bruno", similarity: 0.71 }, { subject: "Ana", similarity: 0.3 }] });
  assert.equal(v.face, true);
  assert.equal(v.matched, "Bruno");
  assert.equal(v.similarity, 0.71);
  assert.equal(v.candidates.length, 2);
});

test("parseIdentifyResponse trata desconhecido com rosto (matched null)", () => {
  const v = parseIdentifyResponse({ matched: null, similarity: 0.12, threshold: 0.5, all_scores: [{ subject: "Bruno", similarity: 0.12 }] });
  assert.equal(v.face, true);
  assert.equal(v.matched, null);
});

test("isNoFaceDetail reconhece o 422 de 'nenhum rosto'", () => {
  assert.equal(isNoFaceDetail({ detail: "nenhum rosto detectado" }), true);
  assert.equal(isNoFaceDetail({ detail: "no face detected" }), true);
  assert.equal(isNoFaceDetail({ detail: "imagem invalida" }), false);
});

test("identify: 422 nenhum rosto vira veredito face=false, sem lançar", async () => {
  const client = createFaceClient({ fetchImpl: stubFetch(422, { detail: "nenhum rosto detectado" }) });
  const v = await client.identify("QUJD");
  assert.deepEqual(v, { face: false, matched: null, similarity: null, threshold: 0.5, candidates: [] });
});

test("identify: envia base64 no form 'image' e lê matched", async () => {
  let seen: URLSearchParams | null = null;
  const client = createFaceClient({
    fetchImpl: stubFetch(200, { matched: "Bruno", similarity: 0.8, threshold: 0.5, all_scores: [] }, (_url, init) => {
      seen = init.body as URLSearchParams;
    }),
  });
  const v = await client.identify("QUJDRA==");
  assert.equal(v.matched, "Bruno");
  assert.ok(seen);
  assert.equal((seen as unknown as URLSearchParams).get("image"), "QUJDRA==");
});

test("identify: serviço fora do ar vira 503", async () => {
  const client = createFaceClient({
    fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch,
  });
  await assert.rejects(() => client.identify("QUJD"), (error: unknown) => (error as { status?: number }).status === 503);
});

test("enroll: nome inválido é recusado antes de chamar o serviço", async () => {
  let called = false;
  const client = createFaceClient({ fetchImpl: stubFetch(200, { enrolled: "x", total: 1 }, () => { called = true; }) });
  await assert.rejects(() => client.enroll("123", "QUJD"), (error: unknown) => (error as { status?: number }).status === 400);
  assert.equal(called, false);
});

test("enroll: 422 nenhum rosto propaga 422", async () => {
  const client = createFaceClient({ fetchImpl: stubFetch(422, { detail: "nenhum rosto detectado" }) });
  await assert.rejects(() => client.enroll("Bruno", "QUJD"), (error: unknown) => (error as { status?: number }).status === 422);
});

test("list e removem pelo shape do sentinel-face", async () => {
  const listClient = createFaceClient({ fetchImpl: stubFetch(200, [{ subject: "Bruno" }, { subject: "Ana" }]) });
  assert.deepEqual(await listClient.list(), ["Bruno", "Ana"]);
  let delPath = "";
  const removeClient = createFaceClient({ fetchImpl: stubFetch(200, { removed: 1 }, (url) => { delPath = url; }) });
  assert.deepEqual(await removeClient.remove("Ana Maria"), { removed: 1 });
  assert.ok(delPath.endsWith("/enroll/Ana%20Maria"));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVoiceCommand } from "./voiceCommands.js";

// Comandos de voz da leitura (Alexandre, 2026-12-09): o ditado entende pedidos
// sobre a própria fala — repetir, ler sem resumir, parte específica, nível de
// detalhe — SEM sequestrar ditado comum que começa com "leia"/"fale".

const speech = (utterance: string) => parseVoiceCommand(utterance) as { type: "speech"; mode: string; alvo?: string } | null;

test("repita/repete viram comando de leitura", () => {
  assert.equal(speech("Repita.")?.mode, "repeat");
  assert.equal(speech("repete o resumo")?.mode, "repeat");
  assert.equal(speech("me repita isso")?.mode, "repeat");
  assert.equal(speech("fala de novo")?.mode, "repeat");
  assert.equal(speech("o resumo de novo")?.mode, "repeat");
  assert.equal(speech("de novo")?.mode, "repeat");
});

test("parte final/inicial", () => {
  assert.equal(speech("fale a parte final de novo sem resumir")?.mode, "final");
  assert.equal(speech("repita a última parte")?.mode, "final");
  assert.equal(speech("leia desde o começo")?.mode, "inicio");
  assert.equal(speech("volta a fala, o comecinho")?.mode, "inicio");
});

test("nível de detalhe (exemplos literais do Alexandre)", () => {
  assert.equal(speech("faça um resumo menos conciso")?.mode, "detalhado");
  assert.equal(speech("resumo menos conciso")?.mode, "detalhado");
  assert.equal(speech("resumo mais detalhado")?.mode, "detalhado");
  assert.equal(speech("repita com mais detalhes")?.mode, "detalhado");
  assert.equal(speech("resumo mais curto")?.mode, "curto");
  assert.equal(speech("leia o resumo mais curto")?.mode, "curto");
});

test("ler sem resumir", () => {
  assert.equal(speech("repita sem resumir")?.mode, "full");
  assert.equal(speech("leia na íntegra")?.mode, "full");
  assert.equal(speech("fala o texto todo de novo")?.mode, "full");
});

test("trecho específico extrai o alvo", () => {
  const t = speech("leia a parte sobre os testes");
  assert.equal(t?.mode, "trecho");
  assert.equal(t?.alvo, "os testes");
  const q = speech("repita a parte que fala do servidor");
  assert.equal(q?.mode, "trecho");
  assert.equal(q?.alvo, "servidor");
});

test("ditado normal NÃO é sequestrado", () => {
  assert.equal(speech("leia o arquivo e me diga o que acha"), null);
  assert.equal(speech("fale com o time sobre o orçamento final"), null);
  assert.equal(speech("leia o contrato e resume os riscos"), null);
  assert.equal(parseVoiceCommand("enviar")?.type, "send");
  assert.equal(parseVoiceCommand("volta duas palavras")?.type, "undoWords");
  assert.equal(parseVoiceCommand("apaga tudo")?.type, "clearDraft");
  assert.equal(parseVoiceCommand("abrir jarbas")?.type, "openAgent");
});

test("comando longo demais não é comando (proteção do ditado)", () => {
  const longo = "repita por favor toda a parte final da resposta anterior sobre os testes de integração do sistema";
  assert.equal(longo.split(/\s+/).length > 14, true);
  assert.equal(speech(longo), null);
});

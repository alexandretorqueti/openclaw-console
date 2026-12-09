import { test } from "node:test";
import assert from "node:assert/strict";
import { parseVoiceCommand } from "./voiceCommands.js";

// Gatilho de leitura (Alexandre, 2026-12-09): "repita/repete/de novo" reconhece;
// o resto da fala vira INSTRUÇÃO LIVRE (pedido) enviada à IA resumidora com o
// texto e o resumo anterior. Sem pedido = replay puro do áudio em cache.

const speech = (utterance: string) => parseVoiceCommand(utterance) as { type: "speech"; pedido?: string } | null;

test("gatilho puro = replay sem pedir nada à IA", () => {
  assert.equal(speech("Repita.")?.type, "speech");
  assert.equal(speech("Repita.")?.pedido, undefined);
  assert.equal(speech("repete o resumo")?.pedido, undefined);
  assert.equal(speech("de novo")?.pedido, undefined);
  assert.equal(speech("o resumo de novo")?.pedido, undefined);
  assert.equal(speech("fala de novo")?.pedido, undefined);
  assert.equal(speech("repita isso")?.pedido, undefined);
});

test("resto da fala vira pedido livre para a IA", () => {
  assert.equal(speech("repita com mais detalhes")?.pedido, "com mais detalhes");
  assert.equal(speech("repita a parte final sem resumir")?.pedido, "a parte final sem resumir");
  assert.equal(speech("fale a parte final de novo sem resumir")?.pedido, "parte final sem resumir");
  assert.equal(speech("leia desde o comeco de novo")?.pedido, "desde o comeco");
  assert.equal(speech("leia a parte sobre os testes")?.pedido, "parte sobre os testes");
  assert.equal(speech("resumo menos conciso")?.pedido, "resumo menos conciso");
  assert.equal(speech("faca um resumo menos conciso")?.pedido, "faca um resumo menos conciso");
});

test("ditado normal NÃO é sequestrado", () => {
  assert.equal(speech("leia o arquivo e me diga o que acha"), null);
  assert.equal(speech("fale com o time sobre o orcamento final"), null);
  assert.equal(speech("refaz o grafico de novo"), null);
  assert.equal(speech("manda o relatorio de novo"), null);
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

test("variants homofônicas do gatilho", () => {
  assert.equal(speech("repete")?.type, "speech");
  assert.equal(speech("repeteco")?.type, "speech");
  assert.equal(speech("novamente")?.type, "speech");
  assert.equal(speech("outra vez")?.type, "speech");
  assert.equal(speech("leia na integra")?.type, "speech");
});

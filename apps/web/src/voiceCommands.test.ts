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
// "manda sem ler" (Alexandre, 2026-12-16, spec corrigida): envia sem a leitura de
// conferência do rascunho; a resposta do agente continua lida com TTS ligado.
// "manda" puro mantém ler indefinido (fluxo de sempre).
test("manda sem ler = send com ler:false; manda puro = send normal", () => {
  assert.deepEqual(parseVoiceCommand("manda sem ler"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("Manda sem ler."), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("mandar sem ler"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("envia sem ler"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("pode mandar sem ler"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("manda sem ler a resposta"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("só manda sem ler agora"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("manda sem ler"), { type: "send", ler: false });
  assert.deepEqual(parseVoiceCommand("manda"), { type: "send" });
  assert.deepEqual(parseVoiceCommand("enviar"), { type: "send" });
  // ditado comum não vira comando
  assert.notEqual(parseVoiceCommand("manda o relatório de amanhã")?.type, "send");
  assert.notEqual(parseVoiceCommand("sem ler")?.type, "send");
  assert.notEqual(parseVoiceCommand("ele disse que ia mandar sem ler o contrato inteiro amanhã cedo")?.type, "send");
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

// Confirmação de envio por voz (Alexandre, 2026-12-09, 22:53): depois do
// "enviar", a voz pergunta "Está OK?" — ok envia, leia relê, não cancela,
// qualquer outra coisa corrige o rascunho.
import { parseConfirmReply } from "./voiceCommands.js";

test("confirmação: variações de sim", () => {
  for (const u of ["Ok.", "tá ok", "ta bom", "pode", "pode mandar", "sim", "manda", "envia", "claro", "é isso", "bora", "tudo bem", "beleza", "pode enviar agora", "sim, pode", "está ok"]) {
    assert.equal(parseConfirmReply(u), "ok", u);
  }
});

test("confirmação: LEIA relê e re-pergunta", () => {
  for (const u of ["leia", "Leia.", "lê de novo", "le de novo", "de novo", "pode ler", "repita", "fala outra vez"]) {
    assert.equal(parseConfirmReply(u), "read", u);
  }
});

test("confirmação: não/cancela desiste sem enviar", () => {
  for (const u of ["não", "nao", "não envia", "não precisa", "cancela", "deixa pra lá", "esquece"]) {
    assert.equal(parseConfirmReply(u), "cancel", u);
  }
});

test("confirmação: o resto é correção do rascunho", () => {
  assert.equal(parseConfirmReply("troca cinco por seis"), "edit");
  assert.equal(parseConfirmReply("menciona o prazo também"), "edit");
  assert.equal(parseConfirmReply("sim mas fala do orçamento"), "edit"); // "sim" + contexto = correção
  assert.equal(parseConfirmReply(""), "edit");
});

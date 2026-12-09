// Testes do condensador de fala (modo "resumida") — padrão do projeto: módulo
// puro compilado + node --test (2026-12-09).
import test from "node:test";
import assert from "node:assert/strict";
import { condenseForSpeech, createCondenseState, flushCondenseState } from "./speechCondense.js";

test("mantém prosa relevante intacta", () => {
  const s = createCondenseState();
  const text = "Deploy concluído. O console está na versão nova e o túnel respondeu 200 em produção.";
  assert.equal(condenseForSpeech(text, s), text);
});

test("corta caminho de arquivo e hash de commit", () => {
  const s = createCondenseState();
  const out = condenseForSpeech("Ajustei o parser em apps/server/src/voice.ts (commit 9f3ab12c) e testei tudo.", s);
  assert.ok(!out.includes("apps/server"));
  assert.ok(!out.includes("9f3ab12c"));
  assert.ok(out.includes("Ajustei o parser"));
  assert.ok(out.includes("testei tudo"));
});

test("descarta linha de comando, diff e tabela residual", () => {
  const s = createCondenseState();
  const out = condenseForSpeech(["npm run build", "@@ -12,7 +12,9 @@", "| --- | --- |", "Tudo pronto."].join("\n"), s);
  assert.equal(out, "Tudo pronto.");
});

test("frase dominada por identificadores de código sai da leitura", () => {
  const s = createCondenseState();
  const out = condenseForSpeech("renderStreamChunk processou playbackRate com ttsSpeechOpts e speechCondense.", s);
  assert.equal(out, "");
});

test("lista longa fala até 6 itens e resume o resto (marcador no fechamento do run)", () => {
  const s = createCondenseState();
  const lines = Array.from({ length: 10 }, (_, i) => `- Item número ${i + 1} da lista de mudanças`);
  const out = condenseForSpeech(lines.join("\n") + "\nFim das mudanças.", s);
  assert.ok(out.includes("Item número 1"));
  assert.ok(out.includes("Item número 6"));
  assert.ok(!out.includes("Item número 7"));
  assert.ok(out.includes("E mais 4 itens."));
});

test("run de lista continua entre chunks do mesmo stream", () => {
  const s = createCondenseState();
  const a = condenseForSpeech(Array.from({ length: 6 }, (_, i) => `- Item ${i + 1} da change list`).join("\n"), s);
  const b = condenseForSpeech("- Item 7 da change list\n- Item 8 da change list\n\nFim da lista de mudanças.", s);
  assert.ok(a.includes("Item 6"));
  assert.ok(!b.includes("Item 7"));
  assert.ok(b.includes("E mais 2 itens."));
});

test("marcador pendente sai no flush do stream", () => {
  const s = createCondenseState();
  condenseForSpeech(Array.from({ length: 8 }, (_, i) => `- Item ${i + 1} da change list`).join("\n"), s);
  assert.equal(flushCondenseState(s), "E mais 2 itens.");
  assert.equal(flushCondenseState(s), "");
});

test("sentença repetida no mesmo stream é falada uma vez só", () => {
  const s = createCondenseState();
  const frase = "O gateway respondeu o histórico completo da sessão sem erros.";
  const a = condenseForSpeech(frase, s);
  const b = condenseForSpeech(frase, s);
  assert.equal(a, frase);
  assert.equal(b, "");
});

test("dedupe pode ser desligado (vigia/alertas one-shot)", () => {
  const s = createCondenseState();
  const frase = "Cena alterada na webcam da sala: cadeira vazia e monitor ligado.";
  assert.equal(condenseForSpeech(frase, s, { dedupe: false }), frase);
  assert.equal(condenseForSpeech(frase, s, { dedupe: false }), frase);
});

test("cortesia de rodapé não é lida", () => {
  const s = createCondenseState();
  const out = condenseForSpeech("As configurações foram salvas. Espero ter ajudado! Se precisar de mais alguma coisa, é só chamar.", s);
  assert.ok(out.includes("configurações foram salvas"));
  assert.ok(!/espero ter ajudado/i.test(out));
  assert.ok(!/é só chamar/i.test(out));
});

test("parênteses de prosa ficam; parênteses técnicos saem", () => {
  const s = createCondenseState();
  const out = condenseForSpeech("A rota (nova) respondeu bem depois do deploy (a4de9c1).", s);
  assert.ok(out.includes("(nova)"));
  assert.ok(!out.includes("a4de9c1"));
});

test("texto vazio/lixo devolve vazio", () => {
  const s = createCondenseState();
  assert.equal(condenseForSpeech("   \n\n  ", s), "");
});

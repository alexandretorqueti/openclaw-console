import test from "node:test";
import assert from "node:assert/strict";
import { buildPolishMessages, guardPolish, parsePolishOutput, tokenSimilarity } from "./polish.js";

test("parsePolishOutput aceita JSON puro, cercado por cercas ou preâmbulo", () => {
  assert.deepEqual(parsePolishOutput('{"texto":"enviar","comando":"enviar"}'), { texto: "enviar", comando: "enviar" });
  assert.deepEqual(parsePolishOutput('```json\n{"texto":"Boa tarde.","comando":null}\n```'), { texto: "Boa tarde.", comando: null });
  assert.deepEqual(parsePolishOutput('Claro! {"texto":"Ok.","comando":null} — é isso.'), { texto: "Ok.", comando: null });
});

test("parsePolishOutput rejeita fora do contrato", () => {
  assert.equal(parsePolishOutput("não tem json aqui"), null);
  assert.equal(parsePolishOutput('{"comando":"enviar"}'), null); // sem texto
  assert.equal(parsePolishOutput('{"texto":"  ","comando":null}'), null); // texto vazio
  assert.deepEqual(parsePolishOutput('{"texto":"x","comando":"formatar"}'), { texto: "x", comando: null }); // comando desconhecido vira null
});

test("comando 'enviar' exige conteúdo na caixa (sem rascunho não manda nada)", () => {
  const parsed = { texto: "enviar", comando: "enviar" };
  assert.deepEqual(guardPolish({ segment: "te viajo", draft: "", parsed }), { ok: false, reason: "command-without-draft" });
  assert.deepEqual(guardPolish({ segment: "te viajo", draft: "relatório pronto", parsed }), { ok: true, text: "enviar", changed: true });
});

test("comandos de correção não dependem de rascunho", () => {
  assert.deepEqual(guardPolish({ segment: "apaga tuudo", draft: "", parsed: { texto: "apaga tuudo", comando: "apaga" } }), { ok: true, text: "apaga tudo", changed: true });
  assert.deepEqual(guardPolish({ segment: "volta ua palavra", draft: "", parsed: { texto: "volta ua palavra", comando: "desfazer" } }), { ok: true, text: "volta uma palavra", changed: true });
});

test("guarda anti-reescrever: similaridade baixa ou tamanho absurdo descartam", () => {
  const halluc = { texto: "Ligar para o banco e agendar consulta amanhã cedo", comando: null };
  assert.deepEqual(guardPolish({ segment: "comprar leite ovos pão", draft: "", parsed: halluc }), { ok: false, reason: "rewrite" });
  const gigante = { texto: "a ".repeat(400) + "comprar leite ovos pão", comando: null };
  assert.deepEqual(guardPolish({ segment: "comprar leite ovos pão", draft: "", parsed: gigante }), { ok: false, reason: "rewrite" });
});

test("correção leve de pontuação/homófono passa pela guarda", () => {
  const parsed = { texto: "Código para enviar a tarefa.", comando: null };
  assert.deepEqual(guardPolish({ segment: "codigo para enviar tarefa", draft: "", parsed }), { ok: true, text: "Código para enviar a tarefa.", changed: true });
});

test("noop: modelo devolve igual → sem mudança", () => {
  assert.deepEqual(guardPolish({ segment: "Boa tarde Java", draft: "", parsed: { texto: "Boa tarde Java", comando: null } }), { ok: false, reason: "noop" });
});

test("tokenSimilaridade é tolerante a acentos/pontuação", () => {
  assert.ok(tokenSimilarity("Vou viajar amanhã!", "vou viajar amanha") > 0.6);
  assert.ok(tokenSimilarity("bom dia", "boa noite") < 0.6);
});

test("prompt carrega caixa e fala, cortando a caixa em 1500 chars", () => {
  const messages = buildPolishMessages("te viajo", "x".repeat(3000));
  assert.equal(messages.length, 2);
  assert.match(messages[1].content, /CAIXA/);
  assert.match(messages[1].content, /FALA/);
  assert.ok(messages[1].content.includes("x".repeat(1500)));
  assert.ok(!messages[1].content.includes("x".repeat(1501)));
});

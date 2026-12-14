// Teste do gate de presença (2026-12-14): resposta por voz + sorteio de frases.
// Rodar com: npx tsx presenceGate.test.ts  (ou node com tsx)
import { isPresenceUtterance, normalizePresenceUtterance, pickCallPhrase } from "./presencePhrases";

const yes = [
  "estou aqui", "Estou aqui.", "to aqui", "tô aqui", "oi", "Oi!", "olá", "opa",
  "aqui", "AQUI", "e aí", "e ai", "e aí", "cá", "chegou", "sou eu",
  "estamos aqui", "já estou", "ja estou", "chegou mais", "estou sim",
];
const no = [
  "enviar a mensagem", "qual é a resposta", "não", "talvez", "depois",
  "fala comigo jarbas", "abre o jarbas", "novo chat", "repita", "mais curto",
  "o que eu posso dizer", "oi tudo bem", "tô indo", "estou ocupado", "sim",
];

let fail = 0;
for (const t of yes) {
  if (!isPresenceUtterance(t)) { console.error("FALSO NEGATIVO:", JSON.stringify(t)); fail++; }
}
for (const t of no) {
  if (isPresenceUtterance(t)) { console.error("FALSO POSITIVO:", JSON.stringify(t)); fail++; }
}
// sorteio não repete a última
const phrases = new Set<string>();
for (let i = 0; i < 50; i++) phrases.add(pickCallPhrase("Alexandre, você está aí?"));
if (phrases.size < 2) { console.error("SORTEIO travou"); fail++; }

console.log(fail === 0 ? "OK: presença " + yes.length + " + " + no.length + " casos" : `FALHOU: ${fail}`);
process.exit(fail === 0 ? 0 : 1);

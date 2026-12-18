// Teste do config de presença (2026-12-14): regex cadastráveis + sorteio de frases.
// Rodar com: npx tsx presenceGate.test.ts  (ou node com tsx)
import {
  getPresenceConfig,
  DEFAULT_CALL_PHRASES,
  DEFAULT_PRESENCE_PATTERNS,
  isPresenceUtterance,
  isValidPresencePattern,
  matchWakeCustom,
  matchesPresenceUtterance,
  normalizePresenceUtterance,
  pickCallPhrase,
  savePresenceConfig,
  isFaceCheckEnabled,
} from "./presenceConfig";

const yes = [
  "estou aqui", "Estou aqui.", "to aqui", "tô aqui", "oi", "Oi!", "olá", "opa",
  "aqui", "AQUI", "e aí", "e ai", "cá", "chegou", "sou eu",
  "estamos aqui", "já estou", "ja estou", "chegou mais", "estou sim",
  // lacunas descobertas na revisão de 14/12 (o gate antigo não cobria):
  "cheguei", "estou de volta", "voltei", "já cheguei", "tou aqui", "tá aqui",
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
// regex cadastrada pelo usuário: casa a fala inteira, ancorada, normalizada
if (!matchesPresenceUtterance("Cheguei AGORA!", ["cheg(uei|ou)( agora)?"])) { console.error("custom regex não casou"); fail++; }
if (matchesPresenceUtterance("cheguei agora o relatório completo do projeto", ["cheg(uei|ou)( agora)?"])) { console.error("custom casou fora do anchor"); fail++; }
// padrão inválido: não lança exceção e não casa nada
if (matchesPresenceUtterance("oi", ["("])) { console.error("regex inválida casou/quebrou"); fail++; }
if (isValidPresencePattern("(") || isValidPresencePattern("") || isValidPresencePattern("a".repeat(250))) { console.error("validador aceitou lixo"); fail++; }
if (!isValidPresencePattern("e ai|tô aqui")) { console.error("validador rejeitou bom"); fail++; }
// normalização não muda a intenção
if (normalizePresenceUtterance("  TÔ Aqui...  ") !== "to aqui") { console.error("normalização errada"); fail++; }
// sorteio não repete a última
const phrases = new Set<string>();
for (let i = 0; i < 50; i++) phrases.add(pickCallPhrase("Alexandre, você está aí?", DEFAULT_CALL_PHRASES));
if (phrases.size < 2) { console.error("SORTEIO travou"); fail++; }
if (phrases.has("Alexandre, você está aí?")) { console.error("SORTEIO repetiu a última"); fail++; }
// lista de chamadas vazia → cai na padrão, nunca fala ""
if (!pickCallPhrase("", [])) { console.error("pickCallPhrase vazio devolveu string vazia"); fail++; }
// toggle da checagem facial antes da leitura automática (2026-10-18):
// default ligado; desligar/religar via save vale ao vivo para o gate.
const savedBefore = getPresenceConfig(); // no node sem localStorage = defaults
if (!isFaceCheckEnabled()) { console.error("face check deveria vir LIGADO por default"); fail++; }
savePresenceConfig({ ...savedBefore, faceCheckEnabled: false });
if (isFaceCheckEnabled() || getPresenceConfig().faceCheckEnabled !== false) { console.error("toggle OFF não pegou"); fail++; }
savePresenceConfig({ ...getPresenceConfig(), faceCheckEnabled: true });
if (!isFaceCheckEnabled()) { console.error("toggle ON não pegou"); fail++; }
savePresenceConfig(savedBefore); // restaura p/ demais asserts
// wake cadastrável: prefixo casa, resto vira ditado
if (matchWakeCustom("abre o jarbas", ["abre o jarbas|acorda jarbas"]) !== "") { console.error("wake custom (só gatilho) falhou"); fail++; }
if (matchWakeCustom("Abre o Jarbas, escreve isso", ["abre o jarbas|acorda jarbas"]) !== "escreve isso") { console.error("wake custom (rest) falhou"); fail++; }
if (matchWakeCustom("não abre o jarbas", ["abre o jarbas"]) !== null) { console.error("wake custom casou fora do prefixo"); fail++; }
if (matchWakeCustom("abrir o jarbas", ["abre o jarbas"]) !== null) { console.error("wake custom casou dentro da palavra"); fail++; }
if (matchWakeCustom("qualquer coisa", []) !== null) { console.error("wake custom com lista vazia"); fail++; }

console.log(fail === 0 ? `OK: presença ${yes.length} + ${no.length} casos + regex cadastrável` : `FALHOU: ${fail}`);
process.exit(fail === 0 ? 0 : 1);

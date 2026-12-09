/** Normaliza texto para comparação tolerante a acentos/caixa/pontuação. */
export function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .trim();
}

// Envio por voz na frase natural do dia a dia, tolerante ao que o Whisper
// ESCREVE (homófonos): "envia", "envio" (clássico — falava "envia", vinha
// "envio" e o texto era digitado na caixa em vez de enviar), "evia/evio"
// (N engolido), "pode enviar", "manda agora", "remetido"... (tudo
// normalizado: sem acentos/pontuação). "enviando" NÃO dispara (é conteúdo de
// ditado) — e como o teste é ancorado na fala inteira, frases como "sobre o
// envio do relatório" também não viram comando.
const SEND_RE = /^(?:(?:pode|ja|agora|entao|so|me|te|se|mim)\s+)*(?:envi(?:ar|ao|am|on|a|o|e|ado|ada)?|evi(?:ar|a|ao|am|o|e)?|reme(?:ta|te(?:r|i)?|ti|tido|tida)|mand(?:ar|ao|am|a|o|e|ado|ada))(?:\s+(?:agora|ja|tudo|a\s+mensagem|o\s+texto|por\s+favor))*$/;
// Correção de ditado por voz: "apaga tudo" limpa a caixa; "volta/apaga N
// palavras" (ou "a última palavra") desfaz palavras do fim do texto atual.
const CLEAR_RE = /^(?:apaga(?:r|ue)?|limpa(?:r|ue)?|zera(?:r)?|deleta(?:r|e)?|remove|tira(?:r)?)\s+(?:tudo|todo|a\s+caixa(?:\s+de\s+texto)?|o\s+campo(?:\s+de\s+texto)?|a\s+mensagem|o\s+texto(?:\s+todo)?)$/;
const UNDO_LAST_RE = /^(?:volta(?:r)?|desfaz(?:e|er)?|defaz(?:e|er)?|apaga(?:r|ue)?|apague|remove(?:r)?|retira(?:r)?|tira(?:r)?)\s+(?:(?:a\s+)?ultima\s+palavra|palavra|(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s+palavras?)$/;
const UNDO_COUNT_RE = /^(?:volta(?:r)?|desfaz(?:e|er)?|defaz(?:e|er)?)\s+(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)(?:\s+palavras?)?$/;
const WORD_NUMBERS: Record<string, number> = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9, "10": 10 };
const wordCount = (raw: string | undefined): number => {
  if (!raw) return 1;
  return (WORD_NUMBERS[raw.toLowerCase()] ?? Number.parseInt(raw, 10)) || 1;
};


export type SpeechMode = "repeat" | "full" | "inicio" | "final" | "detalhado" | "curto" | "trecho";

export type VoiceCommand =
  | { type: "send" }
  | { type: "clearDraft" }
  | { type: "undoWords"; count: number }
  | { type: "nextChat" }
  | { type: "previousChat" }
  | { type: "openAgent"; name: string }
  // Controle da VOZ por ditado (Alexandre, 2026-12-09): "repita", "fale a parte
  // final de novo sem resumir", "resumo menos conciso", "leia a parte dos testes".
  | { type: "speech"; mode: SpeechMode; alvo?: string }
  | null;

/**
 * Interpreta a última fala (transcript final do reconhecimento) como comando
 * de voz, se for um. Retorna null para fala normal (vira mensagem).
 */
export function parseVoiceCommand(utterance: string): VoiceCommand {
  const t = normalizeText(utterance);
  if (!t) return null;
  if (SEND_RE.test(t)) return { type: "send" };
  if (CLEAR_RE.test(t)) return { type: "clearDraft" };
  const undoLast = t.match(UNDO_LAST_RE);
  if (undoLast) return { type: "undoWords", count: wordCount(undoLast[1]) };
  const undoCount = t.match(UNDO_COUNT_RE);
  if (undoCount) return { type: "undoWords", count: wordCount(undoCount[1]) };
  if (/^(?:volta|desfaz(?:e)?|defaz(?:e)?)$/.test(t)) return { type: "undoWords", count: 1 };
  if (/^(proximo|proxima|avancar|seguinte)\s+(chat|conversa)$/.test(t)) return { type: "nextChat" };
  if (/^(chat|conversa)\s+(anterior|voltar)$/.test(t)) return { type: "previousChat" };
  const open = t.match(/^(abrir|abra|ir para|vai para|conversar com|trocar para|mudar para)\s+(.+)$/);
  if (open) return { type: "openAgent", name: open[2].trim() };
  const speech = parseSpeechCommand(t);
  if (speech) return speech;
  return null;
}

// ---- Comandos de voz para a LEITURA (2026-12-09) ----
// ancorados na fala INTEIRA e curtos (≤ SPEECH_MAX_WORDS) para não sequestrar
// ditado que começa com "leia"/"fale" (ex.: "leia o contrato e me diga").
const SPEECH_MAX_WORDS = 14;

function parseSpeechCommand(t: string): VoiceCommand {
  if (!t || t.split(/\s+/).length > SPEECH_MAX_WORDS) return null;
  // "resumo menos conciso", "faça um resumo mais detalhado", "resumo de novo" —
  // frases sem verbo de fala que só fazem sentido para a leitura (2026-12-09).
  if (/^(?:(?:faca|fazer|faz|refaca|refazer)\s+(?:um|uma|o|a)?\s*)?resum\w*\s+(?:mais|menos)\b/.test(t)) {
    if (/(?:mais\s+(?:detalh\w*|complet[oa]|longo|amplo|extenso)|menos\s+concis\w*)/.test(t)) return { type: "speech", mode: "detalhado" };
    if (/(?:mais\s+(?:curto|concis\w*|resumid\w*|enxuto|rapid\w*)|menos\s+detalh\w*)/.test(t)) return { type: "speech", mode: "curto" };
    return { type: "speech", mode: "repeat" };
  }
  const m = t.match(/^(?:(?:voce|vc)\s+(?:pode|podia|consegue)\s+)?(?:me\s+)?(?:pode\s+)?(?:agora\s+|entao\s+|so\s+|ja\s+|por\s+favor\s+)*(repita|repete|repetir|repeteco|repeca|fale|fala|leia|le|toque|diga|dice|volta)\b(?:\s+(.*))?$/);
  if (!m) {
    // sem verbo: "de novo", "o resumo de novo", "isso de novo", "novamente"
    if (/^(?:(?:o|a|esse|essa|este|esta|meu|seu|tudo|isso|aquilo)\s+)?(?:resumo|resumao|audio|leitura|fala)?\s*(?:de\s+novo|novamente|outra\s+vez|mais\s+uma\s+vez)$/.test(t)) {
      return { type: "speech", mode: "repeat" };
    }
    return null;
  }
  const verb = m[1];
  const rest = (m[2] ?? "").trim();
  const alvoM = rest.match(/(?:parte|trecho|pedaco|fragmento)\s+(?:d[ae]|do|da|dos|das|sobre|que\s+(?:fala|dice|diz|menciona|trata))\s+(.+)$/);
  const isRep = /^(?:repita|repete|repetir|repeteco|repeca)$/.test(verb);
  const novo = /(?:de\s+novo|novamente|outra\s+vez|mais\s+uma\s+vez)/.test(rest);
  const audioObj = /(?:o\s+resum|um\s+resum|esse\s+resum|este\s+resum|^resum|resum\w*\s+(?:de\s+novo|novamente)|leitura|audio|essa\s+fala|esta\s+fala|a\s+fala|disso|desso|^isso$|^aquilo$|que\s+voce\s+(?:disse|falei)|voce\s+disse)/.test(rest);
  const integral = /(?:na\s+integra|inteir[oa]|complet[oa]|por\s+extenso|sem\s+resum\w*|texto\s+todo|tudo\s+de\s+novo)/.test(rest);
  const detalhe = /(?:mais\s+(?:detalh\w*|complet[oa]|longo|amplo|extenso)|menos\s+concis\w*|detalh(?:e|ar)\s+mais|com\s+mais\s+detalhes|expanda|estend\w*)/.test(rest);
  const sintese = /(?:menos\s+detalh\w*|mais\s+(?:curto|concis\w*|resumid\w*|rapid\w*|enxuto)|resuma\s+mais|sintetiz\w*|so\s+o\s+essencial|direto\s+ao\s+ponto)/.test(rest);
  const parteNoun = /(?:parte|trecho|pedaco|fragmento|frase|paragrafo)/.test(rest);
  // "final"/"comeco" SO contam em contexto de leitura ("a parte final", "o final",
  // "desde o comeco"); "orcamento final"/"informacoes iniciais" ficam como ditado.
  const finalP = /(?:parte\s+finais?|\bfinal\s+(?:da|do|dos|das)\s+(?:resposta|fala|texto|mensagem|leitura)|ultim[ao]s?\s+(?:parte|frase|paragrafo|pedaco|trecho)|ultimo\s+pedaco|fechamento|\b(?:o|toda|a|desde\s+o|do)\s+(?:finais?|fim|finalinho|finalzinho)(?:$|\s+(?:de\s+novo|novamente))|final\s+(?:de\s+novo|novamente))/.test(rest);
  const inicioP = /(?:parte\s+(?:inicial|do\s+comeco)|\bcomeco\s+(?:da|do|dos|das)\s+(?:resposta|fala|texto|mensagem)|primeir[ao]s?\s+(?:parte|frase|paragrafo|trecho)|abertura|o\s+topo|\b(?:o|toda|a|desde\s+o|do)\s+(?:comec\w*|inicio)(?:$|\s+(?:de\s+novo|novamente))|inicio\s+(?:da|do)\s+(?:resposta|fala|leitura))/.test(rest);
  const speakCtx = novo || audioObj || integral || detalhe || sintese || parteNoun || finalP || inicioP;
  // Sem contexto de leitura ("leia o arquivo do projeto") → nao e comando.
  if (!(isRep || speakCtx)) return null;
  if (alvoM) return { type: "speech", mode: "trecho", alvo: alvoM[1].replace(/^(?:d[ae]|do|da|dos|das|sobre)\s+/, "").trim() };
  // Ordem importa: parte > detalhe > integral > repeat.
  if (finalP) return { type: "speech", mode: "final" };
  if (inicioP) return { type: "speech", mode: "inicio" };
  if (detalhe) return { type: "speech", mode: "detalhado" };
  if (sintese) return { type: "speech", mode: "curto" };
  if (integral) return { type: "speech", mode: "full" };
  return { type: "speech", mode: "repeat" };
}

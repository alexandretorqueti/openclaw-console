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


export type VoiceCommand =
  | { type: "send" }
  | { type: "clearDraft" }
  | { type: "undoWords"; count: number }
  | { type: "nextChat" }
  | { type: "previousChat" }
  | { type: "openAgent"; name: string }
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
  return null;
}

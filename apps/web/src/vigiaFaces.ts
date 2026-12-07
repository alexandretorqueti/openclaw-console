// Reconhecimento facial do vigia (2026-12-07, pedido do Alexandre).
// O matching é DETERMINÍSTICO (sentinel-face via /api/face/*), nunca a opinião
// do LLM: o front identifica o rosto no frame e injete um bloco "RECONHECIMENTO
// FACIAL" no prompt do ciclo. Pessoa nova → o console entra em ENTREVISTA:
// pergunta quem é, abre o microfone sem gatilho, e o agente conduz a conversa.
// O cadastro no banco é sinalizado pelo agente com marcadores no fim da
// mensagem — o front faz o enroll e RIMA os marcadores fora da fala:
//   [[CADASTRAR: Nome]]     pessoa nova, nome conhecido → cadastra o frame
//   [[RECADASTRAR: Nome]]   disse ser de alguém já cadastrado (rosto mudou) → atualiza
//   [[FIM_CONVERSA]]        despedida → fecha o microfone e retoma os prints

export interface FaceMarkers {
  /** Texto limpo para TTS/bolha (marcadores removidos). */
  text: string;
  /** Nomes a cadastrar (ordem de aparição). */
  cadastros: string[];
  /** Nomes a recadastrar (embedding novo). */
  recadastros: string[];
  /** Agente sinalizou que a conversa terminou. */
  fim: boolean;
}

const MARK_RE = /[[\]{}|]\s*/g;

export function parseFaceMarkers(raw: string): FaceMarkers {
  const cadastros: string[] = [];
  const recadastros: string[] = [];
  let fim = false;
  const cleanName = (name: string) => name.replace(MARK_RE, "").replace(/\s+/g, " ").trim().slice(0, 48);
  let text = raw;
  // tolera colchetes tortos e a variante [[CADASTRAR: nome | atualizar]] (o
  // briefing-padrão ensina exatamente essa forma para "você tá diferente")
  text = text.replace(/\[?\[?\s*(?<!\p{L})CADASTRAR\s*[:\-]\s*([^|\]\n]+?)\s*(?:\|\s*(atualizar|recadastrar|update)\s*)?\]?\s*\]/giu, (_m, name: string, update?: string) => {
    const clean = cleanName(name);
    if (clean && /\p{L}/u.test(clean)) (update ? recadastros : cadastros).push(clean);
    return "";
  });
  text = text.replace(/\[?\[?\s*RECADASTRAR\s*[:\-]\s*([^\]\n]+?)\]?\s*\]/gi, (_m, name: string) => {
    const clean = cleanName(name);
    if (clean && /\p{L}/u.test(clean)) recadastros.push(clean);
    return "";
  });
  text = text.replace(/\[+\s*FIM(?:[\s_]*CONVERSA)?\s*\]+/gi, () => { fim = true; return ""; });
  text = text.replace(/\[\s*\]/g, "");
  return { text: text.replace(/\s+/g, " ").trim(), cadastros, recadastros, fim };
}

/** Remove INTEIRAMENTE os marcadores de console ([[CADASTRAR...]], [[RECADASTRAR...]],
 *  [[FIM...]]) preservando quebras de linha — para exibição e fala. Só casa o token
 *  completo (um fragmento parcial no streaming permanece até fechar). */
export function stripConsoleMarkers(text: string): string {
  return text
    .replace(/\[?\[?\s*(?<!\p{L})CADASTRAR\s*[:\-][^\]\n]*\]?\s*\]/giu, "")
    .replace(/\[?\[?\s*RECADASTRAR\s*[:\-][^\]\n]*\]?\s*\]/giu, "")
    .replace(/\[+\s*FIM(?:[\s_]*CONVERSA)?\s*\]+/gi, "")
    .replace(/\[\s*\]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+$/gm, "");
}

/** Frame com pessoa CONHECIDA fora do cooldown de cumprimento. */
export const faceKnownPrompt = (name: string, similarity: number | null) =>
  `RECONHECIMENTO FACIAL (determinístico, banco do console): a pessoa no quadro é **${name}**` +
  `${similarity !== null ? ` (similaridade ${(similarity * 100).toFixed(0)}%)` : ""}. ` +
  `NÃO descreva a aparência dela — cumprimente ${name} pelo nome de forma curta e natural (varie o cumprimento, não repita a mesma frase).`;

/** Pessoa conhecida já cumprimentada há pouco: não spammar de novo. */
export const faceKnownCooldownPrompt = (name: string) =>
  `RECONHECIMENTO FACIAL: a pessoa no quadro é **${name}**, já cumprimentada há poucos minutos. Não repita o cumprimento; fale só se houver algo útil (senão NO_REPLY).`;

/** Primeira detecção de rosto desconhecido — ciclo-âncora da entrevista. */
export const faceUnknownPrompt = (hadInterview: boolean) => hadInterview
  ? "RECONHECIMENTO FACIAL: pessoa NÃO CADASTRADA no quadro (uma entrevista já foi feita há pouco — não a repita). Trate a pessoa normalmente."
  : "RECONHECIMENTO FACIAL (determinístico): há uma PESSOA no quadro e ela NÃO está no banco de faces. Pergunte o nome dela em uma frase curta e simpática — o console vai abrir o microfone para ouvir a resposta.";

/** Regras que acompanham cada turno da conversa da entrevista. */
export function faceInterviewInstructions(subjects: string[]): string {
  const names = subjects.length ? subjects.join(", ") : "(banco ainda vazio)";
  return [
    "ENTREVISTA — há uma pessoa desconhecida na sua frente e o microfone dela está ABERTO. Você está FALANDO com ela; o que você escrever será dito em voz alta.",
    `Pessoas já cadastradas no banco: ${names}.`,
    "Regras da conversa:",
    "- Respostas CURTAS (máx. 2 linhas), tom natural de quem recebe visita.",
    "- Quando a pessoa informar o nome dela, aceite com simpatia e TERMINA a sua mensagem exatamente com: [[CADASTRAR: <nome>]] (só o que ela falou; nunca invente).",
    "- Se a pessoa disser que É de alguém da lista acima, mas o rosto não bateu, diga algo como: \"Nossa, você tá diferente! É o mesmo(a) <nome> que eu tinha cadastrado antes?\". Se ela confirmar na resposta seguinte, TERMINA com: [[RECADASTRAR: <nome>]].",
    "- Quando a conversa chegar ao fim (despedida, ou já respondeu o que ela precisava), TERMINA a mensagem com: [[FIM_CONVERSA]].",
    "- Os marcadores vão no fim, depois do texto falado; NUNCA leia os marcadores em voz alta nem invente outros.",
  ].join("\n");
}

/** Mensagem do usuário que transporta a fala ouvida no microfone. */
export const interviewSpeechMessage = (text: string) =>
  `[A PESSOA NO QUADRO RESPONDEU PELO MICROFONE] "${text.replace(/\s+/g, " ").trim().slice(0, 400)}"`;

/** eco: resposta do mic que é na verdade a sua própria fala saindo no alto-falante */
export function looksLikeEcho(candidate: string, lastSpoken: string): boolean {
  const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
  const a = norm(candidate);
  const b = norm(lastSpoken);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length >= 8 && (b.includes(a) || a.includes(b))) return true;
  const ta = new Set(a.split(" ").filter((w) => w.length > 2));
  const tb = new Set(b.split(" ").filter((w) => w.length > 2));
  if (ta.size === 0 || tb.size === 0) return false;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared += 1;
  return shared / Math.min(ta.size, tb.size) >= 0.8;
}

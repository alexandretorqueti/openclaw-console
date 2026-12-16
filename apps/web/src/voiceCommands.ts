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
// "manda/envia SEM LER" (Alexandre, 2026-12-16, spec corrigida): mesmo envio, mas
// pula a leitura de CONFERÊNCIA do rascunho (o eco falado + "Está OK?") — processa
// direto. A RESPOSTA do agente continua sendo lida normalmente com o TTS ligado.
// Testado ANTES do SEND_RE. Tolerâncias de Whisper: "sem/cem/sen/zen" + "le/ler" e
// eco final opcional ("a resposta", "agora", "aí"...). "manda" puro não muda.
const SEND_NO_READ_RE = /^(?:(?:pode|ja|agora|entao|so|me|te|se|mim)\s+)*(?:envi(?:ar|ao|am|on|a|o|e|ado|ada)?|evi(?:ar|a|ao|am|o|e)?|reme(?:ta|te(?:r|i)?|ti|tido|tida)|mand(?:ar|ao|am|a|o|e|ado|ada))\s+(?:sem|cem|sen|zen)\s+(?:se\s+)?le(?:r)?(?:\s+(?:a\s+)?(?:resposta|respostas|tudo|texto|o\s+texto|agora|depois|isso|disso|ai|la))?$/;
// Correção de ditado por voz: "apaga tudo" limpa a caixa; "volta/apaga N
// palavras" (ou "a última palavra") desfaz palavras do fim do texto atual.
const CLEAR_RE = /^(?:apaga(?:r|ue)?|limpa(?:r|ue)?|zera(?:r)?|deleta(?:r|e)?|remove|tira(?:r)?)\s+(?:tudo|todo|a\s+caixa(?:\s+de\s+texto)?|o\s+campo(?:\s+de\s+texto)?|a\s+mensagem|o\s+texto(?:\s+todo)?)$/;
const UNDO_LAST_RE = /^(?:volta(?:r)?|desfaz(?:e|er)?|defaz(?:e|er)?|apaga(?:r|ue)?|apague|remove(?:r)?|retira(?:r)?|tira(?:r)?)\s+(?:(?:a\s+)?ultima\s+palavra|palavra|(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s+palavras?)$/;
const UNDO_COUNT_RE = /^(?:volta(?:r)?|desfaz(?:e|er)?|defaz(?:e|er)?)\s+(\d+|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)(?:\s+palavras?)?$/;
// "novo chat"/"criar uma conversa nova"/"abrir sessão"/"começa um chat do
// zero" — verbo de criação + substantivo de conversa, frase inteira ancorada
// e curta (ditado longo tipo "novo chat do cliente X sobre precos" não conta).
const NEW_CHAT_RE = /^(?:(?:nov[oa]|criar|cria|crie|gerar|gera|gere|abrir|abra|abre|iniciar|inicia|inicie|comecar|comeca|comece)\s+)+(?:um\s+|uma\s+)?(?:chat|conversa|sessao|thread)(?:\s+(?:nov[oa]|limp[oa]|do\s+zero|outro|outra))?$/;
const WORD_NUMBERS: Record<string, number> = { um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9, dez: 10, "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 7, "8": 8, "9": 9, "10": 10 };
const wordCount = (raw: string | undefined): number => {
  if (!raw) return 1;
  return (WORD_NUMBERS[raw.toLowerCase()] ?? Number.parseInt(raw, 10)) || 1;
};


export type VoiceCommand =
  // "manda" → fluxo completo (com voz ligada, releitura do rascunho + "Está OK?");
  // "manda sem ler" (ler:false) → manda direto, sem a conferência falada do ditado.
  | { type: "send"; ler?: boolean }
  | { type: "clearDraft" }
  | { type: "undoWords"; count: number }
  | { type: "nextChat" }
  | { type: "previousChat" }
  | { type: "openAgent"; name: string }
  // "novo chat" por voz (Alexandre, 2026-12-11): abre conversa limpa com o
  // agente ativo; a execução pede confirmação falada antes (ok/não).
  | { type: "newChat" }
  // "O que eu posso dizer?" (Alexandre, 2026-12-11): pede em voz alta as opções
  // do momento exato — o menu é montado no hook pelo estado da janela de voz.
  | { type: "voiceHelp" }
  // Controle da VOZ por ditado (Alexandre, 2026-12-09): o gatilho é
  // "repita/repete/de novo"; o resto da fala (na mesma frase ou na seguinte,
  // depois do bip) é uma INSTRUÇÃO LIVRE enviada junto com o texto e o resumo
  // anterior à IA resumidora — sem enumerar exemplos. Sem pedido = replay puro.
  | { type: "speech"; pedido?: string }
  | null;

/**
 * Interpreta a última fala (transcript final do reconhecimento) como comando
 * de voz, se for um. Retorna null para fala normal (vira mensagem).
 */
export function parseVoiceCommand(utterance: string): VoiceCommand {
  const t = normalizeText(utterance);
  if (!t) return null;
  if (SEND_NO_READ_RE.test(t)) return { type: "send", ler: false };
  if (SEND_RE.test(t)) return { type: "send" };
  if (CLEAR_RE.test(t)) return { type: "clearDraft" };
  const undoLast = t.match(UNDO_LAST_RE);
  if (undoLast) return { type: "undoWords", count: wordCount(undoLast[1]) };
  const undoCount = t.match(UNDO_COUNT_RE);
  if (undoCount) return { type: "undoWords", count: wordCount(undoCount[1]) };
  if (/^(?:volta|desfaz(?:e)?|defaz(?:e)?)$/.test(t)) return { type: "undoWords", count: 1 };
  // "O que eu posso dizer?" — frases curtas e ancoradas; ditado tipo "o que eu
  // posso dizer sobre isso no relatorio" passa do teto e continua conteúdo.
  if (
    /^(?:o\s+)?que\s+(?:que\s+)?(?:eu\s+|voce\s+|vc\s+|nos\s+|nois\s+|a\s+gente\s+|agente\s+)?(?:posso|poderia|consigo|podemos|pode|tenho|da\s+(?:pra|para))\s+(?:dizer|dir|diser|falar|fal|fallar)(?:\s+(?:agora|nesse|neste|aqui|tudo|isso|mesmo|momento))*$/.test(t) ||
    /^(?:quais|que)\s+(?:sao\s+)?(?:as\s+|os\s+|uma\s+|suas\s+|minhas\s+)?(?:opcoes|alternativas|comandos)(?:\s+(?:de\s+)?(?:voz|eu\s+tenho|que\s+eu\s+tenho|disponiveis|agora))*$/.test(t) ||
    /^(?:me\s+)?(?:da|dar|dale)\s+(?:as\s+|uma\s+)?(?:opcoes|alternativas|lista|ajuda)(?:\s+de\s+voz)?$/.test(t) ||
    /^(?:a\s+)?ajuda(?:\s+(?:por\s+)?(?:voz|de\s+voz))?$/.test(t)
  ) return { type: "voiceHelp" };
  if (/^(proximo|proxima|avancar|seguinte)\s+(chat|conversa)$/.test(t)) return { type: "nextChat" };
  if (/^(chat|conversa)\s+(anterior|voltar)$/.test(t)) return { type: "previousChat" };
  // Novo chat por voz: ancorado na frase inteira — "abre o tecnico" continua
  // sendo troca de agente; "criar um chat novo"/"nova conversa"/"inicia sessao"
  // e a forma invertida "chat novo".
  if (NEW_CHAT_RE.test(t) || /^(?:chat|conversa|sessao|thread)\s+(?:nov[oa]|limp[oa])$/.test(t)) return { type: "newChat" };
  // Troca de agente por voz (acessibilidade 2026-12-10): mais imperativos
  // naturais ("abre", "troca para", "entra no") e no máximo 4 palavras de nome —
  // fala longa começando com esses verbos continua sendo ditado normal.
  const open = t.match(/^(abrir|abra|abre|acesse|acessa|conversar com|ir para|vai para|trocar? para|mudar? para|entra(?:[rs]? (?:no|na))?)\s+(?:o\s+|a\s+|no\s+|na\s+|em\s+)?(.+)$/);
  if (open && open[2].trim().split(/\s+/).length <= 4) return { type: "openAgent", name: open[2].trim() };
  const speech = parseSpeechCommand(t);
  if (speech) return speech;
  return null;
}

// ---- Gatilho de leitura (2026-12-09) ----
// Ancorado na fala inteira e curto (≤ SPEECH_MAX_WORDS) para não sequestrar
// ditado normal. Gatilhos: "repita/repete/..." (o resto vira pedido da IA) e
// "... de novo/novamente/outra vez" (com ou sem verbo de fala).
const SPEECH_MAX_WORDS = 14;
const REP_TRIGGER_RE = /^(?:(?:voce|vc)\s+(?:pode|podia|consegue)\s+)?(?:me\s+)?(?:pode\s+)?(?:agora\s+|entao\s+|so\s+|ja\s+|por\s+favor\s+)*(?:repita|repete|repetir|repeteco|repeca|refaca|refazer)\b(?:\s+(.*))?$/;
const AGAIN_RE = /(?:de\s+novo|novamente|outra\s+vez|mais\s+uma\s+vez)/;
// "o resumo", "isso", "tudo" etc. depois do gatilho NÃO são pedido — só eco do
// objeto da fala; "repita o resumo" = replay puro, sem chamar a IA.
const BARE_OBJECT_RE = /^(?:(?:o|a|esse|essa|este|esta|meu|seu|tudo|isso|aquilo|disso|desso)\s+)*(?:resumo|resumao|audio|leitura|fala|texto|resposta|tudo|isso|aquilo)?$/;

function speechCommand(pedido: string): VoiceCommand {
  // Só o gatilho "de novo" some (é redundante p/ a IA); o resto é instrução
  // literal do usuário — inclusive "sem resumir", "mais detalhado", etc.
  const clean = pedido
    .replace(AGAIN_RE, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!clean || BARE_OBJECT_RE.test(clean)) return { type: "speech" };
  return { type: "speech", pedido: clean.slice(0, 300) };
}

function parseSpeechCommand(t: string): VoiceCommand {
  if (!t || t.split(/\s+/).length > SPEECH_MAX_WORDS) return null;
  const rep = t.match(REP_TRIGGER_RE);
  if (rep) return speechCommand(rep[1] ?? "");
  // "resumo menos conciso" / "faça um resumo mais detalhado" — sem gatilho mas
  // unmistakavelmente sobre a leitura; o pedido segue inteiro para a IA.
  if (/^(?:(?:faca|fazer|faz|quero|quer|prefiro)\s+(?:um|uma|o|a)?\s*)?resum\w*\s+(?:mais|menos)\b/.test(t)) {
    return { type: "speech", pedido: t.slice(0, 300) };
  }
  // verbo de fala + contexto de leitura → pedido é o resto da frase
  const readNoun = /(?:leitura|audio|resumo|resumao|parte|trecho|pedaco|frase|paragrafo|resposta|disso|desso)/;
  const verbM = t.match(/^(?:fale|fala|leia|le|toque|diga|dice|volta)\s+(.+)$/);
  if (verbM) {
    const body = verbM[1].replace(/^(?:a|o|as|os)\s+/, "");
    if (AGAIN_RE.test(t) || /(?:sem\s+resum\w*|na\s+integra|por\s+extenso|inteir[oa]|texto\s+todo)/.test(body) || readNoun.test(body)) return speechCommand(body);
    return null; // "leia o contrato para mim" continua ditado
  }
  if (AGAIN_RE.test(t)) {
    // sem verbo: só com noun de leitura ou fala quase toda gatilho ("manda o
    // relatorio de novo" continua ditado).
    const bare = t.replace(AGAIN_RE, " ").replace(/(?:^|\s)(?:o|a|esse|essa|meu|seu|tudo|isso|aquilo|disso|desso)(?:\s|$)/g, " ").trim();
    if (bare === "" || readNoun.test(bare)) return speechCommand(t);
  }
  return null;
}

// Resposta à pergunta "Está OK?" da confirmação de envio por voz (Alexandre,
// 2026-12-09, 22:47): "ok"/"tá bom"/"pode"/"manda" → envia; "leia"/"de novo" →
// relê e re-pergunta; "não"/"cancela" → desiste (rascunho fica na caixa);
// QUALQUER outra fala é instrução de correção (edit). Ancorado na fala inteira
// e curto — frase longa é conteúdo, não sim.
const CONFIRM_OK_RE = /^(s+im\s+|t[áa]\s+|ta\s+|tudo\s+|esta\s+|e\s+)?(o\p{Ll}+|bom|bem|boa|claro|cert(o|a)|exato|isso|e\s+isso|pode(\s+(mandar?|enviar?|ir|fazer|seguir|sim))?|podemos|mand(a|ar|e)|envi(a|ar)|mega\s?ok|bora|va[i|l]|confirm(a|o|ado)|de\s+acordo|ok\s+pode|beleza|perfeit[oa]|show|firme(za)?|segu(a|e)|vamos(\s+la)?|sim)(\s+(pode|ok|ent[ãa]o|mesmo|agora|manda(r)?|envia(r)?|obrigad\p{Ll}*|vale))*$/u;
const CONFIRM_READ_RE = /^(po(?:de|ria|ssa)?\s+|me\s+)?(l[êe](\s+(tudo\s+)?de\s+novo)?|leia(\s+de\s+novo)?|ler(\s+de\s+novo)?|repita|repete|fala(\s+de\s+novo)?|falar\s+de\s+novo|mostra(\s+de\s+novo)?|volta(\s+e\s+le)?|de\s+novo|l[êe]\s+outra\s+vez)([!?.,\s]|$)/u;
const CONFIRM_CANCEL_RE = /^(n[ãa]o(\s+(envia(r)?|manda(r)?|quero|pode|preciso|precisa|fac(o|a)|é\s+isso|seja|agora))?|cancel(a|e|ado)|para(\s+tudo)?|deixa\s+(pra\s+)?l[áa]|fica\s+n[ãa]o|esquece)([!?.,\s]|$)/u;
export type ConfirmReply = "ok" | "read" | "cancel" | "edit";
export function parseConfirmReply(utterance: string): ConfirmReply {
  const t = normalizeText(utterance).replace(/\s+/g, " ").trim();
  if (!t) return "edit";
  // Fala comprida não é "ok" nem "leia" — é correção/conteúdo (ex.: "troca 5
  // por 6 e menciona o prazo").
  if (t.split(" ").length > 5) return "edit";
  if (CONFIRM_READ_RE.test(t)) return "read";
  if (CONFIRM_CANCEL_RE.test(t)) return "cancel";
  if (CONFIRM_OK_RE.test(t)) return "ok";
  return "edit";
}


// Ruído virou "palavra" pro Whisper ("Oh.", "Hã?", "thank you" de alucinação).
// O aviso de "não pegou o gatilho" só deve tocar quando há conteúdo real —
// barulho de fundo morre aqui, sem som e sem tooltip (pedido 2026-12-10 11:39).
const NOISE_TOKENS = new Set(["uh", "um", "oh", "hm", "hmm", "hmmmm", "huh", "ah", "aha", "eh", "ai", "ay", "oi", "ola", "la", "na", "da", "se", "os", "as", "o", "a", "e", "is", "it", "the", "to", "so", "you", "your", "thanks", "thank", "arigato", "sim", "nao", "nao.", "obrigado", "obrigada", "tchau", "valeu", "ok", "haha", "hehe", "huu", "iii", "eee", "aaa"]);
export function hasRealWords(value: string): boolean {
  const tokens = value.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.some((token) => !NOISE_TOKENS.has(token) && (token.length >= 3 || /\d/.test(token)));
}

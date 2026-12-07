// Camada 2 do ditado por voz (Alexandre, 2026-12-07): pós-processamento com IA
// LOCAL para corrigir pontuação e palavras que o Whisper ouve errado por
// semelhança sonora — o caso real: ele fala "envia a tarefa" e o Whisper escreve
// "boa viagem"/"vou viajar"/"te viajo". As regras de texto (voiceCommands.ts)
// cobrem o que é fonético previsível; a IA cobre o resto usando contexto
// (a caixa de texto já ditada).
//
// Contratos de segurança:
//  - A resposta do modelo é JSON estrito {"texto","comando"}; qualquer coisa
//    fora disso é descartada (o ditado segue com o texto bruto).
//  - "comando" só é aceito quando a CAIXA tem conteúdo (sem rascunho, não há
//    o que enviar — evita "boa viagem!" virar clique em Enter).
//  - Para o TEXTO vale guarda de similaridade: o modelo não pode reescrever a
//    frase (alucinação em termo técnico > gramática). Se ele mudar demais,
//    ignoramos o polimento e mantemos o bruto.

const POLISH_COMMANDS = new Set(["enviar", "apaga", "desfazer"]);

function normalizeWord(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function tokenize(value: string): string[] {
  return value.split(/\s+/).map(normalizeWord).filter(Boolean);
}

// Interseção de tokens / maior conjunto — tolerante a reordenação leve,
// rígida o bastante para pegar "comprar leite" → "ligar para o banco".
export function tokenSimilarity(a: string, b: string): number {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length === 0 || tb.length === 0) return ta.length === tb.length ? 1 : 0;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared += 1;
  return shared / Math.max(setA.size, setB.size);
}

// Extrai o objeto JSON da resposta mesmo com cercas/costuras de texto
// (modelos pequenos adoram ```json ... ``` e preâmbulos).
export function parsePolishOutput(raw: string): { texto: string; comando: string | null } | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as Record<string, unknown>;
  const texto = typeof value.texto === "string" ? value.texto.trim() : "";
  if (!texto) return null;
  const comandoRaw = typeof value.comando === "string" ? normalizeWord(value.comando) : "";
  const comando = POLISH_COMMANDS.has(comandoRaw) ? comandoRaw : null;
  return { texto, comando };
}

export interface PolishGuardInput {
  segment: string;
  draft: string;
  parsed: { texto: string; comando: string | null };
}

export type PolishVerdict =
  | { ok: true; text: string; changed: boolean }
  | { ok: false; reason: "command-without-draft" | "rewrite" | "noop" };

// Decisão final do polimento: o que o front recebe. (comando canônico "enviar"
// vira o texto "enviar" — as regras do front (SEND_RE) fazem o resto.)
export function guardPolish({ segment, draft, parsed }: PolishGuardInput): PolishVerdict {
  const trimmed = segment.trim();
  if (parsed.comando === "enviar") {
    if (!draft.trim()) return { ok: false, reason: "command-without-draft" };
    return { ok: true, text: "enviar", changed: true };
  }
  if (parsed.comando === "apaga" || parsed.comando === "desfazer") {
    // Ordens de correção de texto não precisam de rascunho nem de contexto.
    return { ok: true, text: parsed.comando === "apaga" ? "apaga tudo" : "volta uma palavra", changed: true };
  }
  const texto = parsed.texto.trim();
  if (!texto || texto === trimmed) return { ok: false, reason: "noop" };
  const sim = tokenSimilarity(trimmed, texto);
  const lengthRatio = texto.length / Math.max(1, trimmed.length);
  // Guarda anti-reescrever: similaridade alta E comprimento parecido.
  if (sim < 0.5 || lengthRatio < 0.5 || lengthRatio > 2) return { ok: false, reason: "rewrite" };
  return { ok: true, text: texto, changed: true };
}

export function buildPolishMessages(segment: string, draft: string): Array<{ role: string; content: string }> {
  const system = [
    "Você é o pós-processador de ditado por voz (Whisper, português do Brasil) de um console de agentes.",
    "Você recebe a FALA recém-ditada (pode ter palavras erradas porque o Whisper ouviu mal) e a CAIXA (texto que já está digitada na caixa de mensagem).",
    "SUAS ÚNICAS TAREFAS:",
    "1. Corrigir pontuação e maiúsculas da FALA.",
    "2. Trocar palavras claramente mal-entendidas por outras de som parecido quando a CAIXA deixa o sentido óbvio. Isso vale só para palavras SOLTAS no meio de frases de conteúdo (ex.: 'mim viu' → 'me enviou'); em caso de dúvida, NÃO troque.",
    "3. Detectar ORDEM de correção dirigida ao próprio ditado (meta-comando), que é o ÚNICO caso de comando:",
    "   - 'enviar': a fala inteira é só uma ordem para mandar a caixa — formas limpas ('envia', 'enviar', 'pode mandar', 'remete') OU garbos fonéticos delas ('evio', 'te viajo', 'meavia', 'mia'). Só é comando se a fala NÃO menciona o que enviar nem para quem; se houver destinatário, anexo ou assunto na fala (ex.: 'envia o relatório para a Java', 'manda a tarefa pro Java'), ISSO É CONTEÚDO da mensagem, não comando — devolva como texto.",
    "   - 'apaga': a fala manda limpar/apagar o ditado; 'desfazer': a fala manda desfazer a última palavra.",
    "PROIBIDO: responder ao conteúdo da fala, acrescentar ou resumir informação, mudar nomes próprios, termos técnicos, siglas, números ou caminhos. Se a fala já está correta, devolva igual.",
    'Responda SOMENTE com JSON, sem explicações: {"texto": "...", "comando": "enviar" | "apaga" | "desfazer" | null}',
  ].join("\n");
  const user = `CAIXA (conteúdo atual da caixa de texto):\n"""\n${draft.trim().slice(-1500) || "(vazia)"}\n"""\n\nFALA (recém-ditada):\n"""${segment.trim().slice(0, 1200)}"""`;
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

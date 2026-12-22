/**
 * codeBlocks — detecção de blocos de código/terminal dentro do texto das mensagens.
 *
 * Motivação (pedido do Alexandre, 2026-12-22): quando um agente envia uma mensagem que é
 * essencialmente um comando shell (ex.: limpeza de snaps com `sudo apt clean && for p in …`),
 * o console deve destacá-la num retângulo próprio com botão de copiar, em vez de misturar no texto corrido.
 *
 * Regras conservadoras (evitar falso positivo em respostas normais):
 * - Mensagem ENTAQUECEDA (```fences```) sem prosa sobrando → vira caixa própria sempre;
 *   kind = "shell" se a linguagem ou as linhas indicam terminal, senão "generic".
 * - Sem fence: só destaca se TODAS as linhas parecem comando shell (limite de 12 linhas).
 */

export type CodeBlockKind = "shell" | "generic";

export interface ParsedCodeBlock {
  /** Conteúdo limpo para exibir/copiar (sem as cercas). */
  text: string;
  kind: CodeBlockKind;
}

const FENCE_RE = /^(`{3,}|~{3,})[ \t]*([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]*?)\n?\1[ \t]*(?:\n|$)/g;

/** Comandos/programas típicos de terminal — sinal fraco usado p/ classificar fence sem linguagem declarada. */
const SHELL_HINTS = [
  /\bsudo\b/, /\bapt(-get)?\b/, /\bdnf\b/, /\byum\b/, /\bpacman\b/, /\bbrew\b/, /\bsnap\b/,
  /^\s*#!\/bin\/(ba)?sh/m, /&&|\|\|/, /;\s*(cd|echo|rm|mv|cp|du|df|ls)\b/,
  /^\s*(for|while|if|case)\b.*\b(do|then)\b/m, /\$\(|`[^`]+`/, /\bcurl\b/, /\bwget\b/,
  /\bgit\s+(status|pull|push|clone|commit|checkout|add)\b/, /\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b/,
  /\bkubectl\b|\bdocker\b|\bcompose\b/, /^\/(?:usr|bin|etc|var)\//m, /^[A-Z_][A-Z0-9_]*=/m,
];

function looksLikeShell(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SHELL_HINTS.some((re) => re.test(trimmed));
}

/** Remove fences ```lang … ``` e devolve os trechos internos na ordem + o texto fora deles. */
function extractFencedSegments(content: string): { segments: Array<{ lang: string; body: string }>; remainder: string } {
  const segments: Array<{ lang: string; body: string }> = [];
  let remainder = "";
  let cursor = 0;
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(content)) !== null) {
    remainder += content.slice(cursor, match.index);
    segments.push({ lang: (match[2] ?? "").toLowerCase(), body: match[3].replace(/\n$/, "") });
    cursor = match.index + match[0].length;
  }
  remainder += content.slice(cursor);
  return { segments, remainder };
}

const CMD_START_RE = /^(sudo|apt(-get)?|dnf|yum|pacman|snap|brew|systemctl|journalctl|kill|ps|grep|awk|sed|find|xargs|du|df|ls|cd|(?:\.)\/)/;
const DEV_CMD_RE = /^(git|npm|npx|pnpm|yarn|node|python3?|pip3?|docker(k)?( compose)?\b)|^kubectl\b/;
const FS_NET_CMD_RE = /^rm\b|^rmdir\b|^mkdir\b|^touch\b|^chmod\b|^chown\b|^mv\b|^cp\b|^ln\b|^cat\b|^head\b|^tail\b|^less\b|^more\b|^tree\b|^stat\b|^file\b|^curl\b|^wget\b/;
const CONTROL_FLOW_RE = /^(for|while|until)\b.*\bdo\s*$|^done\s*$|^then\s*$|^else\s*$|^elif\b|^fi\s*$|^if\b.*;\s*then\s*$/;

/** Uma linha conta como "coisa de terminal" (comando, continuação ou variável), nunca prosa comum. */
function lineLooksTerminal(line: string): boolean {
  const t = line.trim();
  if (!t) return true; // linha em branco dentro do bloco é ok
  return CMD_START_RE.test(t) || DEV_CMD_RE.test(t) || FS_NET_CMD_RE.test(t) || CONTROL_FLOW_RE.test(t) ||
    /^\$\s/.test(t) || /^#/.test(t) || /^[A-Z_][A-Z0-9_]*=/.test(t) ||
    /&&|\|\||[\\]$|[;&]\s*$|(?:^\||\s\|$)/.test(t); // && no meio, pipe no início/fim da linha, ; final, barra invertida
}

/** Um trecho "solto" (sem fence) conta como código se todas as linhas parecem comando shell. */
function isPlainShellBlock(text: string): boolean {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 12) return false; // limite p/ evitar capturar parágrafos longos
  if (!looksLikeShell(lines.join(" "))) return false;
  return lines.every(lineLooksTerminal);
}

/** Classifica um corpo já extraído de fence: shell pelas hints ou pela forma das linhas. */
function classifyFencedBody(lang: string, body: string): CodeBlockKind | null {
  if (/sh|bash|zsh|shell|console|terminal/.test(lang)) return "shell";
  const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length > 0 && looksLikeShell(body) && lines.every(lineLooksTerminal)) return "shell";
  return null; // não parece terminal explicitamente → quem chama decide generic vs rejeição
}

/**
 * Analisa o conteúdo de UMA mensagem e decide se ela é essencialmente um bloco de código.
 * Retorna null quando a mensagem deve seguir renderizada como texto normal (prosa misturada).
 */
export function parseCodeBlock(content: string): ParsedCodeBlock | null {
  if (!content) return null;
  const raw = content.trim();

  const { segments, remainder } = extractFencedSegments(raw);
  const leftoverText = remainder.replace(/\s+/g, " ").trim();

  // Caso A: fences presentes E nenhum texto corrido sobrando → vira caixa própria sempre.
  if (segments.length > 0 && !leftoverText) {
    const bodies = segments.map((s) => s.body.trim()).filter(Boolean);
    if (bodies.length === 0) return null;
    let kind: CodeBlockKind = "generic";
    for (const seg of segments.filter((s) => s.body.trim())) {
      const k = classifyFencedBody(seg.lang.toLowerCase(), seg.body.trim());
      if (k === "shell") { kind = "shell"; break; }
    }
    return { text: bodies.join("\n\n"), kind };
  }

  // Caso B: sem fence. Só destaca se for UM comando shell único/contínuo (linha composta conta como uma).
  if (!isPlainShellBlock(raw)) return null;
  return { text: raw, kind: "shell" };
}

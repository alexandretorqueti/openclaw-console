import { readFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import type { ChatMessage } from "@alexandretorqueti/openclaw-console-contracts";
import { OVERSIZED_HISTORY_PLACEHOLDER, extractMediaRefs, toMessageAttachment } from "./normalizers.js";

// O Gateway omite do `chat.history` qualquer linha do transcript acima de
// 256 KB (MAX_TRANSCRIPT_PARSE_LINE_BYTES) e devolve só o placeholder — a
// conclusão de um image_generate com a imagem em base64 estoura esse limite e
// a referência `MEDIA:` nunca chegava ao console. Como o BFF tem o state dir
// montado, recuperamos as referências de mídia lendo a linha bruta do
// transcript (mesma política de classificação/exists do normalizador).
const GATEWAY_OVERSIZED_LINE_BYTES = 256 * 1024;
const MAX_RECOVERY_LINE_BYTES = 64 * 1024 * 1024;
const MAX_ATTACHMENTS = 8; // ChatMessageSchema.attachments.max(8)

export async function recoverOversizedMedia(messages: ChatMessage[], transcriptPath: string): Promise<ChatMessage[]> {
  const pending = new Map(
    messages
      .filter((message) => message.content.includes(OVERSIZED_HISTORY_PLACEHOLDER))
      .map((message) => [message.id, message]),
  );
  if (pending.size === 0) return messages;
  let raw: string;
  try { raw = await readFile(transcriptPath, "utf8"); } catch { return messages; }
  for (const line of raw.split("\n")) {
    const bytes = Buffer.byteLength(line, "utf8");
    if (bytes <= GATEWAY_OVERSIZED_LINE_BYTES || bytes > MAX_RECOVERY_LINE_BYTES) continue;
    // O id do registro vem no início da linha; só parseamos a linha gigante
    // (pode ter MBs de base64) quando ela casa com um placeholder do histórico.
    const id = /"id"\s*:\s*"([A-Za-z0-9_-]+)"/.exec(line.slice(0, 4096))?.[1];
    const target = id ? pending.get(id) : undefined;
    if (!target || !id) continue;
    try {
      const record = JSON.parse(line) as { message?: { content?: unknown }; content?: unknown };
      const refs = extractMediaRefs(record.message?.content ?? record.content).filter((ref) => ref.exists !== false);
      if (refs.length > 0) {
        const existing = new Set((target.attachments ?? []).map((attachment) => attachment.url));
        const added = refs.map(toMessageAttachment).filter((attachment) => !existing.has(attachment.url));
        if (added.length > 0) target.attachments = [...(target.attachments ?? []), ...added].slice(0, MAX_ATTACHMENTS);
      }
      pending.delete(id);
    } catch { /* linha corrompida ou JSON inválido — mantém o placeholder */ }
  }
  return messages;
}

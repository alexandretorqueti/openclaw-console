import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OVERSIZED_HISTORY_PLACEHOLDER, normalizeMessage } from "./normalizers.js";
import { recoverOversizedMedia } from "./oversized-media.js";

function mediaRootWith(...relPaths: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "oc-oversized-"));
  for (const rel of relPaths) {
    const abs = join(root, "media", rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  return root;
}

async function withMediaRoot<T>(root: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
  process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = root;
  try { return await run(); }
  finally {
    if (previous === undefined) delete process.env.OPENCLAW_AGENT_WORKSPACE_ROOT;
    else process.env.OPENCLAW_AGENT_WORKSPACE_ROOT = previous;
  }
}

// Linha de transcript acima de 256 KB (como a conclusão de image_generate com
// a imagem em base64) — o Gateway devolve só o placeholder no chat.history.
function oversizedLine(id: string, mediaPath: string): string {
  return JSON.stringify({
    type: "message",
    id,
    message: {
      role: "user",
      content: [
        { type: "text", text: `Generated media:\nMEDIA:${mediaPath}\n\nInstruction: report to the user.` },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(300_000) } },
      ],
    },
  });
}

function placeholderMessage(id: string) {
  const message = normalizeMessage({ id, role: "user", content: [{ type: "text", text: OVERSIZED_HISTORY_PLACEHOLDER }] });
  assert.ok(message);
  return message;
}

test("recovers MEDIA attachments from oversized transcript lines omitted by chat.history", async () => {
  const root = mediaRootWith("tool-image-generation/retrato---5d9fc411.png");
  const transcript = join(root, "session.jsonl");
  const mediaPath = `${root}/media/tool-image-generation/retrato---5d9fc411.png`;
  writeFileSync(transcript, `${oversizedLine("big1", mediaPath)}\n`);
  const messages = [placeholderMessage("big1")];
  await withMediaRoot(root, () => recoverOversizedMedia(messages, transcript));
  assert.equal(messages[0].attachments?.[0]?.url, "/api/media/file/tool-image-generation/retrato---5d9fc411.png");
  assert.equal(messages[0].content, OVERSIZED_HISTORY_PLACEHOLDER);
});

test("only matches the transcript line whose record id equals the placeholder message id", async () => {
  const root = mediaRootWith("tool-image-generation/retrato---1.png");
  const transcript = join(root, "session.jsonl");
  writeFileSync(transcript, `${oversizedLine("other-id", `${root}/media/tool-image-generation/retrato---1.png`)}\n`);
  const messages = [placeholderMessage("big1")];
  await withMediaRoot(root, () => recoverOversizedMedia(messages, transcript));
  assert.equal(messages[0].attachments, undefined);
});

test("skips MEDIA refs whose file does not exist and tolerates corrupt lines", async () => {
  const root = mediaRootWith();
  const transcript = join(root, "session.jsonl");
  const missing = oversizedLine("big1", `${root}/media/tool-image-generation/fantasma---1.png`);
  const corrupt = `{"type":"message","id":"big2","message":{"role":"user","content":[{"type":"text","text":"${"x".repeat(300_000)}`;
  writeFileSync(transcript, `${missing}\n${corrupt}\n`);
  const messages = [placeholderMessage("big1"), placeholderMessage("big2")];
  await withMediaRoot(root, () => recoverOversizedMedia(messages, transcript));
  assert.equal(messages[0].attachments, undefined);
  assert.equal(messages[1].attachments, undefined);
});

test("returns messages untouched when there is no placeholder (no transcript read)", async () => {
  const messages = [normalizeMessage({ id: "m1", role: "assistant", content: "olá" })!];
  await recoverOversizedMedia(messages, "/caminho/inexistente/session.jsonl");
  assert.equal(messages[0].attachments, undefined);
});

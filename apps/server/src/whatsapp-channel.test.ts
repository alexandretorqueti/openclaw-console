import assert from "node:assert/strict";
import test from "node:test";
import {
  buildDeletePatch,
  buildProvisionPatch,
  buildRouteBinding,
  extractWhatsappAccounts,
  mapLoginStartResult,
  mapLoginWaitResult,
  sanitizeAccountId,
  validateProvisionInput,
  WHATSAPP_QR_TTL_MS,
} from "./whatsapp-channel.js";

const NOW = 1_700_000_000_000;

test("mapLoginStartResult converte qrDataUrl e deriva expiresAt quando ausente", () => {
  const result = mapLoginStartResult({ qrDataUrl: "data:image/png;base64,abc" }, NOW);
  assert.equal(result.qr, "data:image/png;base64,abc");
  assert.equal(result.expiresAt, NOW + WHATSAPP_QR_TTL_MS);
});

test("mapLoginStartResult prefere expiresAt fornecido pelo gateway (number ou ISO)", () => {
  assert.equal(
    mapLoginStartResult({ qrDataUrl: "q", expiresAt: NOW + 123_456 }, NOW).expiresAt,
    NOW + 123_456,
  );
  assert.equal(
    mapLoginStartResult({ qr: "q", expiresAt: "2023-11-14T22:13:20Z" }, NOW).expiresAt,
    Date.parse("2023-11-14T22:13:20Z"),
  );
});

test("mapLoginStartResult aceita qr bruto (fallback) e falha sem QR", () => {
  assert.equal(mapLoginStartResult({ qr: "RAW-QR" }, NOW).qr, "RAW-QR");
  assert.throws(() => mapLoginStartResult({ message: "WhatsApp login failed: x" }, NOW), /QR de pareamento indisponível/);
  assert.throws(() => mapLoginStartResult({ connected: true, message: "recuperado" }, NOW), /QR de pareamento indisponível/);
});

test("mapLoginWaitResult: connected → paired com phone (self/selfId/message)", () => {
  assert.deepEqual(mapLoginWaitResult({ connected: true, message: "✅ Linked!" }), { status: "paired" });
  assert.deepEqual(
    mapLoginWaitResult({ connected: true, self: { e164: "+5511999998888" } }),
    { status: "paired", phone: "+5511999998888" },
  );
  assert.deepEqual(
    mapLoginWaitResult({ connected: true, message: "WhatsApp is already linked (+5511988887777)." }),
    { status: "paired", phone: "+5511988887777" },
  );
});

test("mapLoginWaitResult: expirado, falha e ainda aguardando", () => {
  assert.deepEqual(
    mapLoginWaitResult({ connected: false, message: "The login QR expired. Ask me to generate a new one." }),
    { status: "expired" },
  );
  assert.deepEqual(
    mapLoginWaitResult({ connected: false, error: "boom" }),
    { status: "failed" },
  );
  assert.deepEqual(
    mapLoginWaitResult({ connected: false, message: "WhatsApp login failed: timeout" }),
    { status: "failed" },
  );
  assert.deepEqual(
    mapLoginWaitResult({ connected: false, message: "Still waiting for the QR scan. Let me know when you’ve scanned it." }),
    { status: "pending" },
  );
  assert.deepEqual(mapLoginWaitResult({ connected: false, message: "" }), { status: "pending" });
});

test("extractWhatsappAccounts lê channelAccounts.whatsapp + bindings (agentId)", () => {
  const status = {
    ts: NOW,
    channels: { whatsapp: { configured: true } },
    channelAccounts: {
      whatsapp: [
        { accountId: "tenant-a", connected: true, linked: true, running: true, self: { e164: "+5511911112222", jid: "5511911112222@s.whatsapp.net" } },
        { accountId: "tenant-b", connected: false, linked: false },
      ],
    },
  };
  const config = {
    bindings: [
      { agentId: "isa", match: { channel: "whatsapp", accountId: "tenant-a" } },
      { agentId: "main", match: { channel: "telegram", accountId: "x" } },
    ],
  };
  assert.deepEqual(extractWhatsappAccounts(status, config), [
    { accountId: "tenant-a", connected: true, phone: "+5511911112222", agentId: "isa" },
    { accountId: "tenant-b", connected: false },
  ]);
});

test("extractWhatsappAccounts lida com payload vazio/ausente", () => {
  assert.deepEqual(extractWhatsappAccounts(undefined, undefined), []);
  assert.deepEqual(extractWhatsappAccounts({ channelAccounts: {} }, {}), []);
  assert.deepEqual(extractWhatsappAccounts({ channelAccounts: { whatsapp: [{ name: "sem id" }] } }, {}), []);
});

test("buildProvisionPatch cria conta + binding mínimo a partir de config vazia", () => {
  const patch = JSON.parse(buildProvisionPatch({}, { accountId: "tenant-a", agentId: "isa", displayName: "Conta A" }) as string);
  assert.deepEqual(patch, {
    channels: { whatsapp: { accounts: { "tenant-a": { displayName: "Conta A", enabled: true } } } },
    bindings: [{ agentId: "isa", match: { channel: "whatsapp", accountId: "tenant-a" } }],
  });
});

test("buildProvisionPatch idempotente: conta e binding existentes → null (2ª chamada não duplica)", () => {
  const first = JSON.parse(buildProvisionPatch({}, { accountId: "tenant-a", agentId: "isa", displayName: "Conta A" }) as string);
  // Simula o config após o patch ter sido aplicado (merge: arrays substituídos inteiros).
  const configAfter = {
    channels: { whatsapp: { accounts: { "tenant-a": { displayName: "Conta A", enabled: true, authDir: "/x" } } } },
    bindings: first.bindings as unknown[],
  };
  assert.equal(buildProvisionPatch(configAfter, { accountId: "tenant-a", agentId: "isa", displayName: "Conta A" }), null);
});

test("buildProvisionPatch parcial: só conta existe → anexa binding sem reescrever o array inteiro", () => {
  const config = {
    channels: { whatsapp: { accounts: { "tenant-a": { displayName: "Conta A" } } } },
    bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "x" } }],
  };
  const patch = JSON.parse(buildProvisionPatch(config, { accountId: "tenant-a", agentId: "isa", displayName: "Conta A" }) as string);
  assert.deepEqual(patch, {
    channels: { whatsapp: { accounts: { "tenant-a": { displayName: "Conta A", enabled: true } } } },
    bindings: [
      { agentId: "main", match: { channel: "telegram", accountId: "x" } },
      { agentId: "isa", match: { channel: "whatsapp", accountId: "tenant-a" } },
    ],
  });
});

test("buildProvisionPatch parcial: só binding existe → cria a conta sem reescrever bindings", () => {
  const config = {
    bindings: [{ agentId: "isa", match: { channel: "whatsapp", accountId: "tenant-a" } }],
  };
  const patch = JSON.parse(buildProvisionPatch(config, { accountId: "tenant-a", agentId: "isa", displayName: "Conta A" }) as string);
  assert.deepEqual(patch, {
    channels: { whatsapp: { accounts: { "tenant-a": { displayName: "Conta A", enabled: true } } } },
  });
  assert.equal("bindings" in patch, false);
});

test("buildProvisionPatch rejeita accountId inválido", () => {
  assert.throws(() => buildProvisionPatch({}, { accountId: "TENT/A", agentId: "isa", displayName: "X" }), /accountId inválido/);
});

test("buildRouteBinding tem o shape de rota documentado", () => {
  assert.deepEqual(buildRouteBinding("work", "codex"), { agentId: "codex", match: { channel: "whatsapp", accountId: "work" } });
});

test("buildDeletePatch remove conta e binding seletivos, preservando o restante", () => {
  const config = {
    channels: {
      whatsapp: {
        accounts: {
          "tenant-a": { displayName: "Conta A", enabled: true },
          "tenant-b": { displayName: "Conta B", enabled: true },
        },
      },
    },
    bindings: [
      { agentId: "isa", match: { channel: "whatsapp", accountId: "tenant-a" } },
      { agentId: "main", match: { channel: "telegram", accountId: "x" } },
      { agentId: "work", match: { channel: "whatsapp", accountId: "tenant-b" } },
    ],
  };
  const patch = JSON.parse(buildDeletePatch(config, "tenant-a") as string);
  assert.deepEqual(patch, {
    channels: { whatsapp: { accounts: { "tenant-a": null } } },
    bindings: [
      { agentId: "main", match: { channel: "telegram", accountId: "x" } },
      { agentId: "work", match: { channel: "whatsapp", accountId: "tenant-b" } },
    ],
  });
});

test("buildDeletePatch: binding ausente → bindings: null (remove a lista); conta ausente → só o binding", () => {
  const config = {
    bindings: [{ agentId: "isa", match: { channel: "whatsapp", accountId: "tenant-a" } }],
  };
  const patch = JSON.parse(buildDeletePatch(config, "tenant-a") as string);
  assert.deepEqual(patch, { bindings: null });

  const config2 = {
    channels: { whatsapp: { accounts: { "tenant-a": {} } } },
  };
  const patch2 = JSON.parse(buildDeletePatch(config2, "tenant-a") as string);
  assert.deepEqual(patch2, { channels: { whatsapp: { accounts: { "tenant-a": null } } } });
});

test("buildDeletePatch idempotente: nada a remover → null", () => {
  assert.equal(buildDeletePatch({}, "tenant-a"), null);
  assert.equal(
    buildDeletePatch(
      { channels: { whatsapp: { accounts: { "tenant-b": {} } } }, bindings: [{ agentId: "m", match: { channel: "whatsapp", accountId: "tenant-b" } }] },
      "tenant-a",
    ),
    null,
  );
});

test("buildDeletePatch rejeita accountId inválido", () => {
  assert.throws(() => buildDeletePatch({}, "TENT/A"), /accountId inválido/);
});

test("sanitizeAccountId aceita [a-z0-9._-] e rejeita o resto", () => {
  assert.equal(sanitizeAccountId("tenant-a"), "tenant-a");
  assert.equal(sanitizeAccountId("  work.1_x "), "work.1_x");
  assert.equal(sanitizeAccountId("TENT/A"), undefined);
  assert.equal(sanitizeAccountId("a b"), undefined);
  assert.equal(sanitizeAccountId(undefined), undefined);
  assert.equal(sanitizeAccountId(""), undefined);
});

test("validateProvisionInput cobre agentId inexistente, displayName vazio e accountId inválido", () => {
  const agents = ["main", "isa"];
  assert.equal(validateProvisionInput({ accountId: "tenant-a", agentId: "isa", displayName: "Conta A" }, agents), undefined);
  assert.match(validateProvisionInput({ accountId: "tenant-a", agentId: "ghost", displayName: "Conta A" }, agents) ?? "", /agente inexistente/);
  assert.equal(validateProvisionInput({ accountId: "tenant-a", agentId: "isa", displayName: "   " }, agents), "displayName é obrigatório");
  assert.match(validateProvisionInput({ accountId: "BAD ID", agentId: "isa", displayName: "X" }, agents) ?? "", /accountId inválido/);
});

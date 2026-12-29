import assert from "node:assert/strict";
import test from "node:test";
import {
  buildChannelConfigPatch,
  buildChannelsOverview,
  sanitizeChannelId,
} from "./channels.js";

test("sanitizeChannelId aceita slugs válidos e rejeita inválidos", () => {
  assert.equal(sanitizeChannelId("Telegram"), "telegram");
  assert.equal(sanitizeChannelId("whatsapp"), "whatsapp");
  assert.equal(sanitizeChannelId("../etc"), undefined);
  assert.equal(sanitizeChannelId(""), undefined);
});

test("buildChannelsOverview combina status ao vivo e config sem vazar segredos", () => {
  const status = {
    channelOrder: ["slack", "telegram"],
    channelLabels: { slack: "Slack", telegram: "Telegram" },
    channels: {
      slack: { configured: true, running: true, botTokenSource: "config", appTokenSource: "config", lastStartAt: 1000 },
      telegram: { configured: true, running: true, tokenSource: "config", mode: "polling", lastStartAt: 2000 },
    },
    channelAccounts: {
      slack: [{ accountId: "default", enabled: true, configured: true, running: true, connected: true, healthState: "healthy", lastInboundAt: 3000 }],
      telegram: [{ accountId: "default", enabled: true, configured: true, running: true, connected: true, lastConnectedAt: 4000 }],
    },
  };
  const config = {
    channels: {
      telegram: { enabled: true, dmPolicy: "open", groupPolicy: "open", botToken: "SUPER-SECRET-TOKEN", allowFrom: ["*"], groupAllowFrom: ["*"] },
      slack: { enabled: true, mode: "socket", appToken: { source: "file", provider: "slackglobal", id: "/appToken" }, botToken: { source: "file", provider: "slackglobal", id: "/botToken" }, dmPolicy: "pairing", groupPolicy: "open", requireMention: true },
      whatsapp: { enabled: false, dmPolicy: "allowlist", allowFrom: ["+5521988161553"], groupPolicy: "disabled", defaultTo: "+5521988161553", debounceMs: 800, mediaMaxMb: 50 },
    },
    bindings: [
      { match: { channel: "slack", teamId: "TH9TDAUJK" }, agentId: "admin-global" },
      { match: { channel: "whatsapp", accountId: "*" }, agentId: "admin-global" },
    ],
  };

  const list = buildChannelsOverview(status, config);
  assert.deepEqual(list.map((c) => c.id), ["slack", "telegram", "whatsapp"]);

  const serialized = JSON.stringify(list);
  assert.equal(serialized.includes("SUPER-SECRET-TOKEN"), false);

  const telegram = list.find((c) => c.id === "telegram")!;
  assert.equal(telegram.enabled, true);
  assert.equal(telegram.running, true);
  assert.equal(telegram.connected, true);
  assert.equal(telegram.hasBotToken, true);
  assert.equal(telegram.dmPolicy, "open");
  assert.deepEqual(telegram.allowFrom, ["*"]);

  const slack = list.find((c) => c.id === "slack")!;
  assert.equal(slack.mode, "socket");
  assert.equal(slack.hasAppToken, true);
  assert.equal(slack.requireMention, true);
  assert.equal(slack.bindings[0]?.agentId, "admin-global");
  assert.equal(slack.accounts[0]?.agentId, "admin-global");

  const whatsapp = list.find((c) => c.id === "whatsapp")!;
  assert.equal(whatsapp.enabled, false);
  assert.equal(whatsapp.running, false);
  assert.equal(whatsapp.defaultTo, "+5521988161553");
  assert.equal(whatsapp.debounceMs, 800);
  assert.equal(whatsapp.mediaMaxMb, 50);
  assert.equal(whatsapp.bindings[0]?.agentId, "admin-global");
});

test("buildChannelConfigPatch atualiza campos do canal e preserva bindings existentes", () => {
  const config = {
    bindings: [
      { match: { channel: "slack", teamId: "TH9TDAUJK" }, agentId: "admin-global" },
      { match: { channel: "whatsapp", accountId: "tenant-1" }, agentId: "vendas" },
    ],
  };

  const raw = buildChannelConfigPatch(config, "slack", {
    enabled: true,
    dmPolicy: "open",
    agentId: "main",
    botToken: "   ", // vazio é ignorado para não apagar segredo existente
  });
  assert.ok(raw);
  const parsed = JSON.parse(raw);
  assert.deepEqual(parsed.channels.slack, { enabled: true, dmPolicy: "open" });
  assert.equal(parsed.bindings.length, 2);
  assert.deepEqual(parsed.bindings[0], { match: { channel: "slack", teamId: "TH9TDAUJK" }, agentId: "main" });
  assert.deepEqual(parsed.bindings[1], { match: { channel: "whatsapp", accountId: "tenant-1" }, agentId: "vendas" });
});

test("buildChannelConfigPatch cria e remove binding de canal sem afetar outros", () => {
  const config = { bindings: [{ match: { channel: "slack", teamId: "T1" }, agentId: "admin-global" }] };
  const added = JSON.parse(buildChannelConfigPatch(config, "telegram", { agentId: "main" })!);
  assert.equal(added.bindings.length, 2);
  assert.deepEqual(added.bindings[1], { agentId: "main", match: { channel: "telegram" } });

  const removed = JSON.parse(buildChannelConfigPatch({ bindings: added.bindings }, "telegram", { agentId: null })!);
  assert.deepEqual(removed.bindings, [{ match: { channel: "slack", teamId: "T1" }, agentId: "admin-global" }]);
});

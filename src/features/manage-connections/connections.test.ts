import { describe, expect, it } from 'vitest';
import {
  UpdateChannelRequestSchema,
  buildChannelBatchUpdates,
  buildChannelsOverviewFromRaw,
  getPrimaryChannelAgent,
} from './schema';

describe('manage-connections', () => {
  it('combina channels.status + openclaw.json sem expor tokens secretos', () => {
    const status = {
      channelOrder: ['slack', 'telegram'],
      channelLabels: { slack: 'Slack', telegram: 'Telegram' },
      channels: {
        slack: {
          configured: true,
          running: true,
          botTokenSource: 'config',
          appTokenSource: 'config',
          lastStartAt: 1000,
        },
        telegram: {
          configured: true,
          running: true,
          tokenSource: 'config',
          mode: 'polling',
          lastStartAt: 2000,
        },
      },
      channelAccounts: {
        slack: [
          {
            accountId: 'default',
            enabled: true,
            running: true,
            connected: true,
            healthState: 'healthy',
            lastInboundAt: 3000,
          },
        ],
        telegram: [
          {
            accountId: 'default',
            enabled: true,
            running: true,
            connected: true,
          },
        ],
      },
    };

    const config = {
      channels: {
        telegram: {
          enabled: true,
          dmPolicy: 'open',
          groupPolicy: 'open',
          botToken: 'SECRET-TG-TOKEN',
          allowFrom: ['*'],
          groupAllowFrom: ['*'],
        },
        slack: {
          enabled: true,
          mode: 'socket',
          appToken: { source: 'file', provider: 'slackglobal', id: '/appToken' },
          botToken: { source: 'file', provider: 'slackglobal', id: '/botToken' },
          dmPolicy: 'pairing',
          groupPolicy: 'open',
          requireMention: true,
        },
        whatsapp: {
          enabled: false,
          dmPolicy: 'allowlist',
          allowFrom: ['+5521988161553'],
          groupPolicy: 'disabled',
          defaultTo: '+5521988161553',
          debounceMs: 800,
          mediaMaxMb: 50,
        },
      },
      bindings: [
        { match: { channel: 'slack', teamId: 'TH9TDAUJK' }, agentId: 'admin-global' },
        { match: { channel: 'whatsapp', accountId: '*' }, agentId: 'admin-global' },
      ],
    };

    const overview = buildChannelsOverviewFromRaw(status, config);
    expect(overview.channels.map((c) => c.id)).toEqual([
      'slack',
      'telegram',
      'whatsapp',
    ]);
    expect(JSON.stringify(overview)).not.toContain('SECRET-TG-TOKEN');

    const telegram = overview.channels.find((c) => c.id === 'telegram')!;
    expect(telegram.connected).toBe(true);
    expect(telegram.hasBotToken).toBe(true);
    expect(telegram.dmPolicy).toBe('open');
    expect(getPrimaryChannelAgent(telegram)).toBe('');

    const slack = overview.channels.find((c) => c.id === 'slack')!;
    expect(slack.hasAppToken).toBe(true);
    expect(slack.requireMention).toBe(true);
    expect(getPrimaryChannelAgent(slack)).toBe('admin-global');

    const whatsapp = overview.channels.find((c) => c.id === 'whatsapp')!;
    expect(whatsapp.enabled).toBe(false);
    expect(whatsapp.defaultTo).toBe('+5521988161553');
    expect(getPrimaryChannelAgent(whatsapp)).toBe('admin-global');
  });

  it('monta batch updates ignorando tokens vazios e preservando bindings de outros canais/tenants', () => {
    const rawConfig = {
      bindings: [
        { match: { channel: 'slack', teamId: 'TH9TDAUJK' }, agentId: 'admin-global' },
        { match: { channel: 'whatsapp', accountId: 'tenant-1' }, agentId: 'vendas' },
      ],
    };

    const payload = UpdateChannelRequestSchema.parse({
      enabled: true,
      dmPolicy: 'allowlist',
      allowFrom: ['+5521988161553', '  '],
      defaultTo: null,
      botToken: '   ',
      agentId: 'main',
    });

    const { updates, unsetPaths } = buildChannelBatchUpdates(
      rawConfig,
      'whatsapp',
      payload,
    );

    expect(unsetPaths).toEqual(['channels.whatsapp.defaultTo']);
    expect(updates.find((u) => u.path === 'channels.whatsapp.botToken')).toBeUndefined();
    expect(updates.find((u) => u.path === 'channels.whatsapp.allowFrom')?.value).toEqual([
      '+5521988161553',
    ]);

    const bindingsUpdate = updates.find((u) => u.path === 'bindings');
    expect(bindingsUpdate?.value).toEqual([
      { match: { channel: 'slack', teamId: 'TH9TDAUJK' }, agentId: 'admin-global' },
      { match: { channel: 'whatsapp', accountId: 'tenant-1' }, agentId: 'vendas' },
      { agentId: 'main', match: { channel: 'whatsapp', accountId: '*' } },
    ]);
  });
});

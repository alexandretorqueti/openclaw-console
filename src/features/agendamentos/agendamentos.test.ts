import { describe, it, expect } from 'vitest';
import {
  CronJobCreateRequestSchema,
  buildCronSchedule,
  createEmptyCronForm,
  formatScheduleLabel,
  parseCronRow,
} from './schema';

describe('agendamentos (cron)', () => {
  it('extrai row defensivamente do retorno loose do Gateway', () => {
    const row = parseCronRow({
      id: 'job-1',
      name: 'Resumo matinal',
      enabled: true,
      schedule: { kind: 'cron', expr: '0 8 * * 1-5', tz: 'America/Sao_Paulo' },
      payload: { kind: 'systemEvent', text: 'Gere o resumo do dia.' },
      sessionTarget: 'main',
      nextRunAtMs: 1735240000000,
      lastRunStatus: 'ok',
    });

    expect(row).not.toBeNull();
    expect(row?.name).toBe('Resumo matinal');
    expect(formatScheduleLabel(row!)).toBe('0 8 * * 1-5 · America/Sao_Paulo');
  });

  it('constrói schedule para cron, every e at validando erros', () => {
    const cronForm = { ...createEmptyCronForm(), kind: 'cron' as const, expr: '*/15 * * * *' };
    expect(buildCronSchedule(cronForm).schedule).toEqual({
      kind: 'cron',
      expr: '*/15 * * * *',
      tz: 'America/Sao_Paulo',
    });

    const everyForm = {
      ...createEmptyCronForm(),
      kind: 'every' as const,
      everyValue: '2',
      everyUnit: 'hours' as const,
    };
    expect(buildCronSchedule(everyForm).schedule).toEqual({
      kind: 'every',
      everyMs: 7_200_000,
    });

    const invalidCron = { ...createEmptyCronForm(), kind: 'cron' as const, expr: '' };
    expect(buildCronSchedule(invalidCron).error).toBeTruthy();
  });

  it('valida payload estrito de criação de job', () => {
    expect(
      CronJobCreateRequestSchema.safeParse({
        name: 'Check horário',
        schedule: { kind: 'every', everyMs: 3_600_000 },
        payloadKind: 'agentTurn',
        message: 'Verifique os containers',
        agentId: 'main',
      }).success,
    ).toBe(true);

    expect(
      CronJobCreateRequestSchema.safeParse({
        name: 'Sem texto',
        schedule: { kind: 'every', everyMs: 3_600_000 },
        payloadKind: 'systemEvent',
      }).success,
    ).toBe(false);
  });
});

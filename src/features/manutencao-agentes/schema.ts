import { z } from 'zod';

export const AgentContextFileNameSchema = z.enum([
  'AGENTS.md',
  'SOUL.md',
  'TOOLS.md',
  'IDENTITY.md',
  'USER.md',
  'HEARTBEAT.md',
  'BOOTSTRAP.md',
  'MEMORY.md',
]);
export type AgentContextFileName = z.infer<typeof AgentContextFileNameSchema>;

export const AgentRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().optional(),
  emoji: z.string().optional(),
  avatar: z.string().optional(),
  model: z.string().optional(),
  workspace: z.string().optional(),
  status: z.enum(['online', 'unknown']).optional(),
  isDefault: z.boolean().optional(),
});
export type AgentRecord = z.infer<typeof AgentRecordSchema>;

export const AgentsListResponseSchema = z.object({
  agents: z.array(AgentRecordSchema),
  defaultAgentId: z.string().optional(),
});

export const ModelChoiceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  provider: z.string().min(1),
  alias: z.string().optional(),
  available: z.boolean().optional(),
  contextWindow: z.number().optional(),
  sizeBytes: z.number().optional(),
  reasoning: z.boolean().optional(),
});
export type ModelChoice = z.infer<typeof ModelChoiceSchema>;

export const ModelsListResponseSchema = z.object({
  models: z.array(ModelChoiceSchema),
});

export const GatewayAdminStatusSchema = z.object({
  connected: z.boolean().optional(),
  canAdmin: z.boolean().optional(),
  defaultAgentWorkspaceRoot: z.string().optional(),
});
export type GatewayAdminStatus = z.infer<typeof GatewayAdminStatusSchema>;

export const CreateAgentRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  workspace: z.string().trim().min(1).max(1000),
  model: z.string().trim().min(1).max(300).optional(),
  emoji: z.string().max(32).optional(),
  avatar: z.string().max(500_000).optional(),
});
export type CreateAgentRequest = z.infer<typeof CreateAgentRequestSchema>;

export const UpdateAgentRequestSchema = z.object({
  agentId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(120).optional(),
  workspace: z.string().trim().min(1).max(1000).optional(),
  model: z.string().trim().min(1).max(300).optional(),
  emoji: z.string().max(32).optional(),
  avatar: z.string().max(500_000).optional(),
});
export type UpdateAgentRequest = z.infer<typeof UpdateAgentRequestSchema>;

export const DeleteAgentRequestSchema = z.object({
  agentId: z.string().trim().min(1),
  deleteFiles: z.boolean().default(false),
});
export type DeleteAgentRequest = z.infer<typeof DeleteAgentRequestSchema>;

export const AgentContextFileSchema = z.object({
  name: AgentContextFileNameSchema,
  missing: z.boolean(),
  size: z.number().int().nonnegative().optional(),
  updatedAtMs: z.number().int().nonnegative().optional(),
  content: z.string().optional(),
});
export type AgentContextFile = z.infer<typeof AgentContextFileSchema>;

export const AgentContextFilesResponseSchema = z.object({
  agentId: z.string().min(1),
  workspace: z.string().optional(),
  files: z.array(AgentContextFileSchema),
});
export type AgentContextFilesResponse = z.infer<
  typeof AgentContextFilesResponseSchema
>;

export const UpdateAgentContextFilesRequestSchema = z.object({
  files: z
    .array(
      z.object({
        name: AgentContextFileNameSchema,
        content: z.string().max(1_000_000),
      }),
    )
    .min(1)
    .max(8),
});

export const CONTEXT_FILE_DESCRIPTIONS: Record<AgentContextFileName, string> = {
  'AGENTS.md': 'Instruções operacionais',
  'SOUL.md': 'Personalidade, tom e limites',
  'TOOLS.md': 'Notas sobre ferramentas e ambiente',
  'IDENTITY.md': 'Nome, identidade e avatar',
  'USER.md': 'Perfil e preferências do usuário',
  'HEARTBEAT.md': 'Rotina de verificações periódicas',
  'BOOTSTRAP.md': 'Inicialização de um workspace novo',
  'MEMORY.md': 'Memória durável do agente',
};

export const DISCIPLINE_START =
  '<!-- openclaw-console:disciplina-de-contexto -->';
export const DISCIPLINE_END =
  '<!-- /openclaw-console:disciplina-de-contexto -->';

export const CONTEXT_DISCIPLINE_BLOCK = `${DISCIPLINE_START}
## Disciplina de contexto (regra do console)

1. **Nunca leia um arquivo inteiro** "para conhecer o contexto". Localize antes
   (\`rg -n "Sintoma" src/\`, \`rg -l padrao\`) e leia **janelas** de ±40–80 linhas
   em torno do alvo (\`read\` com offset/limit; \`sed -n '120,200p'\`).
2. **Testes, builds e logs sempre filtrados**: \`... 2>&1 | tail -n 60\`,
   \`grep -E "FAIL|✗|Error" -m 20\`, \`| head\`. Nunca cole saída bruta completa.
3. Saída prevista > ~200 linhas: primeiro \`wc -l\`/\`head\`, depois o recorte.
   Em arquivos grandes use \`rg -C 3\` em vez de \`cat\`/\`sed -n 1,$p\`.
4. **Resultado imenso chegou?** Resuma em ≤5 linhas o que importa e **não
   repita a mesma coleta** para "conferir".
5. Ao reportar: só o essencial (decisões, erros, caminhos, números). despejo
   de log no chat também gasta contexto da conversa.
6. Sinal de alarme: se o resultado de uma ferramenta passar de ~500 linhas ou
   20 mil caracteres, o recorte errado foi seu — refaça com filtro.
${DISCIPLINE_END}`;

export function applyContextDiscipline(markdown: string): string {
  const start = markdown.indexOf(DISCIPLINE_START);
  const end = markdown.indexOf(DISCIPLINE_END);
  if (start !== -1 && end !== -1 && end > start) {
    return (
      markdown.slice(0, start) +
      CONTEXT_DISCIPLINE_BLOCK +
      markdown.slice(end + DISCIPLINE_END.length)
    );
  }
  const base = markdown.replace(/\s+$/, '');
  return base
    ? `${base}\n\n${CONTEXT_DISCIPLINE_BLOCK}\n`
    : `${CONTEXT_DISCIPLINE_BLOCK}\n`;
}

export function hasContextDiscipline(markdown: string): boolean {
  return markdown.includes(DISCIPLINE_START);
}

export function suggestAgentWorkspace(name: string, root: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return slug ? `${root.replace(/\/$/, '')}/workspace-${slug}` : '';
}

export function formatModelSize(sizeBytes?: number): string {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return '';
  }
  const gb = sizeBytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(sizeBytes / 1024 ** 2)} MB`;
}

export function formatCompactNumber(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1024) return `${Math.round(value / 1024)}k`;
  return String(Math.round(value));
}

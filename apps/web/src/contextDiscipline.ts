// Bloco padrão de "disciplina de contexto" para AGENTS.md (2026-12-25, pedido
// do Alexandre): evita que agentes despejem resultados imensos de testes e
// arquivos inteiros no contexto. O bloco é delimitado por marcadores — aplicar
// de novo SUBSTITUI o bloco anterior (idempotente) e nunca toca no resto do
// arquivo. Usado pelo editor de agentes (botão) e pela tela Guardião (em massa).

export const DISCIPLINE_START = "<!-- openclaw-console:disciplina-de-contexto -->";
export const DISCIPLINE_END = "<!-- /openclaw-console:disciplina-de-contexto -->";

export const CONTEXT_DISCIPLINE_BLOCK = `${DISCIPLINE_START}
## Disciplina de contexto (regra do console)

1. **Nunca leia um arquivo inteiro** "para conhecer o contexto". Localize antes
   (\`rg -n "Sintoma" src/\`, \`rg -l padrao\`) e leia **janelas** de ±40–80 linhas
   em torno do alvo (\`read\` com offset/limit; \`sed -n '120,200p'\`).
2. **Testes, builds e logs sempre filtrados**: \`... 2>&1 | tail -n 60\`,
   \`grep -E "FAIL|✗|Error" -m 20\`, \`| head\`. Nunca cole saída bruta completa.
3. Saída prevista > ~200 linhas: primeiro \`wc -l\`/\`head\`, depois o recorte.
   Em arquivos grandes use \`rg -C 3\` em vez de \`cat\`/\`sed -n 1,\$p\`.
4. **Resultado imenso chegou?** Resuma em ≤5 linhas o que importa e **não
   repita a mesma coleta** para "conferir".
5. Ao reportar: só o essencial (decisões, erros, caminhos, números). despejo
   de log no chat também gasta contexto da conversa.
6. Sinal de alarme: se o resultado de uma ferramenta passar de ~500 linhas ou
   20 mil caracteres, o recorte errado foi seu — refaça com filtro.
${DISCIPLINE_END}`;

/** Insere (ou substitui o bloco existente) no fim do markdown. Idempotente. */
export function applyContextDiscipline(markdown: string): string {
  const start = markdown.indexOf(DISCIPLINE_START);
  const end = markdown.indexOf(DISCIPLINE_END);
  if (start !== -1 && end !== -1 && end > start) {
    return markdown.slice(0, start) + CONTEXT_DISCIPLINE_BLOCK + markdown.slice(end + DISCIPLINE_END.length);
  }
  const base = markdown.replace(/\s+$/, "");
  return base ? `${base}\n\n${CONTEXT_DISCIPLINE_BLOCK}\n` : `${CONTEXT_DISCIPLINE_BLOCK}\n`;
}

/** True se o markdown já contém o bloco do console. */
export function hasContextDiscipline(markdown: string): boolean {
  return markdown.includes(DISCIPLINE_START);
}

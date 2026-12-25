// Tela "Guardião" (aba de Configurações, 2026-12-25 — pedido do Alexandre):
// controla o watchdog do BFF que (1) interrompe o agente quando ele entra em
// loop (mesma ferramenta+args repetida, ou mesma resposta repetida) e (2) manda
// "Você parou por causa de erro, continue o que estava fazendo." quando um run
// morre por erro. A lógica vive no BFF (apps/server/src/watchdog.ts) — esta
// tela só lê/edita a config e mostra as ações recentes.
import { useCallback, useEffect, useState } from "react";
import { Alert, Box, Button, Chip, CircularProgress, Stack, Switch, TextField, Typography } from "@mui/material";
import { AutoStoriesRounded, RefreshRounded, SaveRounded } from "@mui/icons-material";
import { api } from "./api";
import { applyContextDiscipline } from "./contextDiscipline";
import type { WatchdogEvent, WatchdogState } from "@alexandretorqueti/openclaw-console-contracts";

const ACTION_LABEL: Record<WatchdogEvent["action"], { label: string; color: "error" | "warning" | "success" | "default" | "info" }> = {
  "loop-abort": { label: "Loop interrompido", color: "error" },
  "loop-detected": { label: "Loop sinalizado", color: "warning" },
  "error-resume": { label: "Continuação enviada", color: "success" },
  "error-resume-skipped": { label: "Continuação pulada", color: "default" },
  "context-warning": { label: "Contexto podado", color: "info" },
};

export function WatchdogPanel() {
  const [state, setState] = useState<WatchdogState | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [disciplineBusy, setDisciplineBusy] = useState(false);
  const [disciplineResult, setDisciplineResult] = useState("");
  const refresh = useCallback(() => {
    setLoading(true);
    api.watchdog()
      .then((next) => { setState(next); setError(""); })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  const set = (patch: Partial<WatchdogState["config"]>) => {
    setState((current) => (current ? { ...current, config: { ...current.config, ...patch } } : current));
    setJustSaved(false);
  };
  const save = async () => {
    if (!state) return;
    setSaving(true);
    try {
      const next = await api.updateWatchdog(state.config);
      setState(next);
      setJustSaved(true);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };
  // Insere o bloco de disciplina de contexto no AGENTS.md de todos os agentes
  // (idempotente: substitui o bloco existente, nunca toca no resto do arquivo).
  const applyDisciplineAll = async () => {
    if (!window.confirm("Inserir o bloco de disciplina de contexto no AGENTS.md de TODOS os agentes? O resto do arquivo não é tocado; quem já tem o bloco só é atualizado.")) return;
    setDisciplineBusy(true);
    setDisciplineResult("");
    try {
      const agents = await api.agents();
      let updated = 0; let skipped = 0; let failed = 0;
      for (const agent of agents) {
        try {
          const result = await api.agentContextFiles(agent.id);
          const file = result.files.find((item) => item.name === "AGENTS.md");
          const current = file?.content ?? "";
          const next = applyContextDiscipline(current);
          if (!file?.missing && next === current) { skipped += 1; continue; }
          await api.updateAgentContextFiles(agent.id, [{ name: "AGENTS.md", content: next }]);
          updated += 1;
        } catch { failed += 1; }
      }
      setDisciplineResult(`AGENTS.md atualizados: ${updated} · já em dia: ${skipped}${failed ? ` · falhas: ${failed}` : ""}. Vale a partir do próximo contexto carregado por cada agente.`);
    } catch (err) {
      setDisciplineResult(err instanceof Error ? `Falha: ${err.message}` : String(err));
    } finally {
      setDisciplineBusy(false);
    }
  };
  return <Box className="watchdog-panel" sx={{ maxWidth: { md: 1100 } }}>
    <Typography variant="h5" sx={{ fontWeight: 700, mb: .5 }}>Guardião de execução</Typography>
    <Typography sx={{ color: "text.secondary", mb: 1.5 }}>
      Roda no servidor e vigia <b>todas</b> as sessões (chat, voz, vigia, CLI) — mesmo com esta aba fechada.
    </Typography>
    <Alert severity="info" sx={{ mb: 2.5 }}>
      Loop: quando o agente chama a <b>mesma ferramenta com os mesmos argumentos</b> {state?.config.loopRepeats ?? 3}× num run (ou entrega a mesma
      resposta várias vezes seguidas), o guardião interrompe a execução. Erro: quando um run morre por erro, ele manda
      automaticamente <i>“Você parou por causa de erro, continue o que estava fazendo.”</i> — no máximo 2 continuações por
      sessão a cada 10 min (para o próprio guardião não virar um loop). Contexto cheio e recusa nunca são cutucados.
    </Alert>
    {error && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError("")}>{error}</Alert>}
    {loading && !state
      ? <Stack direction="row" spacing={1} alignItems="center"><CircularProgress size={18} /><Typography color="text.secondary">Carregando…</Typography></Stack>
      : state && <>
        <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mb: 1 }}>
          <Switch checked={state.config.loopControlEnabled} onChange={(event) => set({ loopControlEnabled: event.target.checked })} />
          <Typography sx={{ fontWeight: 600 }}>Interromper loops do agente</Typography>
        </Stack>
        <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 2, pl: 6.5 }}>
          <TextField
            type="number" size="small" label="Repetições até interromper" value={state.config.loopRepeats}
            onChange={(event) => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 2 && value <= 12) set({ loopRepeats: value }); }}
            inputProps={{ min: 2, max: 12 }} sx={{ width: 260 }}
          />
          <Typography variant="caption" sx={{ color: "text.secondary" }}>Contagem da mesma ação dentro de um run; também vale para a mesma resposta final.</Typography>
        </Stack>
        <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mb: 1 }}>
          <Switch checked={state.config.errorResumeEnabled} onChange={(event) => set({ errorResumeEnabled: event.target.checked })} />
          <Typography sx={{ fontWeight: 600 }}>Continuar sozinho após erro</Typography>
        </Stack>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", pl: 6.5, mb: 2.5 }}>
          Manda a mensagem de continuação ~5s após o erro (60s se for limite de requisições do provedor).
        </Typography>
        <Stack direction="row" spacing={1.5} alignItems="center" sx={{ mb: 1 }}>
          <Switch checked={state.config.contextGuardEnabled} onChange={(event) => set({ contextGuardEnabled: event.target.checked })} />
          <Typography sx={{ fontWeight: 600 }}>Xerife de contexto (resultados imensos)</Typography>
        </Stack>
        <Stack direction="row" spacing={2} alignItems="center" sx={{ mb: 2, pl: 6.5 }}>
          <TextField
            type="number" size="small" label="Limite por resultado (chars)" value={state.config.contextMaxResultChars}
            onChange={(event) => { const value = Number(event.target.value); if (Number.isInteger(value) && value >= 5_000 && value <= 500_000) set({ contextMaxResultChars: value }); }}
            inputProps={{ min: 5_000, max: 500_000, step: 5_000 }} sx={{ width: 260 }}
          />
          <Typography variant="caption" sx={{ color: "text.secondary" }}>Um resultado acima disso (ou 3× somado no run) faz o guardião mandar uma repreensão de disciplina (1× por 10 min).</Typography>
        </Stack>
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
          <Button variant="outlined" color="secondary" startIcon={disciplineBusy ? <CircularProgress size={16} /> : <AutoStoriesRounded />} onClick={() => void applyDisciplineAll()} disabled={disciplineBusy}>
            Disciplina de contexto em todos os agentes
          </Button>
        </Stack>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1 }}>
          Escreve o bloco de regras (ler em janelas, testes com tail/grep, nunca despejo) no fim do AGENTS.md de cada agente — o mesmo conteúdo do botão do editor de agentes.
        </Typography>
        {disciplineResult && <Alert severity="success" sx={{ mb: 2 }} onClose={() => setDisciplineResult("")}>{disciplineResult}</Alert>}
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 3 }}>
          <Button variant="contained" startIcon={saving ? <CircularProgress size={16} color="inherit" /> : <SaveRounded />} onClick={() => void save()} disabled={saving}>Salvar</Button>
          <Button startIcon={<RefreshRounded />} onClick={refresh} disabled={loading}>Atualizar</Button>
          {justSaved && <Chip size="small" color="success" label="salvo ✓" />}
        </Stack>
        <Typography sx={{ fontWeight: 600, mb: 1 }}>Ações recentes</Typography>
        {state.recent.length === 0
          ? <Typography variant="body2" sx={{ color: "text.secondary" }}>Nenhuma ação do guardião ainda (memória do servidor — zera quando o container reinicia).</Typography>
          : <Stack spacing={1}>
            {state.recent.map((event, index) => <Stack key={`${event.at}-${index}`} direction="row" spacing={1} alignItems="baseline" sx={{ flexWrap: "wrap" }}>
              <Typography variant="caption" sx={{ color: "text.secondary", minWidth: 64 }}>{new Date(event.at).toLocaleTimeString("pt-BR")}</Typography>
              <Chip size="small" color={ACTION_LABEL[event.action].color} label={ACTION_LABEL[event.action].label} />
              <Typography variant="body2">{event.reason}</Typography>
              <Typography variant="caption" sx={{ color: "text.secondary" }}>{event.sessionKey}</Typography>
            </Stack>)}
          </Stack>}
      </>}
  </Box>;
}

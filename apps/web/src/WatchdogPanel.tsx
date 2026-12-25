// Tela "Guardião" (aba de Configurações, 2026-12-25 — pedido do Alexandre):
// controla o watchdog do BFF que (1) interrompe o agente quando ele entra em
// loop (mesma ferramenta+args repetida, ou mesma resposta repetida) e (2) manda
// "Você parou por causa de erro, continue o que estava fazendo." quando um run
// morre por erro. A lógica vive no BFF (apps/server/src/watchdog.ts) — esta
// tela só lê/edita a config e mostra as ações recentes.
import { useCallback, useEffect, useState } from "react";
import { Alert, Box, Button, Chip, CircularProgress, Stack, Switch, TextField, Typography } from "@mui/material";
import { RefreshRounded, SaveRounded } from "@mui/icons-material";
import { api } from "./api";
import type { WatchdogEvent, WatchdogState } from "@alexandretorqueti/openclaw-console-contracts";

const ACTION_LABEL: Record<WatchdogEvent["action"], { label: string; color: "error" | "warning" | "success" | "default" }> = {
  "loop-abort": { label: "Loop interrompido", color: "error" },
  "loop-detected": { label: "Loop sinalizado", color: "warning" },
  "error-resume": { label: "Continuação enviada", color: "success" },
  "error-resume-skipped": { label: "Continuação pulada", color: "default" },
};

export function WatchdogPanel() {
  const [state, setState] = useState<WatchdogState | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [loading, setLoading] = useState(true);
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

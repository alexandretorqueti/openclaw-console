// Tela "Monitor": configura o vigia — agente executor da sessão dedicada e os
// prompts de cada modo (tela/webcam). Salvar reinicia o loop (efeito do App.tsx
// observa a config) e vale a partir do próximo ciclo. (2026-12-04, Alexandre)
import { useMemo, useState } from "react";
import { Alert, Box, Button, Chip, MenuItem, Stack, TextField, Typography } from "@mui/material";
import { RestartAltRounded, SaveRounded } from "@mui/icons-material";
import { defaultVigiaConfig, vigiaSessionKeyFor, type VigiaConfig } from "./vigiaConfig";
import type { ApiAgent } from "./api";

const mono = { "& textarea": { fontFamily: "ui-monospace, SFMono-Regular, monospace", fontSize: 13, lineHeight: 1.55 } } as const;

export function VigiaPanel({ agents, config, monitorMode, onSave }: {
  agents: ApiAgent[]; config: VigiaConfig; monitorMode: string; onSave: (config: VigiaConfig) => void;
}) {
  const [draft, setDraft] = useState<VigiaConfig>(config);
  const [justSaved, setJustSaved] = useState(false);
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(config), [draft, config]);
  const defaults = defaultVigiaConfig();
  const set = (patch: Partial<VigiaConfig>) => { setDraft((current) => ({ ...current, ...patch })); setJustSaved(false); };
  const valid = Boolean(draft.agentId.trim() && draft.briefScreen.trim() && draft.briefWebcam.trim());
  return <Box className="vigia-panel" sx={{ maxWidth: { md: 1100 } }}>
    <Typography variant="h5" sx={{ fontWeight: 700, mb: .5 }}>Monitor — vigia</Typography>
    <Typography sx={{ color: "text.secondary", mb: 1.5 }}>
      O vigia conversa na sessão dedicada <Chip size="small" label={vigiaSessionKeyFor(draft.agentId.trim() || "…")} sx={{ verticalAlign: "middle" }} /> pela aba que estiver de guarda{" "}
      {monitorMode === "webcam" ? <Chip size="small" color="success" label="vigília de WEBCAM ativa" sx={{ verticalAlign: "middle" }} />
        : monitorMode === "screen" ? <Chip size="small" color="success" label="vigília de TELA ativa" sx={{ verticalAlign: "middle" }} />
        : <Chip size="small" label="vigília desligada" sx={{ verticalAlign: "middle" }} />}
    </Typography>
    <Alert severity="info" sx={{ mb: 2.5 }}>Salvar com a vigília ligada reinicia o loop: a memória rolante zera e o próximo ciclo já usa o agente e os prompts novos. A sessão do agente anterior continua existindo arquivada naquele agente — exclua pela lista de conversas se quiser.</Alert>
    <Typography sx={{ fontWeight: 600, mb: 1 }}>Agente executor</Typography>
    <TextField select size="small" label="Agente" value={draft.agentId} onChange={(event) => set({ agentId: event.target.value })} sx={{ maxWidth: 380 }}>
      {agents.map((agent) => <MenuItem key={agent.id} value={agent.id}>{agent.emoji ?? "🤖"} {agent.name} <Box component="span" sx={{ color: "text.secondary", ml: .7 }}>({agent.id})</Box></MenuItem>)}
    </TextField>
    <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: .5, mb: 3 }}>Escolha um agente cujo modelo entenda <b>IMAGENS</b> — cada ciclo envia o frame (tela ou webcam) anexado.</Typography>
    <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
      <Typography sx={{ fontWeight: 600 }}>Prompt — vigia de TELA</Typography>
      <Button size="small" startIcon={<RestartAltRounded />} onClick={() => set({ briefScreen: defaults.briefScreen })}>padrão</Button>
    </Stack>
    <TextField multiline minRows={8} value={draft.briefScreen} onChange={(event) => set({ briefScreen: event.target.value })} fullWidth sx={{ ...mono, mb: 1.5 }} />
    <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
      <Typography sx={{ fontWeight: 600 }}>Prompt — vigia de WEBCAM</Typography>
      <Button size="small" startIcon={<RestartAltRounded />} onClick={() => set({ briefWebcam: defaults.briefWebcam })}>padrão</Button>
    </Stack>
    <TextField multiline minRows={8} value={draft.briefWebcam} onChange={(event) => set({ briefWebcam: event.target.value })} fullWidth sx={{ ...mono, mb: 1.5 }} />
    {!valid && <Alert severity="warning" sx={{ mb: 1.5 }}>Agente e os dois prompts não podem ficar vazios.</Alert>}
    <Stack direction="row" spacing={1} alignItems="center">
      <Button variant="contained" startIcon={<SaveRounded />} disabled={!dirty || !valid} onClick={() => { onSave(draft); setJustSaved(true); }}>Salvar</Button>
      <Button disabled={!dirty} onClick={() => { setDraft(config); setJustSaved(false); }}>Cancelar</Button>
      {justSaved && !dirty && <Chip color="success" size="small" label="salvo — vale a partir do próximo ciclo" />}
    </Stack>
  </Box>;
}

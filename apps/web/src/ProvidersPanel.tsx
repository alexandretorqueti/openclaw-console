// Tela Providers (2026-12-02): lista os provedores de modelo da config do
// Gateway (vllm, lmstudio, llama-cpu...), o container que serve cada um com
// start/stop, os modelos residentes (carregado/descarregado, VRAM/RAM) e o
// editor de params de runtime por modelo (agents.defaults.models[ref].params).
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AddRounded, CloudOutlined, DeleteOutlineRounded, DesktopWindowsRounded, AllInboxRounded, EditRounded,
  ExpandLessRounded, ExpandMoreRounded, MemoryRounded, PlayArrowRounded, RefreshRounded, StorageRounded, StopCircleRounded,
} from "@mui/icons-material";
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogTitle, IconButton, LinearProgress, Stack, TextField, Tooltip, Typography,
} from "@mui/material";
import { api } from "./api";
import type { ProviderInfo, ProviderModel, ProvidersResponse } from "@alexandretorqueti/openclaw-console-contracts";

const LOCATION_LABEL: Record<ProviderModel["location"], string> = {
  vram: "VRAM", ram: "RAM", mixed: "VRAM+RAM", cloud: "nuvem", unknown: "—",
};
const REFRESH_MS = 20_000;
const COLLAPSE_KEY = "openclaw…psed";

/** "Ativo" = backend responde OU o container está rodando (vai antes na lista). */
function isProviderActive(provider: ProviderInfo): boolean {
  return Boolean(provider.reachable) || provider.container?.state === "running";
}
function readCollapsed(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSE_KEY) ?? "[]") as unknown;
    return Array.isArray(raw) ? new Set(raw.filter((item): item is string => typeof item === "string")) : new Set();
  } catch { return new Set(); }
}

type ParamRow = { key: string; value: string; remove?: boolean };

function rowsFromParams(params: Record<string, string | number | boolean | null> | undefined): ParamRow[] {
  return Object.entries(params ?? {}).map(([key, value]) => ({ key, value: value === null ? "null" : typeof value === "string" ? value : String(value) }));
}
function parseParamValue(raw: string): string | number | boolean | null {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed !== "" && !Number.isNaN(Number(trimmed)) && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) return Number(trimmed);
  return raw;
}
function formatBytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return "—";
  const gb = value / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(value / 1024 ** 2)} MB`;
}
function stateChip(state: string): { label: string; color: "success" | "warning" | "default" | "error" } {
  if (state === "running") return { label: "rodando", color: "success" };
  if (state === "exited" || state === "dead") return { label: "parado", color: "default" };
  if (state === "paused" || state === "created" || state === "restarting") return { label: state, color: "warning" };
  return { label: "desconhecido", color: "error" };
}
function kindChip(kind: ProviderInfo["kind"]) {
  if (kind === "container") return <Chip size="small" variant="outlined" icon={<AllInboxRounded />} label="container" />;
  if (kind === "host-process") return <Chip size="small" variant="outlined" icon={<DesktopWindowsRounded />} label="processo no host" />;
  return <Chip size="small" variant="outlined" icon={<CloudOutlined />} label="nuvem" />;
}

export function ProvidersPanel({ onError }: { onError: (message: string) => void }) {
  const [data, setData] = useState<ProvidersResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ provider: ProviderInfo; model: ProviderModel } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(readCollapsed);
  const loadRef = useRef(0);

  const toggleCollapsed = useCallback((id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id); else next.add(id);
      try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...next])); } catch { /* quota: só perde a preferência local */ }
      return next;
    });
  }, []);

  const load = useCallback(async () => {
    const ticket = ++loadRef.current;
    try {
      const value = await api.providers();
      if (loadRef.current === ticket) setData(value);
    } catch (error) {
      if (loadRef.current === ticket) onError(error instanceof Error ? error.message : String(error));
    } finally {
      if (loadRef.current === ticket) setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const containerAction = useCallback(async (provider: ProviderInfo, action: "start" | "stop") => {
    setBusy(provider.id);
    try {
      await api.providerContainerAction({ providerId: provider.id, action });
      // o backend leva alguns segundos para responder HTTP depois do start
      window.setTimeout(() => void load(), action === "start" ? 4_000 : 1_500);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      window.setTimeout(() => setBusy(null), 800);
    }
  }, [load, onError]);

  return <Box className="providers-panel">
    <Box className="management-header">
      <Box>
        <Typography variant="overline">Infraestrutura</Typography>
        <Typography variant="h5">Providers</Typography>
        <Typography variant="body2" color="text.secondary">Provedores de modelo, containers, carga de modelos (VRAM/RAM) e parâmetros de runtime.</Typography>
      </Box>
      <Stack direction="row" spacing={1} alignItems="center">
        {data && !data.docker.available && <Tooltip title="Start/stop desabilitado: o container do console não tem acesso ao /var/run/docker.sock"><Chip size="small" color="warning" variant="outlined" label="Docker indisponível" /></Tooltip>}
        <Button variant="outlined" startIcon={loading ? <CircularProgress size={16} /> : <RefreshRounded />} onClick={() => { setLoading(true); void load(); }} disabled={loading}>Atualizar</Button>
      </Stack>
    </Box>
    {loading && !data && <LinearProgress sx={{ mb: 2 }} />}
    {data && data.providers.length === 0 && <Alert severity="info" sx={{ mb: 2 }}>Nenhum provider encontrado na config do Gateway (models.providers).</Alert>}
    {data && !data.docker.available && <Alert severity="warning" sx={{ mb: 2 }} icon={false}>Controle de containers indisponível ({data.docker.error ?? "socket não montado"}). A tela segue em modo consulta; para habilitar start/stop, recrie o container com a montagem do Docker socket (compose.yaml).</Alert>}
    <Box className="providers-grid">
      {(data?.providers ?? []).slice().sort((a, b) => Number(isProviderActive(b)) - Number(isProviderActive(a)) || a.id.localeCompare(b.id)).map((provider) => <ProviderCard key={provider.id} provider={provider} busy={busy === provider.id} dockerAvailable={Boolean(data?.docker.available)} collapsed={collapsed.has(provider.id)} onToggleCollapsed={() => toggleCollapsed(provider.id)} onAction={containerAction} onEditModel={(model) => setEditing({ provider, model })} />)}
    </Box>
    {editing && <ModelParamsDialog provider={editing.provider} model={editing.model} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); window.setTimeout(() => void load(), 400); }} onError={onError} />}
  </Box>;
}

function ProviderCard({ provider, busy, dockerAvailable, collapsed, onToggleCollapsed, onAction, onEditModel }: {
  provider: ProviderInfo; busy: boolean; dockerAvailable: boolean;
  collapsed: boolean; onToggleCollapsed: () => void;
  onAction: (provider: ProviderInfo, action: "start" | "stop") => void;
  onEditModel: (model: ProviderModel) => void;
}) {
  const container = provider.container;
  const loadedCount = provider.models.filter((model) => model.loaded === true).length;
  const chip = container ? stateChip(container.state) : provider.kind === "cloud" ? { label: "—", color: "default" as const } : { label: provider.reachable ? "online" : "fora do ar", color: provider.reachable ? "success" as const : "error" as const };
  const running = container?.state === "running";
  return <Box className="provider-card">
    <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between" sx={{ mb: 0.6, flexWrap: "wrap", gap: 0.6 }}>
      <Stack direction="row" spacing={1} alignItems="center">
        <StorageRounded fontSize="small" sx={{ opacity: 0.75 }} />
        <Typography variant="subtitle1" sx={{ fontWeight: 750 }}>{provider.id}</Typography>
        {kindChip(provider.kind)}
        <Chip size="small" variant="outlined" color={provider.reachable ? "success" : "default"} label={provider.reachable ? "alcance ok" : "sem resposta"} />
      </Stack>
      <Stack direction="row" spacing={0.8} alignItems="center">
        {container && <Tooltip title={`${container.name}${container.status ? ` — ${container.status}` : ""}`}><Chip size="small" color={chip.color} label={chip.label} /></Tooltip>}
        {!container && provider.kind !== "cloud" && <Chip size="small" color={chip.color} variant="outlined" label={chip.label} />}
        {container && dockerAvailable && <>
          <Button size="small" variant={running ? "outlined" : "contained"} color="primary" startIcon={busy ? <CircularProgress size={14} /> : <PlayArrowRounded />} disabled={busy || running} onClick={() => onAction(provider, "start")}>Iniciar</Button>
          <Button size="small" variant="outlined" color="error" startIcon={busy ? <CircularProgress size={14} /> : <StopCircleRounded />} disabled={busy || !running} onClick={() => onAction(provider, "stop")}>Parar</Button>
        </>}
        <Tooltip title={collapsed ? "Expandir" : "Minimizar"}>
          <IconButton size="small" onClick={onToggleCollapsed} aria-label={collapsed ? `Expandir ${provider.id}` : `Minimizar ${provider.id}`}>
            {collapsed ? <ExpandMoreRounded /> : <ExpandLessRounded />}
          </IconButton>
        </Tooltip>
      </Stack>
    </Stack>
    {collapsed ? <Typography variant="caption" color="text.secondary">
      {provider.models.length} modelo{provider.models.length === 1 ? "" : "s"}{provider.models.length > 0 ? ` · ${loadedCount} carregado${loadedCount === 1 ? "" : "s"}` : ""}
    </Typography> : <>
    <Typography variant="caption" color="text.secondary" sx={{ display: "block", wordBreak: "break-all" }}>
      {provider.api}{provider.baseUrl ? ` · ${provider.baseUrl}` : ""}{container?.image ? ` · ${container.image}` : ""}
    </Typography>
    <Box className="provider-models">
      {provider.models.length === 0 && <Typography variant="caption" color="text.secondary">Nenhum modelo declarado na config deste provider.</Typography>}
      {provider.models.map((model) => <Box className="provider-model" key={model.id}>
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack direction="row" spacing={0.7} alignItems="center" sx={{ flexWrap: "wrap", gap: 0.4 }}>
            <Typography variant="body2" sx={{ fontWeight: 650, wordBreak: "break-all" }}>{model.alias ?? model.id}</Typography>
            {model.alias && <Typography variant="caption" color="text.secondary">{model.id}</Typography>}
          </Stack>
          <Stack direction="row" spacing={0.6} alignItems="center" sx={{ mt: 0.3, flexWrap: "wrap", gap: 0.4 }}>
            {model.loaded === true && <Chip size="small" color="success" variant="outlined" icon={<MemoryRounded />} label="carregado" />}
            {model.loaded === false && <Chip size="small" variant="outlined" label="descarregado" />}
            {model.loaded === null && <Chip size="small" variant="outlined" label="backend não informa" />}
            <Chip size="small" variant="outlined" label={LOCATION_LABEL[model.location]} />
            {model.sizeBytes !== undefined && <Typography variant="caption" color="text.secondary">{formatBytes(model.sizeBytes)}</Typography>}
            {model.contextWindow !== undefined && <Typography variant="caption" color="text.secondary">ctx {Math.round(model.contextWindow / 1024)}k</Typography>}
            {Object.entries(model.params ?? {}).map(([key, value]) => <Chip key={key} size="small" label={`${key}: ${String(value)}`} sx={{ fontSize: 11, height: 20, opacity: 0.85 }} />)}
          </Stack>
          {model.launchArgs && <details className="provider-launch"><summary><Typography variant="caption" color="text.secondary">args de carga do container</Typography></summary><code>{model.launchArgs[0]}</code></details>}
        </Box>
        <Tooltip title="Editar parâmetros de runtime (config do Gateway)"><IconButton size="small" onClick={() => onEditModel(model)} aria-label={`Editar params de ${model.id}`}><EditRounded fontSize="small" /></IconButton></Tooltip>
      </Box>)}
    </Box>
    </>}
  </Box>;
}

function ModelParamsDialog({ provider, model, onClose, onSaved, onError }: {
  provider: ProviderInfo; model: ProviderModel;
  onClose: () => void; onSaved: () => void; onError: (message: string) => void;
}) {
  const modelRef = `${provider.id}/${model.id}`;
  const initial = rowsFromParams(model.params);
  const [rows, setRows] = useState<ParamRow[]>(initial.length > 0 ? initial : [{ key: "", value: "" }]);
  const [saving, setSaving] = useState(false);
  const dirty = JSON.stringify(rows) !== JSON.stringify(initial.length > 0 ? initial : [{ key: "", value: "" }]);

  const save = useCallback(async () => {
    const params: Record<string, string | number | boolean | null> = {};
    for (const row of rows) {
      const key = row.key.trim();
      if (!key) continue;
      if (row.remove) { params[key] = null; continue; }
      if (row.value.trim() === "" && !initial.some((item) => item.key === key)) continue; // linha nova vazia: ignora
      params[key] = parseParamValue(row.value);
    }
    if (Object.keys(params).length === 0) { onClose(); return; }
    setSaving(true);
    try {
      await api.updateModelParams(modelRef, params);
      onSaved();
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
      setSaving(false);
    }
  }, [rows, initial, modelRef, onClose, onSaved, onError]);

  return <Dialog open onClose={saving ? undefined : onClose} maxWidth="sm" fullWidth>
    <DialogTitle>Parâmetros de runtime — {model.alias ?? model.id}</DialogTitle>
    <DialogContent>
      <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 1.4 }}>
        Gravado em <code>agents.defaults.models["{modelRef}"].params</code> na config do Gateway (hot-reload, sem reiniciar). Valores numéricos/booleanos são detectados automaticamente; marque remover para apagar a chave. <strong>Não use para segredos.</strong>
      </Typography>
      <Stack spacing={1}>
        {rows.map((row, index) => <Stack direction="row" spacing={0.8} alignItems="center" key={index}>
          <TextField size="small" placeholder="chave" value={row.key} sx={{ flex: 1 }} onChange={(event) => setRows((current) => current.map((item, i) => i === index ? { ...item, key: event.target.value } : item))} />
          <TextField size="small" placeholder="valor" value={row.value} disabled={Boolean(row.remove)} sx={{ flex: 1.4 }} onChange={(event) => setRows((current) => current.map((item, i) => i === index ? { ...item, value: event.target.value } : item))} />
          <Tooltip title={row.remove ? "Manter chave" : "Remover do config"}>
            <IconButton size="small" color={row.remove ? "primary" : "error"} onClick={() => setRows((current) => current.map((item, i) => i === index ? { ...item, remove: !item.remove } : item))}><DeleteOutlineRounded fontSize="small" /></IconButton>
          </Tooltip>
        </Stack>)}
        <Button size="small" startIcon={<AddRounded />} onClick={() => setRows((current) => [...current, { key: "", value: "" }])} sx={{ alignSelf: "flex-start" }}>Adicionar parâmetro</Button>
      </Stack>
    </DialogContent>
    <DialogActions>
      <Button onClick={onClose} disabled={saving}>Cancelar</Button>
      <Button variant="contained" onClick={() => void save()} disabled={saving || !dirty}>{saving ? <CircularProgress size={18} /> : "Salvar"}</Button>
    </DialogActions>
  </Dialog>;
}

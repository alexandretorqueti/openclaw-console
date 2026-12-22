// Tela de Agendamentos (2026-12-22, pedido do Alexandre): lista os jobs do cron do
// Gateway (BFF /api/cron/* → RPCs cron.*), com pausar/retomar, editar, rodar agora e
// excluir. Os rows chegam "loose" de propósito — o contrato do cron vive no OpenClaw e
// muda com ele; por isso a extração defensiva em asRow (as ENTRADAS seguem estritas).
import { useCallback, useEffect, useRef, useState } from "react";
import { AddRounded, DeleteOutlineRounded, EditRounded, PlayArrowRounded, RefreshRounded } from "@mui/icons-material";
import {
  Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
  IconButton, LinearProgress, MenuItem, Select, Stack, Switch, TextField, Tooltip, Typography,
} from "@mui/material";
import { api } from "./api";
import type { ApiAgent } from "./api";
import type { CronJobCreateRequest, CronJobPatchRequest, CronScheduleInput } from "@alexandretorqueti/openclaw-console-contracts";

const REFRESH_MS = 30_000;

type CronRow = {
  id: string; name: string; description: string; enabled: boolean;
  scheduleKind: string; expr: string; tz: string; everyMs: number | null; atMs: number | null;
  payloadKind: string; text: string; message: string;
  sessionTarget: string; agentId: string;
  nextRunAtMs: number | null; lastRunAtMs: number | null; lastRunStatus: string; lastRunError: string;
};

type CronForm = {
  mode: "create" | "edit"; id: string; name: string; description: string;
  kind: "cron" | "every" | "at" | "on-exit"; expr: string; tz: string;
  everyValue: string; everyUnit: "minutes" | "hours" | "days"; atLocal: string;
  payloadKind: "systemEvent" | "agentTurn" | "outro"; text: string; message: string;
  agentId: string; enabled: boolean;
};

function rec(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function str(value: unknown): string { return typeof value === "string" ? value : ""; }
function num(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) ? value : null; }
function bool(value: unknown, fallback = false): boolean { return typeof value === "boolean" ? value : fallback; }

/** Row do cron.list (read-view achata state: nextRunAtMs, lastRunStatus, lastRunError…). */
function asRow(raw: unknown): CronRow | null {
  const job = rec(raw);
  const id = str(job.id);
  if (!id) return null;
  const schedule = rec(job.schedule);
  const payload = rec(job.payload);
  const atParsed = typeof schedule.at === "string" ? Date.parse(schedule.at) : NaN;
  return {
    id,
    name: str(job.name) || id,
    description: str(job.description),
    enabled: bool(job.enabled, true),
    scheduleKind: str(schedule.kind),
    expr: str(schedule.expr),
    tz: str(schedule.tz),
    everyMs: num(schedule.everyMs),
    atMs: Number.isFinite(atParsed) ? atParsed : null,
    payloadKind: str(payload.kind),
    text: str(payload.text),
    message: str(payload.message),
    sessionTarget: str(job.sessionTarget),
    agentId: str(job.agentId),
    nextRunAtMs: num(job.nextRunAtMs),
    lastRunAtMs: num(job.lastRunAtMs),
    lastRunStatus: str(job.lastRunStatus),
    lastRunError: str(job.lastRunError),
  };
}

function fmtEvery(ms: number | null): string {
  if (!ms || ms <= 0) return "a cada —";
  if (ms % 86_400_000 === 0) return `a cada ${ms / 86_400_000}d`;
  if (ms % 3_600_000 === 0) return `a cada ${ms / 3_600_000}h`;
  return `a cada ${Math.max(1, Math.round(ms / 60_000))}min`;
}
function scheduleLabel(row: CronRow): string {
  if (row.scheduleKind === "every") return fmtEvery(row.everyMs);
  if (row.scheduleKind === "cron") return row.expr ? `${row.expr}${row.tz ? ` · ${row.tz}` : ""}` : "cron —";
  if (row.scheduleKind === "at") return row.atMs ? `às ${new Date(row.atMs).toLocaleString("pt-BR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}` : "data única";
  return row.scheduleKind || "—";
}
function targetLabel(row: CronRow): string {
  if (row.sessionTarget === "main") return "sessão principal";
  if (row.sessionTarget === "isolated") return "isolada";
  if (row.sessionTarget === "current") return "sessão atual";
  if (row.sessionTarget.startsWith("session:")) return row.sessionTarget.slice(0, 26);
  return row.sessionTarget || "—";
}
function fmtFut(ms: number | null): string {
  if (ms === null) return "—";
  const delta = ms - Date.now();
  if (delta < 0) return "atrasado";
  const min = Math.round(delta / 60_000);
  if (min < 60) return `em ${min}min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `em ${h}h`;
  return `em ${Math.round(h / 24)}d`;
}
function fmtAgo(ms: number | null): string {
  if (ms === null) return "";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 5) return "agora";
  if (s < 60) return `${s}s atrás`;
  if (s < 3600) return `${Math.round(s / 60)}min atrás`;
  if (s < 86_400) return `${Math.round(s / 3600)}h atrás`;
  return `${Math.round(s / 86_400)}d atrás`;
}
const STATUS_LABEL: Record<string, string> = { ok: "ok", error: "erro", skipped: "pulou", unknown: "?" };
const STATUS_COLOR: Record<string, "success" | "error" | "warning" | "default"> = { ok: "success", error: "error", skipped: "warning", unknown: "default" };

function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const emptyForm = (): CronForm => ({
  mode: "create", id: "", name: "", description: "",
  kind: "cron", expr: "", tz: "America/Sao_Paulo",
  everyValue: "60", everyUnit: "minutes", atLocal: "",
  payloadKind: "systemEvent", text: "", message: "", agentId: "", enabled: true,
});
function formFromRow(row: CronRow): CronForm {
  const everyMs = row.everyMs ?? 0;
  const unit: CronForm["everyUnit"] = everyMs % 86_400_000 === 0 ? "days" : everyMs % 3_600_000 === 0 ? "hours" : "minutes";
  const divisor = unit === "days" ? 86_400_000 : unit === "hours" ? 3_600_000 : 60_000;
  return {
    mode: "edit", id: row.id, name: row.name, description: row.description,
    kind: row.scheduleKind === "every" || row.scheduleKind === "at" || row.scheduleKind === "on-exit" ? row.scheduleKind as CronForm["kind"] : "cron",
    expr: row.expr, tz: row.tz,
    everyValue: everyMs ? String(Math.max(1, Math.round(everyMs / divisor))) : "60", everyUnit: unit,
    atLocal: row.atMs ? toLocalInput(row.atMs) : "",
    payloadKind: row.payloadKind === "agentTurn" ? "agentTurn" : row.payloadKind === "systemEvent" ? "systemEvent" : "outro",
    text: row.text, message: row.message, agentId: row.agentId, enabled: row.enabled,
  };
}
function buildSchedule(form: CronForm): { schedule?: CronScheduleInput; error?: string } {
  if (form.kind === "cron") {
    const expr = form.expr.trim();
    if (!expr) return { error: "informe a expressão cron (5 campos, ex.: 0 8 * * 1-5)" };
    return { schedule: { kind: "cron", expr, ...(form.tz.trim() ? { tz: form.tz.trim() } : {}) } };
  }
  if (form.kind === "every") {
    const value = Number(form.everyValue);
    if (!Number.isFinite(value) || value <= 0) return { error: "informe um intervalo maior que zero" };
    const mult = form.everyUnit === "minutes" ? 60_000 : form.everyUnit === "hours" ? 3_600_000 : 86_400_000;
    return { schedule: { kind: "every", everyMs: Math.round(value * mult) } };
  }
  if (form.kind === "at") {
    const atMs = form.atLocal ? Date.parse(form.atLocal) : NaN;
    if (!Number.isFinite(atMs)) return { error: "escolha data e hora" };
    if (form.mode === "create" && atMs < Date.now() - 60_000) return { error: "a data precisa ser futura" };
    return { schedule: { kind: "at", at: new Date(atMs).toISOString() } };
  }
  return {}; // on-exit: schedule gerenciado por quem criou o job (watcher do Gateway)
}

export function CronPanel({ agents, onError }: { agents: ApiAgent[]; onError: (message: string) => void }) {
  const [rows, setRows] = useState<CronRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<CronForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyRun, setBusyRun] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<CronRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const ticketRef = useRef(0);

  const load = useCallback(async () => {
    const ticket = ++ticketRef.current;
    try {
      const result = await api.cronList();
      if (ticket !== ticketRef.current) return;
      setRows(result.jobs.map(asRow).filter((row): row is CronRow => row !== null));
      setLoadError(null);
    } catch (error) {
      if (ticket === ticketRef.current) setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (ticket === ticketRef.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const set = <K extends keyof CronForm>(key: K, value: CronForm[K]) => setForm((current) => current ? { ...current, [key]: value } : current);

  const toggleEnabled = async (row: CronRow, enabled: boolean) => {
    setRows((current) => current.map((item) => item.id === row.id ? { ...item, enabled } : item)); // otimista: switch responde na hora
    try { await api.cronUpdate(row.id, { enabled }); }
    catch (error) {
      setRows((current) => current.map((item) => item.id === row.id ? { ...item, enabled: row.enabled } : item));
      onError(error instanceof Error ? error.message : String(error));
    }
  };
  const runNow = async (row: CronRow) => {
    setBusyRun(row.id);
    try { await api.cronRunNow(row.id); window.setTimeout(() => void load(), 2_500); } // o run é enfileirado; recarrega p/ pegar o resultado
    catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setBusyRun(null); }
  };
  const save = async () => {
    if (!form) return;
    const name = form.name.trim();
    if (!name) { setFormError("dê um nome ao agendamento"); return; }
    const built = buildSchedule(form);
    if (form.mode === "create" && !built.schedule) { setFormError(built.error ?? "agendamento inválido"); return; }
    if (form.mode === "edit" && !built.schedule && built.error) { setFormError(built.error); return; }
    if (form.payloadKind === "systemEvent" && !form.text.trim()) { setFormError("escreva o texto do evento"); return; }
    if (form.payloadKind === "agentTurn" && !form.message.trim()) { setFormError("escreva a mensagem para o agente"); return; }
    setSaving(true); setFormError(null);
    try {
      if (form.mode === "create") {
        const input: CronJobCreateRequest = {
          name,
          description: form.description.trim() || null,
          enabled: true,
          agentId: form.payloadKind === "agentTurn" && form.agentId ? form.agentId : null,
          schedule: built.schedule as CronScheduleInput,
          payloadKind: form.payloadKind as "systemEvent" | "agentTurn",
          ...(form.payloadKind === "systemEvent" ? { text: form.text } : { message: form.message }),
        };
        await api.cronCreate(input);
      } else {
        const patch: CronJobPatchRequest["patch"] = {
          name,
          description: form.description.trim() || null,
          enabled: form.enabled,
          ...(built.schedule ? { schedule: built.schedule } : {}),
          ...(form.payloadKind === "systemEvent" ? { text: form.text } : form.payloadKind === "agentTurn" ? { message: form.message } : {}),
        };
        await api.cronUpdate(form.id, patch);
      }
      setForm(null);
      void load();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally { setSaving(false); }
  };
  const confirmDelete = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try { await api.cronRemove(pendingDelete.id); setPendingDelete(null); void load(); }
    catch (error) { onError(error instanceof Error ? error.message : String(error)); }
    finally { setDeleting(false); }
  };

  return <Box className="providers-panel">
    <Box className="management-header">
      <Box>
        <Typography variant="h5">Agendamentos</Typography>
        <Typography variant="body2" sx={{ opacity: .72 }}>Jobs do cron do Gateway — o que roda sozinho, na hora certa.</Typography>
      </Box>
      <Stack direction="row" spacing={1} alignItems="center">
        <Tooltip title="Recarregar"><IconButton onClick={() => void load()} aria-label="Recarregar agendamentos"><RefreshRounded /></IconButton></Tooltip>
        <Button variant="contained" startIcon={<AddRounded />} onClick={() => { setFormError(null); setForm(emptyForm()); }}>Novo agendamento</Button>
      </Stack>
    </Box>
    {loading && <LinearProgress sx={{ mb: 2, borderRadius: 1 }} />}
    {loadError && <Alert severity="error" sx={{ mb: 2 }} onClose={() => setLoadError(null)}>{loadError}</Alert>}
    {!loading && rows.length === 0 && <Box className="cron-row"><Typography variant="body2" sx={{ opacity: .72 }}>Nenhum agendamento no Gateway ainda. Crie um em “Novo agendamento” — ou peça a um agente para agendar com a ferramenta cron.</Typography></Box>}
    <Stack spacing={1.25}>
      {rows.map((row) => {
        const preview = row.description || (row.payloadKind === "systemEvent" ? row.text : row.message);
        return <Box key={row.id} className={`cron-row${row.enabled ? "" : " paused"}`}>
          <Box className="cron-row-main">
            <Stack direction="row" spacing={1} alignItems="center" sx={{ minWidth: 0 }}>
              <Typography className="cron-row-title">{row.name}</Typography>
              <Chip size="small" label={row.payloadKind === "systemEvent" ? "evento de sistema" : row.payloadKind === "agentTurn" ? "turno de agente" : row.payloadKind || "?"} />
              <Chip size="small" label={scheduleLabel(row)} />
              <Chip size="small" variant="outlined" label={targetLabel(row)} />
              {row.agentId && <Chip size="small" variant="outlined" label={`@${row.agentId}`} />}
            </Stack>
            {preview && <Typography className="cron-row-desc" title={preview}>{preview}</Typography>}
            <Box className="cron-row-meta">
              <span>próxima: {row.enabled ? fmtFut(row.nextRunAtMs) : "pausado"}</span>
              {row.lastRunStatus && (
                <Tooltip title={row.lastRunError || undefined}>
                  <Chip size="small" variant="outlined" color={STATUS_COLOR[row.lastRunStatus] ?? "default"}
                    label={`última: ${STATUS_LABEL[row.lastRunStatus] ?? row.lastRunStatus}${row.lastRunAtMs ? ` · ${fmtAgo(row.lastRunAtMs)}` : ""}`} />
                </Tooltip>
              )}
            </Box>
          </Box>
          <Tooltip title={row.enabled ? "Pausar" : "Retomar"}>
            <Switch size="small" checked={row.enabled} onChange={(event) => void toggleEnabled(row, event.target.checked)} inputProps={{ "aria-label": `Pausar/retomar ${row.name}` }} />
          </Tooltip>
          <Tooltip title="Rodar agora"><IconButton size="small" onClick={() => void runNow(row)} disabled={busyRun === row.id} aria-label={`Rodar ${row.name} agora`}>{busyRun === row.id ? <CircularProgress size={16} /> : <PlayArrowRounded />}</IconButton></Tooltip>
          <Tooltip title="Editar"><IconButton size="small" onClick={() => { setFormError(null); setForm(formFromRow(row)); }} aria-label={`Editar ${row.name}`}><EditRounded /></IconButton></Tooltip>
          <Tooltip title="Excluir"><IconButton size="small" color="error" onClick={() => setPendingDelete(row)} aria-label={`Excluir ${row.name}`}><DeleteOutlineRounded /></IconButton></Tooltip>
        </Box>;
      })}
    </Stack>

    <Dialog open={Boolean(form)} onClose={() => setForm(null)} maxWidth="sm" fullWidth>
      <DialogTitle>{form?.mode === "edit" ? "Editar agendamento" : "Novo agendamento"}</DialogTitle>
      {form && <DialogContent>
        <Stack spacing={2.2} sx={{ mt: .5 }}>
          {formError && <Alert severity="error">{formError}</Alert>}
          <TextField label="Nome" value={form.name} onChange={(event) => set("name", event.target.value)} fullWidth inputProps={{ maxLength: 120 }} />
          <TextField label="Descrição (opcional)" value={form.description} onChange={(event) => set("description", event.target.value)} fullWidth inputProps={{ maxLength: 240 }} />
          <Box>
            <Typography variant="overline" sx={{ opacity: .72 }}>Quando</Typography>
            {form.kind === "on-exit"
              ? <Chip size="small" label="dispara quando o watcher do Gateway encerrar (criado por agente)" />
              : <Stack direction="row" spacing={1} alignItems="center" sx={{ flexWrap: "wrap", rowGap: 1 }}>
                <Select size="small" value={form.kind} onChange={(event) => set("kind", event.target.value as CronForm["kind"])} sx={{ minWidth: 175 }}>
                  <MenuItem value="cron">expressão cron</MenuItem>
                  <MenuItem value="every">a cada intervalo</MenuItem>
                  <MenuItem value="at">uma vez, em</MenuItem>
                </Select>
                {form.kind === "cron" && <>
                  <TextField size="small" label="expressão (5 campos)" placeholder="0 8 * * 1-5" value={form.expr} onChange={(event) => set("expr", event.target.value)} sx={{ flex: 1, minWidth: 190 }} inputProps={{ maxLength: 80 }} />
                  <TextField size="small" label="fuso (opcional)" placeholder="America/Sao_Paulo" value={form.tz} onChange={(event) => set("tz", event.target.value)} sx={{ width: 195 }} />
                </>}
                {form.kind === "every" && <>
                  <TextField size="small" type="number" label="a cada" value={form.everyValue} onChange={(event) => set("everyValue", event.target.value)} inputProps={{ min: 1 }} sx={{ width: 110 }} />
                  <Select size="small" value={form.everyUnit} onChange={(event) => set("everyUnit", event.target.value as CronForm["everyUnit"])} sx={{ minWidth: 120 }}>
                    <MenuItem value="minutes">minutos</MenuItem>
                    <MenuItem value="hours">horas</MenuItem>
                    <MenuItem value="days">dias</MenuItem>
                  </Select>
                </>}
                {form.kind === "at" && <TextField size="small" type="datetime-local" label="data e hora" value={form.atLocal} onChange={(event) => set("atLocal", event.target.value)} sx={{ flex: 1, minWidth: 230 }} InputLabelProps={{ shrink: true }} />}
              </Stack>}
          </Box>
          <Box>
            <Typography variant="overline" sx={{ opacity: .72 }}>O que executa</Typography>
            {form.mode === "create"
              ? <Select size="small" value={form.payloadKind} onChange={(event) => set("payloadKind", event.target.value as CronForm["payloadKind"])} sx={{ minWidth: 300, mb: 1 }}>
                <MenuItem value="systemEvent">evento de sistema — sessão principal</MenuItem>
                <MenuItem value="agentTurn">turno de agente — sessão isolada</MenuItem>
              </Select>
              : form.payloadKind === "outro"
                ? <Alert severity="info" sx={{ mb: 1 }}>Este job usa um payload especial (comando); o texto dele não é editável aqui — nome, agenda e ativação continuam.</Alert>
                : <Chip size="small" sx={{ mb: 1 }} label={form.payloadKind === "systemEvent" ? "evento de sistema — injeta o texto na sessão principal" : "turno de agente — entrega a mensagem e roda"} />}
            {form.payloadKind === "systemEvent" && <TextField label="Texto do evento" multiline minRows={2} maxRows={8} value={form.text} onChange={(event) => set("text", event.target.value)} fullWidth helperText="Injetado como evento na sessão principal do agente." />}
            {form.payloadKind === "agentTurn" && <>
              <TextField label="Mensagem para o agente" multiline minRows={2} maxRows={8} value={form.message} onChange={(event) => set("message", event.target.value)} fullWidth helperText="O agente roda um turno com esta mensagem." />
              {form.mode === "create" && <Select size="small" displayEmpty value={form.agentId} onChange={(event) => set("agentId", event.target.value)} sx={{ mt: 1, minWidth: 280 }}>
                <MenuItem value="">agente padrão do Gateway</MenuItem>
                {agents.map((agent) => <MenuItem key={agent.id} value={agent.id}>{agent.name || agent.id}</MenuItem>)}
              </Select>}
            </>}
          </Box>
          {form.mode === "edit" && <Stack direction="row" spacing={1} alignItems="center">
            <Switch size="small" checked={form.enabled} onChange={(event) => set("enabled", event.target.checked)} />
            <Typography variant="body2">Ativo</Typography>
          </Stack>}
        </Stack>
      </DialogContent>}
      <DialogActions>
        <Button onClick={() => setForm(null)} disabled={saving}>Cancelar</Button>
        <Button variant="contained" onClick={() => void save()} disabled={saving}>
          {saving ? <CircularProgress size={16} sx={{ mr: 1 }} /> : null}Salvar
        </Button>
      </DialogActions>
    </Dialog>

    <Dialog open={Boolean(pendingDelete)} onClose={() => setPendingDelete(null)}>
      <DialogTitle>Excluir agendamento?</DialogTitle>
      <DialogContent><Typography variant="body2">{pendingDelete ? `“${pendingDelete.name}” deixará de rodar. Não há como desfazer.` : ""}</Typography></DialogContent>
      <DialogActions>
        <Button onClick={() => setPendingDelete(null)} disabled={deleting}>Cancelar</Button>
        <Button color="error" variant="contained" onClick={() => void confirmDelete()} disabled={deleting}>{deleting ? "Excluindo…" : "Excluir"}</Button>
      </DialogActions>
    </Dialog>
  </Box>;
}

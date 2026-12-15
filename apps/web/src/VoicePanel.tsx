// Tela "Voz" (configurações): escolhe motor (Phonon pt-BR / Chatterbox), voz do
// catálogo, velocidade de leitura e — no Chatterbox — seed/idioma. Salvar
// persiste em localStorage e vale imediatamente para toda fala do console
// (respostas, vigia, botão de cada mensagem). Amostra antes de salvar.
// (2026-12-06, pedido do Alexandre)
import { useEffect, useMemo, useState } from "react";
import { Alert, Box, Button, Chip, CircularProgress, Divider, FormControlLabel, IconButton, MenuItem, Slider, Stack, Switch, TextField, Tooltip, Typography } from "@mui/material";
import { AddRounded, DeleteOutlineRounded, PlayArrowRounded, RestartAltRounded, SaveRounded, StopRounded } from "@mui/icons-material";
import { api } from "./api";
import { defaultTtsConfig, engineDefaultVoice, getTtsConfig, saveTtsConfig, type TtsConfig, type TtsEngine } from "./ttsConfig";
import { defaultPresenceConfig, getPresenceConfig, isValidPresencePattern, matchWakeCustom, matchesPresenceUtterance, savePresenceConfig, type PresenceConfig } from "./presenceConfig";
import { playVoiceBeep } from "./dictation";
import { startWaitingMusic, stopWaitingMusic } from "./waitingMusic";

const SPEED_MARKS = [{ value: 0.5, label: "0,5×" }, { value: 1, label: "1×" }, { value: 1.5, label: "1,5×" }, { value: 2, label: "2×" }];
const SAMPLE_TEXT = "Oi! Aqui fala a voz que você escolheu. Se ficou boa, é só salvar que o console inteiro passa a ler assim.";

/** Editor de lista (regex de presença / frases de chamada): linhas editáveis, alta, inválida em vermelho. */
function StringListEditor({ items, onChange, placeholder, mono, validate }: {
  items: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  mono?: boolean;
  validate?: (value: string) => boolean;
}) {
  return <Stack spacing={.75} sx={{ maxWidth: 560 }}>
    {items.map((item, index) => {
      const bad = Boolean(validate) && item.trim() !== "" && !validate!(item);
      return <Stack key={index} direction="row" spacing={1} alignItems="center">
        <TextField size="small" fullWidth value={item} placeholder={placeholder} error={bad}
          onChange={(event) => onChange(items.map((v, i) => (i === index ? event.target.value : v)))}
          InputProps={{ sx: mono ? { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 13 } : undefined }}
          helperText={bad ? "regex inválida — não compila" : undefined} />
        <IconButton size="small" onClick={() => onChange(items.filter((_, i) => i !== index))} aria-label="remover linha"><DeleteOutlineRounded fontSize="small" /></IconButton>
      </Stack>;
    })}
    <Button size="small" variant="outlined" startIcon={<AddRounded />} sx={{ alignSelf: "flex-start" }} onClick={() => onChange([...items, ""])}>adicionar</Button>
  </Stack>;
}

export function VoicePanel() {
  const [draft, setDraft] = useState<TtsConfig>(getTtsConfig);
  const [voices, setVoices] = useState<{ id: string; label: string }[]>([]);
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [voicesError, setVoicesError] = useState("");
  const [justSaved, setJustSaved] = useState(false);
  // Presença (2026-12-14): lista de regex de resposta + frases de chamada, editável aqui.
  const [presence, setPresence] = useState<PresenceConfig>(getPresenceConfig);
  const [presenceTest, setPresenceTest] = useState("");
  const [presenceSaved, setPresenceSaved] = useState(false);
  const presenceDirty = useMemo(() => JSON.stringify(presence) !== JSON.stringify(getPresenceConfig()), [presence]);
  const presenceInvalid = presence.patterns.some((p) => p.trim() !== "" && !isValidPresencePattern(p));
  const [samplePhase, setSamplePhase] = useState<"idle" | "loading" | "playing">("idle");
  const [sampleError, setSampleError] = useState("");

  const applied = getTtsConfig();
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(applied), [draft, applied]);
  const valid = Boolean(draft.voice.trim());

  useEffect(() => {
    let stopped = false;
    setVoicesLoading(true);
    setVoicesError("");
    api.ttsVoices(draft.engine)
      .then((result) => { if (!stopped) setVoices(result.voices); })
      .catch((error: unknown) => { if (!stopped) { setVoices([]); setVoicesError(error instanceof Error ? error.message : "catálogo indisponível"); } })
      .finally(() => { if (!stopped) setVoicesLoading(false); });
    return () => { stopped = true; };
  }, [draft.engine]);

  const set = (patch: Partial<TtsConfig>) => { setDraft((current) => ({ ...current, ...patch })); setJustSaved(false); };

  const changeEngine = (engine: TtsEngine) => {
    setDraft((current) => current.engine === engine ? current : ({
      ...current,
      engine,
      voice: engineDefaultVoice(engine), // troque no catálogo depois se quiser outra
      ...(engine === "phonon" ? { seed: undefined, language: undefined } : {}),
    }));
    setJustSaved(false);
  };

  const playSample = async () => {
    setSampleError("");
    setSamplePhase("loading");
    try {
      const blob = await api.speechAudio(SAMPLE_TEXT, {
        engine: draft.engine,
        voice: draft.voice.trim(),
        ...(draft.seed !== undefined ? { seed: draft.seed } : {}),
        ...(draft.language ? { language: draft.language } : {}),
      });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audio.playbackRate = draft.speed;
      setSamplePhase("playing");
      const release = () => { URL.revokeObjectURL(url); setSamplePhase("idle"); };
      audio.onended = release;
      audio.onerror = () => { release(); setSampleError("O áudio chegou mas não tocou (formato?) — tente outra voz."); };
      (window as Window & { __ttsSample?: HTMLAudioElement }).__ttsSample = audio;
      await audio.play();
    } catch (error: unknown) {
      setSamplePhase("idle");
      setSampleError(error instanceof Error ? error.message : "A amostra falhou — o motor de voz pode estar ocupado.");
    }
  };

  const stopSample = () => {
    const audio = (window as Window & { __ttsSample?: HTMLAudioElement }).__ttsSample;
    if (audio) { audio.pause(); }
    setSamplePhase("idle");
  };

  return <Box sx={{ maxWidth: { md: 1100 } }}>
    <Typography variant="h5" sx={{ fontWeight: 700, mb: .5 }}>Voz — leitura em áudio</Typography>
    <Typography sx={{ color: "text.secondary", mb: 1.5 }}>
      Vale para tudo que o console fala: respostas no chat, botão de ouvir de cada mensagem e vigia.{" "}
      {applied.engine === "chatterbox"
        ? <Chip size="small" color="primary" label={`Chatterbox · ${applied.voice} · ${applied.speed}×`} sx={{ verticalAlign: "middle" }} />
        : <Chip size="small" label={`Phonon · ${applied.voice} · ${applied.speed}×`} sx={{ verticalAlign: "middle" }} />}
    </Typography>
    <Stack spacing={2.5} sx={{ mt: 2 }}>
      <Box>
        <Typography sx={{ fontWeight: 600, mb: 1 }}>Motor de voz</Typography>
        <Stack direction="row" spacing={1}>
          <Button variant={draft.engine === "phonon" ? "contained" : "outlined"} onClick={() => changeEngine("phonon")}>Phonon (pt-BR)</Button>
          <Button variant={draft.engine === "chatterbox" ? "contained" : "outlined"} onClick={() => changeEngine("chatterbox")}>Chatterbox</Button>
        </Stack>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mt: .5 }}>
          Phonon: catálogo em português, padrão do sistema. Chatterbox: mais vozes e parâmetros (seed fixa a entonação).
        </Typography>
      </Box>
      <Box>
        <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 1 }}>
          <Typography sx={{ fontWeight: 600 }}>Voz</Typography>
          {voicesLoading && <CircularProgress size={14} />}
          {voicesError && <Chip size="small" color="error" label={voicesError} />}
        </Stack>
        {voices.length > 0 ? (
          <TextField select size="small" label="Voz" value={draft.voice} onChange={(event) => set({ voice: event.target.value })} sx={{ maxWidth: 380 }}>
            {!voices.some((v) => v.id === draft.voice) && <MenuItem value={draft.voice}>{draft.voice} (atual)</MenuItem>}
            {voices.map((v) => <MenuItem key={v.id} value={v.id}>{v.label}</MenuItem>)}
          </TextField>
        ) : (
          <TextField size="small" label="Nome da voz" value={draft.voice} onChange={(event) => set({ voice: event.target.value })} sx={{ maxWidth: 380 }}
            helperText={voicesLoading ? "carregando catálogo..." : "digite o nome exato da voz no servidor"} />
        )}
      </Box>
      <Box sx={{ maxWidth: 420 }}>
        <Typography sx={{ fontWeight: 600, mb: .5 }}>Velocidade — {draft.speed.toFixed(2).replace(".", ",")}×</Typography>
        <Slider value={draft.speed} min={0.5} max={2} step={0.05} marks={SPEED_MARKS} valueLabelDisplay="auto"
          valueLabelFormat={(value) => `${value.toFixed(2).replace(".", ",")}×`} onChange={(_event, value) => set({ speed: typeof value === "number" ? value : 1 })} />
      </Box>
      <Box sx={{ maxWidth: 420 }}>
        <Typography sx={{ fontWeight: 600, mb: .5 }}>Volume dos avisos sonoros — {Math.round(draft.alertVolume * 100)}%</Typography>
        <Slider value={draft.alertVolume} min={0.05} max={0.6} step={0.01} valueLabelDisplay="auto"
          valueLabelFormat={(value) => `${Math.round(value * 100)}%`} onChange={(_event, value) => set({ alertVolume: typeof value === "number" ? value : 0.18 })} />
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block" }}>
          bipes do microfone: gatilho, &quot;pode falar&quot;, esperando OK, enviado, resposta chegou, recusa e erro.
        </Typography>
      </Box>
      <Button size="small" variant="outlined" sx={{ alignSelf: "flex-start", mb: 1 }} onClick={() => {
        // Demo de calibração (11:37): toca a sequência completa de avisos e depois
        // ~10s da trilha de espera — ajusta o slider de ouvido, sem depender do mic.
        const seq = ["wake", "await", "sent", "arrived", "reject", "error"] as const;
        seq.forEach((kind, i) => window.setTimeout(() => playVoiceBeep(kind), i * 900));
        window.setTimeout(() => startWaitingMusic(true), seq.length * 900);
        window.setTimeout(() => stopWaitingMusic(), seq.length * 900 + 10_000);
      }}>Ouvir avisos + trilha</Button>
      <FormControlLabel sx={{ maxWidth: 520 }} control={<Switch checked={draft.waitingMusic} onChange={(event) => set({ waitingMusic: event.target.checked })} />}
        label={<Typography variant="body2">Trilha suave enquanto o agente processa (pausa quando a voz fala)</Typography>} />
      {draft.engine === "chatterbox" && <Stack direction={{ xs: "column", md: "row" }} spacing={2}>
        <TextField size="small" type="number" label="Seed (entonação fixa)" placeholder="aleatório" sx={{ maxWidth: 220 }}
          value={draft.seed ?? ""} onChange={(event) => {
            const raw = event.target.value;
            set(raw === "" ? { seed: undefined } : { seed: Math.max(0, Math.floor(Number(raw)) || 0) });
          }} helperText="mesma seed = mesma entonação do teste" />
        <TextField select size="small" label="Idioma" sx={{ maxWidth: 160 }} value={draft.language ?? ""} onChange={(event) => set({ language: event.target.value || undefined })}>
          <MenuItem value="">auto</MenuItem>
          <MenuItem value="pt">pt</MenuItem>
          <MenuItem value="en">en</MenuItem>
          <MenuItem value="es">es</MenuItem>
        </TextField>
      </Stack>}
      <Divider />
      <Box>
        <Typography sx={{ fontWeight: 600, mb: .5 }}>Presença — o que libera a leitura automática</Typography>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1 }}>
          Quando o console termina de processar e quer ler sozinho, ele confere sua cara na câmera. Se você não está,
          chama a cada 5 min e aguarda. Cada regex abaixo é comparada com a fala <b>inteira</b> já normalizada
          (minúscula, sem acento/pontuação) — o console ancora ^...$ sozinho, então escreva só o miolo, ex.: <code>cheg(ei|ou)</code>.
        </Typography>
        <StringListEditor
          items={presence.patterns}
          mono
          validate={isValidPresencePattern}
          placeholder="ex.: cheg(uei|ou)|voltei"
          onChange={(patterns) => { setPresence((c) => ({ ...c, patterns })); setPresenceSaved(false); }}
        />
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1.5 }}>
          <TextField size="small" label="testar uma fala" value={presenceTest} onChange={(event) => setPresenceTest(event.target.value)} sx={{ maxWidth: 320 }} placeholder="ex.: tô aqui" />
          {presenceTest.trim() !== "" && (presenceInvalid
            ? <Chip size="small" color="error" label="corrija as regex em vermelho" />
            : <>
                <Chip size="small" color={matchesPresenceUtterance(presenceTest, presence.patterns) ? "success" : "default"}
                  label={matchesPresenceUtterance(presenceTest, presence.patterns) ? "casa — libera a leitura" : "não casa — vira ditado"} />
                {matchWakeCustom(presenceTest, presence.wake) !== null && <Chip size="small" color="primary" label="acorda o microfone (wake cadastrado)" />}
              </>)}
        </Stack>
        <Typography sx={{ fontWeight: 600, mt: 2, mb: .5 }}>Gatilhos de wake — outras formas de acordar o microfone</Typography>
        <Typography variant="caption" sx={{ color: "text.secondary", display: "block", mb: 1 }}>
          Os nativos (&quot;fala comigo, Jarbas&quot; e &quot;ei console&quot;, com tolerância a garbo) sempre valem — aqui você cadastra <b>novos</b> gatilhos.
          Cada regex casa no <b>começo</b> da fala normalizada e o que vier depois vira ditado: &quot;abre o jarbas escreve isso&quot; acorda e dita &quot;escreve isso&quot;.
        </Typography>
        <StringListEditor
          items={presence.wake}
          mono
          validate={isValidPresencePattern}
          placeholder="ex.: abre o jarbas|acorda jarbas|oi console"
          onChange={(wake) => { setPresence((c) => ({ ...c, wake })); setPresenceSaved(false); }}
        />
        <Typography sx={{ fontWeight: 600, mt: 2, mb: .5 }}>Frases de chamada</Typography>
        <StringListEditor
          items={presence.calls}
          placeholder="ex.: Alexandre, tô te esperando."
          onChange={(calls) => { setPresence((c) => ({ ...c, calls })); setPresenceSaved(false); }}
        />
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mt: 1.5 }}>
          <Button size="small" variant="contained" startIcon={<SaveRounded />} disabled={!presenceDirty || presenceInvalid} onClick={() => { savePresenceConfig(presence); setPresenceSaved(true); }}>Salvar presença</Button>
          <Button size="small" disabled={!presenceDirty} onClick={() => { setPresence(getPresenceConfig()); setPresenceSaved(false); }}>Cancelar</Button>
          <Button size="small" startIcon={<RestartAltRounded />} onClick={() => { setPresence(defaultPresenceConfig()); setPresenceSaved(false); }}>padrão</Button>
          {presenceSaved && !presenceDirty && <Chip color="success" size="small" label="salvo — vale na próxima espera" />}
          {presenceInvalid && <Chip color="error" size="small" label="tem regex inválida na lista" />}
        </Stack>
      </Box>
      <Divider />
      <Stack direction="row" spacing={1} alignItems="center">
        <Tooltip title="Fala a amostra já com a voz/velocidade escolhidas (não espera salvar)">
          <Button startIcon={samplePhase === "playing" ? <StopRounded /> : <PlayArrowRounded />}
            disabled={samplePhase === "loading" || !valid}
            onClick={() => (samplePhase === "playing" ? stopSample() : void playSample())}>
            {samplePhase === "loading" ? "gerando..." : samplePhase === "playing" ? "parar amostra" : "ouvir amostra"}
          </Button>
        </Tooltip>
        {samplePhase === "loading" && <CircularProgress size={16} />}
        {sampleError && <Chip color="error" size="small" label={sampleError} />}
      </Stack>
      <Stack direction="row" spacing={1} alignItems="center">
        <Button variant="contained" startIcon={<SaveRounded />} disabled={!dirty || !valid} onClick={() => { saveTtsConfig(draft); setJustSaved(true); }}>Salvar</Button>
        <Button disabled={!dirty} onClick={() => { setDraft(getTtsConfig()); setJustSaved(false); }}>Cancelar</Button>
        <Button startIcon={<RestartAltRounded />} onClick={() => { setDraft(defaultTtsConfig()); setJustSaved(false); }}>padrão</Button>
        {justSaved && !dirty && <Chip color="success" size="small" label="salvo — vale a partir da próxima fala" />}
        {!valid && <Chip color="warning" size="small" label="o nome da voz não pode ficar vazio" />}
      </Stack>
    </Stack>
  </Box>;
}

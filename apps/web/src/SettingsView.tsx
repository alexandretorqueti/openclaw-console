// Tela de Configurações (engrenagem da BrandRail): abas "Monitor" e "Voz".
// Antes as duas seções eram empilhadas numa página só — com o body em
// overflow:hidden virou sobreposição; abas dão tela cheia a cada editor.
// (2026-12-06, pedido do Alexandre)
import { useState } from "react";
import { Box, Tab, Tabs } from "@mui/material";
import { MonitorRounded, SecurityRounded, VolumeUpRounded } from "@mui/icons-material";
import { VigiaPanel } from "./VigiaPanel";
import { VoicePanel } from "./VoicePanel";
import { WatchdogPanel } from "./WatchdogPanel";
import type { VigiaConfig } from "./vigiaConfig";
import type { ApiAgent } from "./api";

export function SettingsView({ agents, vigiaConfig, monitorMode, onSaveVigia }: {
  agents: ApiAgent[];
  vigiaConfig: VigiaConfig;
  monitorMode: string;
  onSaveVigia: (config: VigiaConfig) => void;
}) {
  const [tab, setTab] = useState(0);
  return <Box className="settings-shell">
    <Tabs
      value={tab}
      onChange={(_event, value) => setTab(value as number)}
      textColor="secondary"
      indicatorColor="secondary"
      sx={{ mb: 2.5, minHeight: 40, "& .MuiTab-root": { minHeight: 40, textTransform: "none" } }}
    >
      <Tab icon={<MonitorRounded fontSize="small" />} iconPosition="start" label="Monitor — vigia" />
      <Tab icon={<VolumeUpRounded fontSize="small" />} iconPosition="start" label="Voz" />
      <Tab icon={<SecurityRounded fontSize="small" />} iconPosition="start" label="Guardião" />
    </Tabs>
    {tab === 0
      ? <VigiaPanel agents={agents} config={vigiaConfig} monitorMode={monitorMode} onSave={onSaveVigia} />
      : tab === 1
        ? <VoicePanel />
        : <WatchdogPanel />}
  </Box>;
}

import { memo, useState } from "react";
import { CheckRounded, ContentCopyRounded } from "@mui/icons-material";
import { Box, IconButton, Stack, Tooltip, Typography } from "@mui/material";
import type { ParsedCodeBlock } from "./codeBlocks";

/** Copiar com fallback p/ navegadores sem Clipboard API (mesmo padrão dos outros pontos do console). */
async function copyText(value: string) {
  if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return; }
  const area = document.createElement("textarea");
  area.value = value; area.style.position = "fixed"; area.style.opacity = "0";
  document.body.appendChild(area); area.select(); document.execCommand("copy"); area.remove();
}

/** Retângulo próprio com botão de copiar — para mensagens que são essencialmente um comando/bloco de código (pedido Alexandre 2026-12-22). Usado no chat individual e nos grupos. */
export const CodeBlockCard = memo(function CodeBlockCard({ block }: { block: ParsedCodeBlock }) {
  const [copied, setCopied] = useState(false);
  return <Box className={`message-codeblock ${block.kind === "shell" ? "shell" : ""}`}>
    <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 0.4 }}>
      <Typography variant="caption" color="text.secondary">{block.kind === "shell" ? "Terminal · copie e execute no servidor" : "Código · copie para usar em outro lugar"}</Typography>
      <Tooltip title={copied ? "Copiado!" : "Copiar bloco"}><IconButton size="small" aria-label="Copiar bloco de código" onClick={() => void copyText(block.text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1400); })}>{copied ? <CheckRounded fontSize="inherit" /> : <ContentCopyRounded fontSize="inherit" />}</IconButton></Tooltip>
    </Stack>
    <Box component="pre" tabIndex={0} onDoubleClick={(e) => { const sel = window.getSelection(); if (sel && !sel.toString()) { e.preventDefault(); void navigator.clipboard?.writeText(block.text); } }}>{block.text}</Box>
  </Box>;
});

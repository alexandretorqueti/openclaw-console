// Previews dos anexos no composer: miniaturas para imagens, ícone + nome para
// outros arquivos; cada chip tem botão de remover e o tamanho formatado.
import { Box, IconButton, Typography } from "@mui/material";
import CloseRounded from "@mui/icons-material/CloseRounded";
import InsertDriveFileRounded from "@mui/icons-material/InsertDriveFileRounded";
import type { AttachmentItem } from "./attachments";
import { formatAttachmentSize } from "./attachments";

export function AttachmentPreviews({ items, onRemove }: { items: AttachmentItem[]; onRemove: (id: string) => void }) {
  if (items.length === 0) return null;
  return (
    <Box className="attachment-previews" aria-label="Anexos da mensagem">
      {items.map((item) => (
        <Box key={item.id} className="attachment-chip">
          {item.kind === "image" && item.previewUrl
            ? <img src={item.previewUrl} alt={item.name} className="attachment-thumbnail" />
            : <span className="attachment-file-icon"><InsertDriveFileRounded fontSize="small" /></span>}
          <Box className="attachment-chip-meta">
            <Typography variant="caption" noWrap className="attachment-chip-name" title={item.name}>{item.name}</Typography>
            <Typography variant="caption" color="text.secondary" className="attachment-chip-size">{formatAttachmentSize(item.size)}</Typography>
          </Box>
          <IconButton size="small" className="attachment-remove" onClick={() => onRemove(item.id)} aria-label={`Remover anexo ${item.name}`}>
            <CloseRounded fontSize="small" />
          </IconButton>
        </Box>
      ))}
    </Box>
  );
}

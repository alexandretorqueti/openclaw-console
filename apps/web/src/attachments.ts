// Anexos do composer: upload por botão e colagem (Ctrl+V) de arquivos.
// O BFF/Gateway aceita até 20MB por arquivo (chat.send attachments). Imagens
// acima de 5MB não entram inline no modelo de visão e viram referência — por
// isso o front limita imagens a 5MB (rejeição clara no navegador).
import { useCallback, useRef, useState } from "react";

export type AttachmentKind = "image" | "file";

export type AttachmentItem = {
  id: string;
  name: string;
  mimeType: string;
  kind: AttachmentKind;
  size: number;
  previewUrl: string | null;
  /** Base64 puro (sem data: prefix) — payload pronto para o BFF. */
  base64: string;
};

const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const FILE_MAX_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 8;
// Imagens gigantes coladas viram thumbnail — só o envio usa a base64 original.
const PREVIEW_MAX_BYTES = 1_500_000;

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let attachmentSeq = 0;
function nextAttachmentId(): string {
  attachmentSeq += 1;
  return `att-${Date.now()}-${attachmentSeq}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Falha ao ler o arquivo “${file.name}”`));
    reader.readAsDataURL(file);
  });
}

async function fileToPreview(file: File): Promise<string | null> {
  if (file.size <= PREVIEW_MAX_BYTES) return URL.createObjectURL(file);
  return new Promise((resolve) => {
    const image = new Image();
    const url = URL.createObjectURL(file);
    image.onload = () => {
      URL.revokeObjectURL(url);
      const maxSide = 900;
      const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
      if (scale >= 1) { resolve(URL.createObjectURL(file)); return; }
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext("2d");
      if (!context) { resolve(null); return; }
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL("image/jpeg", 0.85));
    };
    image.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    image.src = url;
  });
}

async function fileToItem(file: File): Promise<AttachmentItem> {
  const isImage = file.type.startsWith("image/");
  const maxBytes = isImage ? IMAGE_MAX_BYTES : FILE_MAX_BYTES;
  if (file.size > maxBytes) {
    const limit = isImage ? "5 MB (limite do modelo de visão)" : "20 MB";
    throw new Error(`“${file.name}” tem ${formatAttachmentSize(file.size)} — o limite é ${limit}.`);
  }
  const base64 = await fileToBase64(file);
  const previewUrl = isImage ? await fileToPreview(file) : null;
  return {
    id: nextAttachmentId(),
    name: file.name || (isImage ? "imagem" : "arquivo"),
    mimeType: file.type || (isImage ? "image/png" : "application/octet-stream"),
    kind: isImage ? "image" : "file",
    size: file.size,
    previewUrl,
    base64,
  };
}

/**
 * Hook de anexos do composer. `attachFiles` processa a lista (validação de
 * tipo/tamanho + conversão p/ base64) e devolve os erros — quem chama mostra
 * a mensagem. `clear` solta as preview URLs (objectURLs + dataURLs).
 */
export function useAttachments() {
  const [items, setItems] = useState<AttachmentItem[]>([]);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const itemsRef = useRef<AttachmentItem[]>(items);
  itemsRef.current = items;
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const openPicker = useCallback(() => { fileInputRef.current?.click(); }, []);

  const attachFiles = useCallback(async (files: File[]) => {
    const current = itemsRef.current;
    if (current.length >= MAX_ATTACHMENTS) {
      setError(`Máximo de ${MAX_ATTACHMENTS} anexos por mensagem.`);
      return;
    }
    const room = Math.max(0, MAX_ATTACHMENTS - current.length);
    const accepted = files.slice(0, room);
    if (accepted.length < files.length) setError(`Só ${room} anexo(s) aceito(s) — máximo ${MAX_ATTACHMENTS} por mensagem.`);
    if (accepted.length === 0) return;
    setProcessing(true);
    setError(null);
    try {
      const built: AttachmentItem[] = [];
      const errors: string[] = [];
      for (const file of accepted) {
        try { built.push(await fileToItem(file)); }
        catch (e) { errors.push(e instanceof Error ? e.message : String(e)); }
      }
      if (built.length > 0) setItems((previous) => [...previous, ...built]);
      if (errors.length > 0) setError(errors.join(" "));
    } finally {
      setProcessing(false);
    }
  }, []);

  const clearError = useCallback(() => setError(null), []);

  const remove = useCallback((id: string) => {
    setItems((previous) => {
      const target = previous.find((item) => item.id === id);
      if (target?.previewUrl && target.previewUrl.startsWith("blob:")) URL.revokeObjectURL(target.previewUrl);
      return previous.filter((item) => item.id !== id);
    });
  }, []);

  const clear = useCallback(() => {
    for (const item of itemsRef.current) {
      if (item.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
    }
    setItems([]);
    setError(null);
  }, []);

  return { items, processing, error, fileInputRef, openPicker, attachFiles, remove, clear, clearError };
}

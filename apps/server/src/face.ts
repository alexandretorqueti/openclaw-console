// Reconhecimento facial (vigia) via sentinel-face no host: serviço FastAPI com
// DeepFace (Facenet512 + RetinaFace) em http://127.0.0.1:8890 — endpoints
// /identify (matching coseno contra o banco identities.json), /enroll (cadastro
// / troca de embedding do sujeito), /identities (lista) e /analyze. O front
// manda o JPEG em base64 (o mesmo frame que o agente vê); o BFF repassa como
// form `image` e devolve um veredito simples: {face, matched, similarity}.
// Motivo do proxy: o serviço escuta só em 127.0.0.1 e o navegador não tem
// acesso direto (CORS/token); a URL fica em env, nunca no front.

export interface FaceCandidate {
  subject: string;
  similarity: number;
}

export interface FaceVerdict {
  /** true quando o detector encontrou um rosto no frame (mesmo desconhecido). */
  face: boolean;
  /** Nome no banco quando a similaridade bate o threshold; senão null. */
  matched: string | null;
  similarity: number | null;
  threshold: number;
  candidates: FaceCandidate[];
}

export interface FaceClientOptions {
  url?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function faceBaseUrl(explicit?: string): string {
  const raw = explicit?.trim() || process.env.OPENCLAW_FACE_URL?.trim() || "http://127.0.0.1:8890";
  return raw.replace(/\/+$/, "");
}

// Nome de sujeito do banco: sem controles/pipe, espaço colapsado, travado em
// 48 chars. null = inválido (não cadastramos "lixo" vindo de transcrição).
export function normalizeSubject(raw: string): string | null {
  const clean = (raw ?? "")
    .replace(/[\u0000-\u001f\u007f|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean || clean.length > 48) return null;
  // Precisa ter ao menos uma letra — "3", "---", "hã" não são nomes.
  if (!/\p{L}/u.test(clean)) return null;
  return clean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function parseIdentifyResponse(payload: unknown): FaceVerdict {
  const body = asRecord(payload);
  const scores = Array.isArray(body?.all_scores) ? body!.all_scores as unknown[] : [];
  const candidates: FaceCandidate[] = scores
    .map((entry) => {
      const row = asRecord(entry);
      const subject = typeof row?.subject === "string" ? row.subject : "";
      const similarity = typeof row?.similarity === "number" ? row.similarity : Number.NaN;
      return subject && Number.isFinite(similarity) ? { subject, similarity } : null;
    })
    .filter((entry): entry is FaceCandidate => entry !== null);
  const matched = typeof body?.matched === "string" && body.matched ? body.matched : null;
  return {
    face: true,
    matched,
    similarity: typeof body?.similarity === "number" ? body.similarity : null,
    threshold: typeof body?.threshold === "number" ? body.threshold : 0.5,
    candidates,
  };
}

// O DeepFace responde 422 {"detail":"nenhum rosto detectado"} quando não há
// rosto — tratamos como veredito "sem face", não como erro do serviço.
export function isNoFaceDetail(payload: unknown): boolean {
  const body = asRecord(payload);
  return typeof body?.detail === "string" && /nenhum rosto|no face/i.test(body.detail);
}

export function createFaceClient(options: FaceClientOptions = {}) {
  const timeoutMs = options.timeoutMs ?? 60_000; // retinaface em CPU com GPU ocupada pode passar de 5s
  const doFetch = options.fetchImpl ?? fetch;

  async function call(path: string, init: RequestInit): Promise<{ status: number; json: unknown }> {
    const baseUrl = faceBaseUrl(options.url);
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw Object.assign(new Error("Serviço de reconhecimento facial indisponível"), { status: 503, cause: error });
    }
    const json = await response.json().catch(() => null);
    return { status: response.status, json };
  }

  return {
    async identify(imageBase64: string): Promise<FaceVerdict> {
      if (!imageBase64) throw Object.assign(new Error("Imagem vazia"), { status: 400 });
      const form = new FormData();
      form.append("image", imageBase64);
      const { status, json } = await call("/identify", { method: "POST", body: form });
      if (status === 422 && isNoFaceDetail(json)) return { face: false, matched: null, similarity: null, threshold: 0.5, candidates: [] };
      if (status !== 200) {
        throw Object.assign(new Error(typeof (asRecord(json)?.detail) === "string" ? String((asRecord(json) as Record<string, unknown>).detail) : `sentinel-face respondeu HTTP ${status}`), { status: 502 });
      }
      return parseIdentifyResponse(json);
    },

    async enroll(subject: string, imageBase64: string): Promise<{ enrolled: string; total: number }> {
      const name = normalizeSubject(subject);
      if (!name) throw Object.assign(new Error("Nome inválido para cadastro"), { status: 400 });
      if (!imageBase64) throw Object.assign(new Error("Imagem vazia"), { status: 400 });
      const form = new FormData();
      form.append("subject", name);
      form.append("image", imageBase64);
      const { status, json } = await call("/enroll", { method: "POST", body: form });
      if (status === 422 && isNoFaceDetail(json)) throw Object.assign(new Error("Nenhum rosto detectado na foto"), { status: 422 });
      if (status !== 200) throw Object.assign(new Error(`sentinel-face respondeu HTTP ${status}`), { status: 502 });
      const body = asRecord(json);
      return { enrolled: typeof body?.enrolled === "string" ? body.enrolled : name, total: typeof body?.total === "number" ? body.total : 0 };
    },

    async list(): Promise<string[]> {
      const { status, json } = await call("/identities", { method: "GET" });
      if (status !== 200) throw Object.assign(new Error(`sentinel-face respondeu HTTP ${status}`), { status: 502 });
      if (!Array.isArray(json)) return [];
      return json
        .map((entry) => {
          const row = asRecord(entry);
          return typeof row?.subject === "string" ? row.subject : null;
        })
        .filter((subject): subject is string => Boolean(subject));
    },

    async remove(subject: string): Promise<{ removed: number }> {
      const name = subject.trim();
      if (!name) throw Object.assign(new Error("Nome vazio"), { status: 400 });
      const { status, json } = await call(`/enroll/${encodeURIComponent(name)}`, { method: "DELETE" });
      if (status !== 200) throw Object.assign(new Error(`sentinel-face respondeu HTTP ${status}`), { status: 502 });
      const body = asRecord(json);
      return { removed: typeof body?.removed === "number" ? body.removed : 0 };
    },
  };
}

export type FaceClient = ReturnType<typeof createFaceClient>;

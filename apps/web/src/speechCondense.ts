// Condensação da leitura automática em voz alta (pedido do Alexandre, 2026-12-09).
// O modo "resumida" mantém as informações relevantes e descarta o que a voz não
// deve dizer: código residual, caminhos de arquivo, hashes/versões, comandos,
// itens repetitivos além de um limite em listas longas, frase de cortesia/rodapé
// e sentença já falada no mesmo stream (repetição do modelo).
//
// Função PURA (sem React): o estado do stream vive em CondenseState, criado e
//resetado pelo useTextToSpeech a cada resposta. Testável via node --test com o
// módulo compilado (mesmo padrão de voiceCommands/dictation).

export interface CondenseState {
  /** bullets consecutivos vistos no run atual (persiste entre chunks do stream) */
  listRun: number;
  /** bullets já descartados no run atual (vira "e mais N itens." ao fechar o run) */
  listDropped: number;
  /** normalização das sentenças já faladas neste stream (dedupe) */
  seen: Set<string>;
}

export interface CondenseOptions {
  /** máx. de itens falados de uma lista consecutiva (padrão 6) */
  maxListItems?: number;
  /** aplicar dedupe de sentença (falso para falas one-shot tipo vigia) */
  dedupe?: boolean;
}

export const createCondenseState = (): CondenseState => ({ listRun: 0, listDropped: 0, seen: new Set() });

const BULLET = /^\s*(?:[-*•–]|\d+[.)])\s+/;
// linha que é resto de código/terminal/diff/tabela — nunca é prosa relevante
const JUNK_LINE = /^\s*(?:```|@@|[+-]\S|\$\s|>{1,2}\s|\|[\s:|-]+\|?|https?:\/\/)/i;
// caminho de arquivo/dir com 2+ níveis ou extensão conhecida de código/config/mídia
const PATH_TOKEN = /(?:[\w][\w.-]*[\\/]){2,}[\w.-]+|\b[\w.-]+\.(?:ts|tsx|js|jsx|py|sh|bash|zsh|md|json|ya?ml|toml|ini|conf|env|lock|css|scss|html|sql|log|csv|txt|xml|png|jpe?g|gif|webp|svg|wav|mp3|mp4|pdf|zip|tar|gz)\b/i;
// hash de commit, UUID, tag de deploy, semver
const HASH_TOKEN = /\b(?:[0-9a-f]{7,40}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}|deploy-\d{8}[-\w]*|v?\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/;
// identificador de código: snake_case/kebab técnico, camelCase (maiúscula interna)
// ou sigla em caixa alta (2026-12-09: prosa pt-BR não tem essas formas)
const CODE_ID = /\b(?:[a-z][a-z0-9]*(?:[_-][a-z0-9]+)+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][A-Z0-9_]{2,})\b/;
// rodapé/cortesia que a voz não precisa ler
const SMALL_TALK = /(espero (ter )?ajudado|que isso ajude|se precisar de (mais )?alguma coisa|qualquer d[uú]vida|[ée] s[oó] (chamar|pedir|avisar|falar)|fico [àa] disposi[cç][aã]o|obrigad[oa] (pela|pelo) (compreens[aã]o|pacien[cç]a)|me avise se|let me know|any questions|feel free to)/i;
// linha de comando no início (o cleanForFullSpeech já trata os prefixos clássicos;
// aqui é cinto de segurança para chamadas vindas direto, ex.: speak() do vigia)
const COMMAND_LINE = /^\s*(?:\$\s|% |#\s|➜|git |npm |npx |yarn |pnpm |docker |kubectl |curl |wget |ssh |scp |make |pytest |pip3? |apt(?:-get)? |systemctl |uvicorn |source |export |cd |ls |cat |echo |grep |rg |head |tail |journalctl )/i;

const WORD = /[^\s]+/g;

function noiseRatio(line: string): number {
  const words = line.match(WORD) ?? [];
  if (words.length === 0) return 1;
  let noise = 0;
  for (const w of words) {
    if (PATH_TOKEN.test(w) || HASH_TOKEN.test(w) || CODE_ID.test(w) || /^https?:\/\//i.test(w)) noise += 1;
  }
  return noise / words.length;
}

// Remove trechos entre parênteses que são só referência técnica (path, hash,
// comando) e os tokens isolados no meio da frase. Ex.: "commit (a1b2c3d)" →
// "commit"; "vedi apps/server/src/voice.ts" → "vedi".
function stripInlineNoise(line: string): string {
  return line
    .replace(/\(([^)]*)\)/g, (_m, inner: string) =>
      PATH_TOKEN.test(inner) || HASH_TOKEN.test(inner) || CODE_ID.test(inner) || COMMAND_LINE.test(inner) ? "" : `(${inner})`)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // link markdown que sobrou
    .replace(/`[^`]*`/g, "")
    .replace(WORD, (w) => ((PATH_TOKEN.test(w) || HASH_TOKEN.test(w)) ? "" : w))
    .replace(/\s{2,}/g, " ")
    .replace(/([\s])([,.;:!?])(?=\s|$)/g, "$1")
    .replace(/\(\s*\)/g, "")
    .trim();
}

function sentenceKey(line: string): string {
  return line.toLowerCase().replace(/[^a-z0-9\u00c0-\u017f]+/g, " ").trim();
}

export function condenseForSpeech(text: string, state: CondenseState, options: CondenseOptions = {}): string {
  const maxListItems = options.maxListItems ?? 6;
  const useDedupe = options.dedupe !== false;
  const out: string[] = [];

  const closeListRun = () => {
    if (state.listDropped > 0) {
      out.push(state.listDropped === 1 ? "E mais um item." : `E mais ${state.listDropped} itens.`);
      state.listDropped = 0;
    }
    state.listRun = 0;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (JUNK_LINE.test(line) || COMMAND_LINE.test(line)) {
      // linha técnica descartada não conta como fim de lista? conta: run quebra.
      closeListRun();
      continue;
    }

    const isBullet = BULLET.test(line);
    if (isBullet) {
      state.listRun += 1;
      if (state.listRun > maxListItems) {
        state.listDropped += 1;
        continue;
      }
    } else {
      closeListRun();
    }

    // Frase dominante em código/paths → fora da leitura (checagem por sentença,
    // abaixo, para não descartar junto a prosa boa da mesma linha).
    const cleaned = stripInlineNoise(line);
    if (!cleaned) continue;

    // SMALL_TALK/dedupe/ruído agem por SENTENÇA: uma linha pode trazer várias,
    // e o rodapé de cortesia não pode levar embora a informação relevante dela.
    for (const piece of cleaned.split(/(?<=[.!?…])\s+/)) {
      const sentence = piece.trim();
      if (!sentence) continue;
      if (sentence.split(/\s+/).filter(Boolean).length < 2) continue;
      if (noiseRatio(sentence) >= 0.4) continue;
      if (SMALL_TALK.test(sentence)) continue;

      if (useDedupe) {
        const key = sentenceKey(sentence);
        if (key.length >= 10) {
          if (state.seen.has(key)) continue;
          state.seen.add(key);
        }
      }
      out.push(sentence);
    }
  }

  // fecha um run de lista que terminou no fim do chunk: o marcador "e mais N
  // itens." só é emitido quando o run REALMENTE acaba (linha não-bullet segue) ou
  // no flush do stream — em chunk intermediário a lista pode continuar.
  return out.join(" ").replace(/\s{2,}/g, " ").trim();
}

// Chamado no fim do stream (flush): se a resposta terminou no meio de uma lista
// truncada, fala o "e mais N itens." pendente.
export function flushCondenseState(state: CondenseState): string {
  if (state.listDropped <= 0) return "";
  const marker = state.listDropped === 1 ? "E mais um item." : `E mais ${state.listDropped} itens.`;
  state.listDropped = 0;
  state.listRun = 0;
  return marker;
}

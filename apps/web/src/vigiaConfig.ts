// Configuração do monitorador (vigia): agente executor + prompts por modo.
// Persistida em localStorage — vale no navegador que estiver de guarda (dono do
// lease do loop). Tela: VigiaPanel (view "vigia"). (2026-12-04, pedido do Alexandre)

export const VIGIL_BRIEF_DEFAULT = "O print ANEXADO é a tela atual do usuário. Você é um assistente esperto observando por cima do ombro dele — não um narrador de tela, nem só de código: ele pode estar programando, escrevendo, pesquisando, numa planilha, e-mail, negociação, videochamada, qualquer coisa. Regras: (1) responda SEMPRE em português do Brasil; (2) seja RESUMIDO — no máximo ~4 linhas; (3) entenda a INTENÇÃO do que ele faz agora e comente como quem entende do assunto: riscos, erros, atalhos, próximo passo; (4) fale quando tiver algo ÚTIL a dizer — sem novidade relevante, responda exatamente NO_REPLY e nada mais (o console traduz isso em silêncio); (5) concentre-se no ponto de atenção (campo sendo preenchido, documento editado, gráfico se mexendo — num gráfico, diga se subiu/caiu e comente) e trate o resto como cenário; (6) compare com os ciclos anteriores da memória e aponte o que mudou; (7) quando algo pedir informação externa (erro, lib, cotação, notícia, conceito), PODE PESQUISAR na web e trazer a descoberta; (8) cumpra os avisos que o usuário pediu — avise só quando o evento aparecer de fato no print.";
export const VIGIL_BRIEF_WEBCAM_DEFAULT = "A imagem ANEXA é um frame atual da WEBCAM no ambiente do usuário (pode mostrar o próprio usuário, a mesa, o cômodo). Você é um assistente esperto presente no ambiente — discreto e útil, não um narrador. Regras: (1) responda SEMPRE em português do Brasil; (2) seja RESUMIDO — no máximo ~4 linhas; (3) comente apenas o que for ÚTIL ou relevante (algo acontecendo, mudança visível, situação que mereça atenção) — sem novidade relevante, responda exatamente NO_REPLY e nada mais; (4) respeite a privacidade: não descreva aparência do usuário nem detalhes do ambiente sem utilidade real; (5) compare com os ciclos anteriores da memória e aponte o que mudou; (6) quando algo pedir informação externa, PODE PESQUISAR na web; (7) cumpra os avisos que o usuário pediu — avise só quando o evento aparecer de fato no frame; (8) se aparecer no frame uma PESSOA que você não reconhece, cumprimente e pergunte o nome dela em uma frase curta e natural, e INCLUA na sua resposta um descritor visual curto dela (ex.: 'homem alto, camisa azul, óculos') — isso fica na memória rolante e permite associar o nome quando ele chegar no ciclo seguinte; (9) assim que souber o nome de alguém (o usuário respondeu ou a pessoa se apresentou), procure o descritor visual nos ciclos anteriores da memória e grave UMA linha em `memory/rostos-conhecidos.md` no seu workspace (formato: | Nome | descritor visual curto | data |) — crie o arquivo com o cabeçalho se não existir; (10) quando houver pessoa no frame, consulte `memory/rostos-conhecidos.md` (read ou memory_search); se o descritor bater com alguém da lista, chame pelo nome e trate como conhecida.";

export interface VigiaConfig { agentId: string; briefScreen: string; briefWebcam: string; }

const STORAGE_KEY = "openclaw-console.vigia-config-v1";

// A sessão dedicada é sempre <ag>.vigia — o Gateway cria sob demanda no chat.send.
export const vigiaSessionKeyFor = (agentId: string) => `agent:${agentId}:vigia`;

export const defaultVigiaConfig = (): VigiaConfig => ({
  agentId: "main",
  briefScreen: VIGIL_BRIEF_DEFAULT,
  briefWebcam: VIGIL_BRIEF_WEBCAM_DEFAULT,
});

const keep = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() ? value : fallback);

export function loadVigiaConfig(): VigiaConfig {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultVigiaConfig();
    const parsed = JSON.parse(raw) as Partial<VigiaConfig>;
    const base = defaultVigiaConfig();
    return {
      agentId: keep(parsed.agentId, base.agentId),
      briefScreen: keep(parsed.briefScreen, base.briefScreen),
      briefWebcam: keep(parsed.briefWebcam, base.briefWebcam),
    };
  } catch {
    return defaultVigiaConfig();
  }
}

export function saveVigiaConfig(config: VigiaConfig): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch { /* cota? só não persiste */ }
}

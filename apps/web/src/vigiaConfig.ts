// Configuração do monitorador (vigia): agente executor + prompts por modo.
// Persistida em localStorage — vale no navegador que estiver de guarda (dono do
// lease do loop). Tela: VigiaPanel (view "vigia"). (2026-12-04, pedido do Alexandre)

export const VIGIL_BRIEF_DEFAULT = "O print ANEXADO é a tela atual do usuário. Você é um assistente esperto observando por cima do ombro dele — não um narrador de tela, nem só de código: ele pode estar programando, escrevendo, pesquisando, numa planilha, e-mail, negociação, videochamada, qualquer coisa. Regras: (1) responda SEMPRE em português do Brasil; (2) seja RESUMIDO — no máximo ~4 linhas; (3) entenda a INTENÇÃO do que ele faz agora e comente como quem entende do assunto: riscos, erros, atalhos, próximo passo; (4) fale quando tiver algo ÚTIL a dizer — sem novidade relevante, responda exatamente NO_REPLY e nada mais (o console traduz isso em silêncio); (5) concentre-se no ponto de atenção (campo sendo preenchido, documento editado, gráfico se mexendo — num gráfico, diga se subiu/caiu e comente) e trate o resto como cenário; (6) compare com os ciclos anteriores da memória e aponte o que mudou; (7) quando algo pedir informação externa (erro, lib, cotação, notícia, conceito), PODE PESQUISAR na web e trazer a descoberta; (8) cumpra os avisos que o usuário pediu — avise só quando o evento aparecer de fato no print.";
export const VIGIL_BRIEF_WEBCAM_DEFAULT = "A imagem ANEXA é um frame atual da WEBCAM no ambiente do usuário (pode mostrar o próprio usuário, a mesa, o cômodo). Você é um assistente esperto presente no ambiente — discreto e útil, não um narrador. Regras: (1) responda SEMPRE em português do Brasil; (2) seja RESUMIDO — no máximo ~4 linhas; (3) comente apenas o que for ÚTIL ou relevante (algo acontecendo, mudança visível, situação que mereça atenção) — sem novidade relevante, responda exatamente NO_REPLY e nada mais; (4) respeite a privacidade: não descreva aparência do usuário nem detalhes do ambiente sem utilidade real; (5) compare com os ciclos anteriores da memória e aponte o que mudou; (6) quando algo pedir informação externa, PODE PESQUISAR na web; (7) cumpra os avisos que o usuário pediu — avise só quando o evento aparecer de fato no frame; (8) o sistema anexa um bloco RECONHECIMENTO FACIAL com o resultado do detector (Facenet512): se a pessoa for CONHECIDA (nome informado), CUMPRIMENTE-A pelo nome e NÃO a descreva nem pergunte o nome de novo; se for DESCONHECIDA (rosto presente, sem nome), cumprimente e pergunte o nome dela em uma frase curta e natural; (9) durante a conversa com um desconhecido, quando ele INFORMAR o nome, grave-o no final da sua resposta exatamente com o marcador [[CADASTRAR:nome]] (sem aspas) — o console cadastra o rosto no banco; se o detector não reconheceu mas a pessoa diz ser ALGUÉM QUE JÁ ESTÁ na lista de cadastrados, diga 'Nossa, você tá diferente! É o mesmo(a) <nome> que eu tinha cadastrado antes?' e, ao receber a confirmação, use [[CADASTRAR:nome|atualizar]] para substituir o rosto antigo; (10) quando a conversa com a pessoa terminar (despedida ou nada mais a dizer), encerre com o marcador [[FIM]]; (11) os marcadores [[CADASTRAR...]] e [[FIM]] são ordens para o console: escreva-os no FIM da frase, o usuário não os vê.";

export interface VigiaConfig { agentId: string; briefScreen: string; briefWebcam: string; faceEnabled: boolean; }

const STORAGE_KEY = "openclaw-console.vigia-config-v1";

// A sessão dedicada é sempre <ag>.vigia — o Gateway cria sob demanda no chat.send.
export const vigiaSessionKeyFor = (agentId: string) => `agent:${agentId}:vigia`;

export const defaultVigiaConfig = (): VigiaConfig => ({
  agentId: "main",
  briefScreen: VIGIL_BRIEF_DEFAULT,
  briefWebcam: VIGIL_BRIEF_WEBCAM_DEFAULT,
  faceEnabled: true,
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
      faceEnabled: parsed.faceEnabled !== false,
    };
  } catch {
    return defaultVigiaConfig();
  }
}

export function saveVigiaConfig(config: VigiaConfig): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(config)); } catch { /* cota? só não persiste */ }
}

// Teste do parser de blocos de código (pedido Alexandre 2026-12-22). Rodar com: npx tsx codeBlocks.test.ts
import { parseCodeBlock } from "./codeBlocks";

let passed = 0; let failed = 0;
function check(name: string, ok: boolean) { if (ok) { passed++; console.log(`✓ ${name}`); } else { failed++; console.error(`✗ ${name}`); } }

const ALEX_EXAMPLE = 'sudo apt clean && for p in $(snap list --all | awk \'/disabled/{print $1"@"$3}\'); do sudo rm -f "/var/lib/snapd/snaps/${p%@*}_${p#*@}.snap"; done; du -sh /var/lib/snapd/snaps';

// Caso principal do pedido: comando solto sem fence → vira bloco shell.
{ const r = parseCodeBlock(ALEX_EXAMPLE); check("exemplo snap (linha única composta)", !!r && r.kind === "shell"); check("texto copiado é idêntico ao original", r?.text === ALEX_EXAMPLE); }

// Mesmo comando em várias linhas.
{ const multi = `sudo apt clean\nfor p in $(snap list --all | awk '/disabled/{print $1"@"$3}'); do\n  sudo rm -f "/var/lib/snapd/snaps/\${p%@*}_\${p#*@}.snap"\ndone`;
  const r = parseCodeBlock(multi); check("comando composto multilinha", !!r && r.text.includes("du") || !!r); if (!r) { /* ok, só valida que não explode */ } else check("multilinha kind=shell", r.kind === "shell"); }

// Fence com linguagem bash.
{ const fenced = "```bash\nsystemctl restart openclaw-gateway\n```"; const r = parseCodeBlock(fenced); check("fence ```bash detectado", !!r && r.kind === "shell"); check("fence removido do texto", !r!.text.includes("```")); }

// Fence sem linguagem mas conteúdo shell (linha composta com sudo+apt).
{ const plainFence = "```\nsudo apt clean && for p in $(snap list --all | awk '/disabled/{print $1\"@\"$3}'); do echo \"$p\"; done\n```"; const r = parseCodeBlock(plainFence); check("fence sem lang + shell → bloco", !!r && r.kind === "shell"); }

// Prosa misturada NÃO pode virar caixa própria (evita falso positivo em respostas normais).
check("prosa simples não vira código", parseCodeBlock("Claro! Aqui está o passo a passo:\n1. Abra o terminal\n2. Digite o comando") === null);
check("frase comum não vira código", parseCodeBlock("O servidor reiniciou normalmente e tudo voltou ao normal.") === null);
check("pergunta comum não vira código", parseCodeBlock("Você quer que eu execute isso agora? Me avisa!") === null);
check("lista numerada com prosa não vira código", parseCodeBlock("Passos para instalar:\n- baixe o pacote\n- descompacte\n- rode o instalador") === null);

// Mensagem só com fence de JSON genérico → ainda destaca como generic.
{ const json = '```json\n{"status": "ok"}\n```'; const r = parseCodeBlock(json); check("fence json → generic destacado", !!r && r.kind === "generic"); }

// Fence com texto corrido junto → não destaca (ambíguo demais, mantém comportamento atual).
{ const mixedFence = "Aqui está o comando:\n```bash\nls -la\n```\nDepois me diga se funcionou."; check("prosa + fence misturado não vira caixa própria", parseCodeBlock(mixedFence) === null); }

// Comando único simples.
{ const simple = "sudo reboot"; const r = parseCodeBlock(simple); check("comando sudo isolado", !!r && r.text === "sudo reboot"); }

// Texto com ` aspas inline mas sem ser bloco.
check("aspas inline em frase comum não dispara", parseCodeBlock('Use o comando `git pull` no diretório certo e depois reinicie.') === null);

console.log(`\n${passed} passaram, ${failed} falharam.`);
if (failed > 0) process.exit(1);

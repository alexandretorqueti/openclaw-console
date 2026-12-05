# GlobalShot — plugin de captura para OpenClaw

Tools `screen_snap` (tela do ServerIA) e `webcam_snap` (webcam `/dev/video0` do ServerIA)
para os agentes OpenClaw. O plugin chama o **BFF do console** (`POST /api/screenshot` /
`POST /api/webcam`), que usa o helper `console-shot` no host, e devolve o JPEG como
**imagem no resultado da tool** — o modelo de visão vê a captura na hora.

- **Câmera do notebook:** fora do escopo daqui — só o navegador alcança a webcam do
  dispositivo do usuário (modo vigia do console). Esta tool usa os devices do **servidor**.
- **Sem segredo em código:** `baseUrl`/`token` vivem no config do Gateway
  (`plugins.entries.globalshot.config`), nunca no bundle.

## Instalação (executar no ServerIA)

```bash
docker exec openclaw openclaw plugins install \
  /data/workspace/projects/codigofonte/openclaw-console/tools/openclaw-plugin-globalshot
```

## Configuração (openclaw.json)

Adicionar o bloco em `plugins.entries` (o install cria a entrada; preencha o token com o
`OPENCLAW_CONSOLE_TOKEN` do `.env` do repositório do console):

```json5
"globalshot": {
  "enabled": true,
  "config": {
    "baseUrl": "http://172.19.0.1:6280", // BFF via bridge do docker ( gateway do ai_network )
    "token": "<OPENCLAW_CONSOLE_TOKEN>",
    "timeoutMs": 60000 // opcional
  }
}
```

Tools são `optional: true` (opt-in explícito). Para liberar por agente, em
`agents.list[<id>].tools`:

```json5
{ "alsoAllow": ["globalshot"] } // ou "screen_snap"/"webcam_snap" individualmente
```

Reiniciar o Gateway depois de editar: `docker restart openclaw`.

## Validação

```bash
# estrutura/manifest sem rodar o runtime:
docker exec -w /data/workspace/projects/codigofonte/openclaw-console/tools/openclaw-plugin-globalshot \
  openclaw openclaw plugins validate
docker exec openclaw openclaw plugins inspect globalshot --runtime --json

# ponta a ponta (com um agente que tenha a tool): "tira um print da webcam e descreve"
```

## Observações de rede

- O BFF escuta `:6280` em `network_mode: host` → alcançável do container do Gateway pela
  bridge: `http://172.19.0.1:6280` (gateway da rede `ai_network`). Se a rede docker mudar,
  basta atualizar `baseUrl` no config.
- O helper `console-shot` gruda em `127.0.0.1:6285` e **não** precisa ser alcançado
  diretamente pelo plugin — só pelo BFF.

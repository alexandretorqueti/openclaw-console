#!/usr/bin/env bash
set -u
OUT=/home/alexandre/codigofonte/openclaw-console/apps/web/public/music
TMP=$(mktemp -d)
UA="openclaw-console-setup/1.0 (projeto interno; contato: alexandre)"
fetch() {
  local n="$1" url="$2"
  curl -sL -m 240 -A "$UA" -o "$TMP/$n.src" "$url"
  local head; head=$(head -c 16 "$TMP/$n.src" | tr -d '\0')
  case "$head" in
    "<"*|"<!"*|"{"*|""*) echo "BAIXOU_LIXO $n: $(head -c 60 "$TMP/$n.src" | tr -d '\n')"; return 1;;
  esac
  ffmpeg -y -loglevel error -i "$TMP/$n.src" -t 150 \
    -af "afade=t=in:d=2,afade=t=out:st=147:d=3" -ac 1 -b:a 96k "$OUT/$n.mp3" \
    && echo "OK $n $(stat -c%s "$OUT/$n.mp3")" || echo "FAIL ffmpeg $n"
}
fetch clair-de-lune "https://upload.wikimedia.org/wikipedia/commons/6/67/Clair_de_Lune_by_Claude_Debussy_%281905%2C_piano_solo%29.opus"
sleep 8
fetch chopin-nocturne "https://upload.wikimedia.org/wikipedia/commons/8/82/Nocturne_in_E_flat_major%2C_Op._9_no._2.mp3"
rm -rf "$TMP"
ls -la "$OUT"

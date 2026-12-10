#!/usr/bin/env bash
# Trilha de espera (acessibilidade 2026-12-10): baixa gravações clássicas de
# domínio público/CC0 (Wikimedia Commons) e converte em MP3 mono 96k ≤150s para
# o app servir localmente. Rodar no host ServerIA (tem ffmpeg). Pastas ok p/ git.
set -u
OUT=/home/alexandre/codigofonte/openclaw-console/apps/web/public/music
TMP=$(mktemp -d)
mkdir -p "$OUT"
declare -A U=(
  [clair-de-lune]="https://upload.wikimedia.org/wikipedia/commons/6/67/Clair_de_Lune_by_Claude_Debussy_%281905%2C_piano_solo%29.opus"
  [air-bach]="https://upload.wikimedia.org/wikipedia/commons/1/1e/Air_%28Bach%29.ogg"
  [air-strings]="https://upload.wikimedia.org/wikipedia/commons/e/ec/Air_-_Air_Force_Strings_-_United_States_Air_Force_Band.mp3"
  [chopin-nocturne]="https://upload.wikimedia.org/wikipedia/commons/8/82/Nocturne_in_E_flat_major%2C_Op._9_no._2.mp3"
  [goldberg-aria]="https://upload.wikimedia.org/wikipedia/commons/a/af/Bach%2C_Goldberg_Variations%2C_Aria_%28Musopen_version%29.ogg"
  [mozart-sonata14]="https://upload.wikimedia.org/wikipedia/commons/8/86/Mozart_-_Piano_Sonata_No._14.ogg"
)
for n in "${!U[@]}"; do
  [ -s "$OUT/$n.mp3" ] && { echo "OK existe $n"; continue; }
  curl -sL -m 240 -o "$TMP/$n.src" "${U[$n]}" || { echo "FAIL download $n"; continue; }
  ffmpeg -y -loglevel error -i "$TMP/$n.src" -t 150 \
    -af "afade=t=in:d=2,afade=t=out:st=147:d=3" -ac 1 -b:a 96k "$OUT/$n.mp3" \
    && echo "OK $n $(stat -c%s "$OUT/$n.mp3")" || echo "FAIL ffmpeg $n"
done
rm -rf "$TMP"
ls -la "$OUT"

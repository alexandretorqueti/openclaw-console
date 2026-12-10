#!/usr/bin/env bash
# Lote 3 da trilha de espera (19:57, pedido do Alexandre — mais variação).
# Fontes: Wikimedia Commons. Satie/Gymnopédies = domínio público (gravação CC BY-SA 4.0
# Michael Laucke); Valsa das Flores = U.S. Army Band (obra do governo EUA, PD);
# Adágio Albinoni/Mauro Maur = PD (amostra oficial 30s, em loop suave no app).
set -u
OUT=/home/alexandre/codigofonte/openclaw-console/apps/web/public/music
TMP=$(mktemp -d)
UA="Mozilla/5.0 (compatible; OpenClawConsole/1.0; waiting-music fetch)"
mkdir -p "$OUT"
declare -A U=(
  [gymnopedie-1]="https://upload.wikimedia.org/wikipedia/commons/a/a6/Satie_Gymnopedie_No_1_performed_by_Michael_Laucke.flac"
  [gymnopedie-3]="https://upload.wikimedia.org/wikipedia/commons/d/db/Satie_Gymnopedie_No_3_performed_by_Michael_Laucke.flac"
  [valsa-flores]="https://upload.wikimedia.org/wikipedia/commons/e/e4/P.I._Tchaikovsky%27s_Waltz_of_the_Flowers_Performed_by_The_U.S._Army_Band%2C_c._2019.mp3"
  [adagio-albinoni]="https://upload.wikimedia.org/wikipedia/commons/9/99/Albinoni_-_Mauro_Maur_-_30_s.wav"
)
for n in "${!U[@]}"; do
  [ -s "$OUT/$n.mp3" ] && { echo "SKIP existe $n"; continue; }
  echo ">> $n"
  curl -sL -m 300 -A "$UA" -o "$TMP/$n.src" "${U[$n]}" || { echo "FAIL download $n"; continue; }
  ffmpeg -y -loglevel error -i "$TMP/$n.src" -t 150 \
    -af "afade=t=in:d=2,afade=t=out:st=147:d=3" -ac 1 -b:a 96k "$OUT/$n.mp3" \
    && echo "OK $n $(stat -c%s "$OUT/$n.mp3")" || echo "FAIL ffmpeg $n"
done
rm -rf "$TMP"
ls -la "$OUT"

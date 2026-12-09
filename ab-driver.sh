#!/bin/sh
# Interleaved A/B runs of two Halo app bundles, alternating AB / BA so drift cancels.
# usage: ab-driver.sh BASE_APP PR_APP ROUNDS SECS OUTDIR PREFIX
BASE=$1
PR=$2
ROUNDS=${3:-20}
SECS=${4:-6}
OUT=$5
PREFIX=${6:-run}
mkdir -p "$OUT"
i=1
while [ "$i" -le "$ROUNDS" ]; do
  if [ $((i % 2)) -eq 1 ]; then
    sh /tmp/halo-run.sh "$BASE" "$OUT/${PREFIX}-${i}-a.log" "$SECS"
    sh /tmp/halo-run.sh "$PR" "$OUT/${PREFIX}-${i}-b.log" "$SECS"
  else
    sh /tmp/halo-run.sh "$PR" "$OUT/${PREFIX}-${i}-b.log" "$SECS"
    sh /tmp/halo-run.sh "$BASE" "$OUT/${PREFIX}-${i}-a.log" "$SECS"
  fi
  i=$((i + 1))
done
echo done

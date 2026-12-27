#!/bin/bash
# SNIPE DEPLOY — ship-coffer 16f505a to production Coffer.
# Tight health-probe loop; the instant /health answers 200 on a transport,
# fire deploy-curl.py through THAT transport, then probe the signup door.
# Outputs land in ~/workspace/coffer-wedge-fix/cold/ (durable, not /tmp).
set -u
export HOME=/home/hatch
TREE=/home/hatch/workspace/coffer-wedge-fix/prod-deploy-tree
LOG=/home/hatch/workspace/coffer-wedge-fix/snipe-deploy.log
D=/home/hatch/workspace/coffer-wedge-fix/cold
cd "$TREE" || exit 1
echo "=== snipe deploy start $(date -u +%FT%TZ) ===" >> "$LOG"

probe() {
  local scode wcode
  scode=$(curl -s -m 30 -o "$D/fix-signup-body.txt" -w "%{http_code}" -X POST https://coffer.pocketnova.app/v1/signup -H 'content-type: application/json' -d '{"name":"cold-outside-probe"}' 2>/dev/null)
  echo "probe signup -> $scode $(date -u +%FT%TZ)" >> "$LOG"
  if [ "$scode" = "201" ]; then
    cp "$D/fix-signup-body.txt" "$D/cold-key.json"; chmod 600 "$D/cold-key.json"
    echo '{"result":"signup-201"}' > "$D/fix-verify.json"; return 0
  fi
  if grep -q "SCHEMA_INIT_FAILED" "$D/fix-signup-body.txt" 2>/dev/null; then
    cp "$D/fix-signup-body.txt" "$D/fix-verify.json"
    echo "probe: SCHEMA_INIT_FAILED named" >> "$LOG"; return 0
  fi
  wcode=$(curl -s -m 30 -o "$D/fix-wallets-body.txt" -w "%{http_code}" https://coffer.pocketnova.app/v1/wallets 2>/dev/null)
  echo "probe wallets-nokey -> $wcode" >> "$LOG"
  if [ "$wcode" = "401" ]; then echo '{"result":"do-alive-401"}' > "$D/fix-verify.json"; return 0; fi
  return 1
}

deploy_via() { # $1 = race|direct
  if [ "$1" = "race" ]; then
    env http_proxy=http://127.0.0.1:18080 https_proxy=http://127.0.0.1:18080 HTTP_PROXY=http://127.0.0.1:18080 HTTPS_PROXY=http://127.0.0.1:18080 python3 deploy-curl.py >> "$LOG" 2>&1
  else
    env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u all_proxy python3 deploy-curl.py >> "$LOG" 2>&1
  fi
}

for i in $(seq 1 3000); do
  for mode in race direct; do
    if [ "$mode" = "race" ]; then PX="-x http://127.0.0.1:18080"; else PX=""; fi
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 6 $PX https://coffer.pocketnova.app/health 2>/dev/null)
    if [ "$code" = "200" ]; then
      echo "window via $mode at try $i $(date -u +%FT%TZ) — firing deploy" >> "$LOG"
      deploy_via "$mode"
      if [ $? -eq 0 ]; then
        echo "deploy exit 0 via $mode; probing" >> "$LOG"
        sleep 5
        if [ "$mode" = "race" ]; then export http_proxy=http://127.0.0.1:18080 https_proxy=http://127.0.0.1:18080; else unset http_proxy https_proxy; fi
        if probe; then echo "=== SNIPE LANDED + NAMED via $mode try $i $(date -u +%FT%TZ) ===" >> "$LOG"; exit 0; fi
        unset http_proxy https_proxy
        echo "probe not conclusive via $mode" >> "$LOG"
      else
        echo "deploy failed via $mode (window too thin)" >> "$LOG"
      fi
    fi
  done
  sleep 8
done
echo "snipe deploy: budget exhausted" >> "$LOG"
exit 1

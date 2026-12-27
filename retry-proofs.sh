#!/bin/bash
# Bounded retry loop for the v2 live proofs. Keyless public RPC
# rations the heavy scan methods per egress path in waves, and
# repeated attempts spend the very budget they wait for — so attempts
# are spaced 10 quiet minutes apart. Each attempt runs the scan proof
# (curl transport), then the live proof, serially. Stops at the first
# full pass of both. Logs every attempt.
cd ~/workspace/pocketnova-wallets || exit 1
for i in 1 2 3 4 5 6; do
  echo "=== attempt $i $(date -u +%H:%M:%S) ===" >> retry-proofs.log
  if timeout 600 node proof-scan.mjs >> proof-scan.log 2>&1; then
    echo "scan proof PASSED on attempt $i" >> retry-proofs.log
    if timeout 900 node proof.mjs >> proof-run.log 2>&1; then
      echo "live proof PASSED on attempt $i" >> retry-proofs.log
      echo "ALL PROOFS PASSED attempt $i" >> retry-proofs.log
      exit 0
    fi
    echo "live proof failed on attempt $i" >> retry-proofs.log
  else
    echo "scan proof failed on attempt $i" >> retry-proofs.log
  fi
  [ "$i" -lt 6 ] && sleep 600
done
echo "EXHAUSTED" >> retry-proofs.log
exit 1

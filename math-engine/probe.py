#!/usr/bin/env python3
"""The Phase 0 measurement harness (the Sendapay audit's method):
repeated POST /minimums from localhost, both networks, latency +
success recorded per call; the bar is p95 < 5s and >= 99% success.

Run it against the local door (or MATH_ENGINE_URL for the public
one) over whatever window you need — a session sample, or a day
of probes for the full bar:

    python3 probe.py                 # 10 calls per network
    python3 probe.py --rounds 60 --gap 60    # an hour of probes
    MATH_ENGINE_URL=https://math.medinatechlabs.net python3 probe.py
"""

import argparse
import json
import os
import time
import urllib.request

BASE = os.environ.get("MATH_ENGINE_URL", "http://127.0.0.1:8944")


def call(network: str):
    body = json.dumps({
        "network": network,
        "needs_token_account": True,
        "balance_lamports": 329_600,
        "sponsor": {"provisioned": True, "per_tx_cap_lamports": 1_000_000},
    }).encode()
    req = urllib.request.Request(BASE + "/minimums", data=body,
                                 headers={"content-type": "application/json"}, method="POST")
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            obj = json.loads(resp.read().decode())
        return resp.status, round(time.time() - t0, 3), obj
    except urllib.error.HTTPError as e:
        return e.code, round(time.time() - t0, 3), None
    except Exception as e:  # noqa: BLE001
        return None, round(time.time() - t0, 3), {"error": type(e).__name__}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--rounds", type=int, default=10)
    ap.add_argument("--gap", type=float, default=2.0)
    args = ap.parse_args()
    for network in ("mainnet", "devnet"):
        lat, ok = [], 0
        first = None
        for i in range(args.rounds):
            status, dt, obj = call(network)
            lat.append(dt)
            if status == 200:
                ok += 1
                if first is None:
                    first = obj
            print(f"{network} #{i + 1}: status={status} {dt}s")
            if i < args.rounds - 1:
                time.sleep(args.gap)
        lat_sorted = sorted(lat)
        p95 = lat_sorted[min(len(lat_sorted) - 1, int(0.95 * len(lat_sorted)))]
        print(f"== {network}: success {ok}/{args.rounds} "
              f"({100.0 * ok / args.rounds:.1f}%), p95 {p95}s, max {max(lat)}s")
        if first:
            print(f"   figures: {json.dumps(first['reads'])}")
            print(f"   operating_minimum: {first['minimums']['operating_minimum_lamports']}, "
                  f"evaluation: {json.dumps(first['evaluation'])}")


if __name__ == "__main__":
    main()

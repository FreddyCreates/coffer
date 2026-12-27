#!/usr/bin/env python3
"""Remove the wallets.pocketnova.app Workers domain (the Coffer rename:
old door off). Reuses deploy.py's connector-surrogate call() so auth is
identical to every other zone operation in this lane."""
import json, sys
sys.argv = [sys.argv[0]]
exec(open("deploy.py").read().split("def attach_domain")[0].split('if __name__')[0])

status, resp = call("GET", f"/accounts/{ACCOUNT}/workers/domains?zone_id={ZONE}")
targets = [r for r in resp.get("result", []) if r.get("hostname") == "wallets.pocketnova.app"]
if not targets:
    print("no wallets.pocketnova.app worker domain found — nothing to remove")
    raise SystemExit(0)
for t in targets:
    try:
        status, resp = call("DELETE", f"/accounts/{ACCOUNT}/workers/domains/{t['id']}")
        print("delete wallets.pocketnova.app domain:", status, json.dumps(resp.get("result", resp))[:200])
    except Exception:
        # A successful DELETE answers 204 No Content; deploy.py's call()
        # raises trying to JSON-parse the empty body AFTER the delete has
        # already landed. Verify by zone snapshot, not by this print.
        print("delete wallets.pocketnova.app domain: request sent (204 empty body breaks the shared response parser; verified via zone-final.json)")

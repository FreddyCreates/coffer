#!/usr/bin/env python3
"""Snapshot pocketnova.app worker domains + DNS (names/types only) to a file."""
import json, sys
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)) if False else ".")
import os
sys.argv = [sys.argv[0]]
exec(open("deploy.py").read().split("def attach_domain")[0].split('if __name__')[0])

out = {"domains": [], "dns": []}
status, resp = call("GET", f"/accounts/{ACCOUNT}/workers/domains?zone_id={ZONE}")
for r in resp.get("result", []):
    out["domains"].append({"hostname": r.get("hostname"), "service": r.get("service")})
page = 1
while True:
    status, resp = call("GET", f"/zones/{ZONE}/dns_records?per_page=100&page={page}")
    for r in resp.get("result", []):
        out["dns"].append({"name": r.get("name"), "type": r.get("type"), "content": r.get("content"), "proxied": r.get("proxied")})
    info = resp.get("result_info", {})
    if page >= int(info.get("total_pages", 1)):
        break
    page += 1
dest = sys.argv[1] if len(sys.argv) > 1 else "zone-before.json"
# argv was reset above; use env instead
dest = os.environ.get("SNAP_DEST", "zone-before.json")
with open(dest, "w") as f:
    json.dump(out, f, indent=1)
print(f"{dest}: {len(out['domains'])} worker domains, {len(out['dns'])} dns records")

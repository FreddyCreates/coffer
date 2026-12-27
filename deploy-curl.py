#!/usr/bin/env python3
"""deploy.py with curl transport (urllib dies on this host's egress proxy — house lesson).
Protocol, bindings, metadata: byte-for-byte deploy.py. Only the HTTP carriage changes."""
import json, subprocess, sys, tempfile, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import urllib.request
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request
import deploy as D

def call_curl(method, path, data=None, content_type=None):
    url = D.BASE + path
    req = urllib.request.Request(url, data=data, method=method)
    if content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    args = ["curl", "-sS", "-X", method, url, "-w", "\n%{http_code}"]
    for k, v in req.header_items():
        args += ["-H", f"{k}: {v}"]
    tmp = None
    if data is not None:
        tmp = tempfile.NamedTemporaryFile(delete=False)
        tmp.write(data); tmp.close()
        args += ["--data-binary", "@" + tmp.name]
    try:
        out = subprocess.run(args, capture_output=True, timeout=240)
        raw = out.stdout.decode("utf-8", "replace")
        body, _, code = raw.rpartition("\n")
        status = int(code.strip())
        try:
            return status, json.loads(body)
        except Exception:
            return status, {"errors": [{"message": body[:400]}]}
    finally:
        if tmp: os.unlink(tmp.name)

D.call = call_curl
sys.exit(D.main())

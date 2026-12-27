#!/usr/bin/env python3
"""Deploy pocketnova-wallets to Cloudflare Workers via the API.

Patterned on vault/worker/deploy.py (the relay's deploy):
- Auth: the custom.cloudflare connector surrogate (token never on disk).
- The operator key and the service master key are generated once into
  ~/.pocketnova-wallets/ (0600) and uploaded as secret_text bindings.
  Their values are never printed.
- The model gateway's OpenRouter key is READ-ONLY here: the
  architect stages it himself into ~/.pocketnova-wallets/
  openrouter.key (0600). There is nothing to generate (a random
  value would be a fake key), so when the file is absent the
  WALLETS_OPENROUTER_KEY binding is simply omitted and the
  gateway door answers its named 503 until the file lands.
- The Coffer Keys Cloudflare tokens are READ-ONLY the same way:
  cf-master.key (the mint adapter's API-Tokens-Write bootstrap
  master) and cf-delivery.key (Workers Scripts Write, for
  delivering values into bound destination Workers), both staged
  by the architect from the Cloudflare dashboard, both 0600.
  Absent → binding omitted → not_issued / DELIVERY_NOT_CONFIGURED
  by name. This script never creates either file.
- The dedicated devnet RPC endpoint is READ-ONLY the same way:
  devnet-rpc.key holds the full provider URL (Helius / QuickNode /
  Alchemy devnet tier), staged by the architect, 0600. Absent →
  the COFFER_RPC_DEVNET_DEDICATED_URL binding is omitted and the
  devnet read rotation runs on the public endpoints alone;
  present → the endpoint heads that rotation. Never created
  here, never printed.
- The family-purse shared secret is read from the relay's secret file
  (~/.vault-novapocket/purse-secret, generated once by the relay
  deploy) and uploaded as the COFFER_PURSE_SECRET binding, so both
  doors share one secret. If that file is missing the deploy FAILS —
  it never invents a second secret. Its value is never printed.
- Usage: deploy.py [--migrate]  (--migrate only on the FIRST deploy:
  creates the SQLite Durable Object class via a migration tag.)
- deploy.py --attach-domain: attach coffer.pocketnova.app as a Workers
  custom domain to this script (run once, after the first deploy).
"""
import json
import os
import secrets
import sys
import urllib.request
import urllib.error

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

ACCOUNT = "b313d14c9b479cd98a7206da631a15aa"
ZONE = "1f9a7cef278c642092585e637e99bea6"  # pocketnova.app
SCRIPT = "pocketnova-wallets"
HOSTNAME = "coffer.pocketnova.app"
BASE = "https://api.cloudflare.com/client/v4"
HERE = os.path.dirname(os.path.abspath(__file__))
KEY_DIR = os.path.expanduser("~/.pocketnova-wallets")


def secret_file(name: str, generate) -> str:
    path = os.path.join(KEY_DIR, name)
    if os.path.exists(path):
        with open(path) as f:
            return f.read().strip()
    os.makedirs(KEY_DIR, mode=0o700, exist_ok=True)
    value = generate()
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(value + "\n")
    return value


def operator_key() -> str:
    return secret_file("operator.key", lambda: "sk_wal_operator_" + secrets.token_hex(24))


def master_key() -> str:
    return secret_file("master.key", lambda: secrets.token_hex(32))


def agent_key() -> str:
    # The in-Coffer agent's service key (Lane E): presented by the
    # KILN actor `coffer-agent` to CLAIM tasks — its only power.
    # Every act runs under a per-task token scoped to one task's
    # account. Generated once into the 0600 file, never printed.
    return secret_file("agent.key", lambda: "sk_agt_" + secrets.token_hex(24))


def openrouter_key() -> str | None:
    # OUR OpenRouter key for the model gateway (Lane H): Coffer is
    # the middleman — the Worker holds this key and account holders
    # call models with their own Coffer keys. Read-only, never
    # generated: the architect stages the real key into the 0600
    # file himself (the Secure Vault's connector copy can never be
    # written to a file, by the vault's design). Missing file →
    # None → the binding is omitted and the door stays at its
    # named 503. The value is never printed.
    path = os.path.join(KEY_DIR, "openrouter.key")
    if not os.path.exists(path):
        return None
    with open(path) as f:
        return f.read().strip()


RELAY_TOKEN_FILE = os.path.expanduser("~/.chain-relay/token")
RELAY_BASE = "https://chain-relay.medinatechlabs.net"


def relay_rpc_url(network: str) -> str:
    # The house RPC door (chain-relay v2) has two caller classes.
    # Coffer carries the SEND class token (reads + forwarding of
    # already-signed transactions through the door's landing race);
    # the read-class token remains for read-only consumers. The
    # chain-relay deploy owns both token files. A missing send-token
    # file falls back to the read token (v1 behavior); a missing
    # read token is a hard failure, never an invented token.
    import os
    path = "/home/hatch/.chain-relay/send-token"
    if not os.path.exists(path):
        path = RELAY_TOKEN_FILE
    with open(path) as f:
        return RELAY_BASE + "/" + f.read().strip() + "/" + network


PURSE_SECRET_FILE = os.path.expanduser("~/.vault-novapocket/purse-secret")


def purse_secret() -> str:
    # Read-only: the relay deploy owns generating this secret. A
    # missing file is a hard failure, not a chance to mint a second
    # secret the relay would not recognize.
    with open(PURSE_SECRET_FILE) as f:
        return f.read().strip()


def call(method: str, path: str, data: bytes | None = None, content_type: str | None = None):
    req = urllib.request.Request(BASE + path, data=data, method=method)
    if content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, "custom.cloudflare", allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode())
        except Exception:
            return e.code, {"errors": [{"message": "unparseable error body"}]}


def multipart(metadata: dict, script: bytes) -> tuple[bytes, str]:
    boundary = "----walletsdeploy" + secrets.token_hex(8)
    parts = []
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"metadata\"\r\n"
        f"Content-Type: application/json\r\n\r\n".encode()
        + json.dumps(metadata).encode()
        + b"\r\n"
    )
    parts.append(
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"worker.js\"; filename=\"worker.js\"\r\n"
        f"Content-Type: application/javascript+module\r\n\r\n".encode()
        + script
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


def attach_domain() -> int:
    status, resp = call(
        "PUT",
        f"/accounts/{ACCOUNT}/workers/domains",
        json.dumps({
            "environment": "production",
            "hostname": HOSTNAME,
            "service": SCRIPT,
            "zone_id": ZONE,
        }).encode(),
        "application/json",
    )
    print("domain attach:", status, json.dumps(resp.get("result", resp))[:300])
    return 0 if status in (200, 201) else 1


def set_schedules() -> int:
    """Attach the cron trigger the burner sweep runs on (every
    minute). Idempotent: PUT replaces the script's schedule set.
    The Worker's scheduled handler calls the Durable Object's
    internal sweep entry; expiry is also swept lazily per request,
    so a missing trigger degrades timeliness, never correctness.
    BODY SHAPE (measured 2026-11-15): this endpoint takes a BARE
    JSON array of schedules — the wrapped {"schedules": [...]}
    form is rejected with error 10026 "Could not parse request
    body", even though GET answers in the wrapped form."""
    status, resp = call(
        "PUT",
        f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/schedules",
        json.dumps([{"cron": "* * * * *"}]).encode(),
        "application/json",
    )
    print("schedules:", status, json.dumps(resp.get("result", resp))[:200])
    return 0 if status in (200, 201) else 1


def main() -> int:
    if "--attach-domain" in sys.argv:
        return attach_domain()
    if "--schedules" in sys.argv:
        return set_schedules()
    migrate = "--migrate" in sys.argv
    with open(os.path.join(HERE, "dist", "worker.js"), "rb") as f:
        script = f.read()
    bindings = [
        {"name": "WALLETS", "type": "durable_object_namespace", "class_name": "WalletsStore"},
        {"name": "WALLETS_MASTER_KEY", "type": "secret_text", "text": master_key()},
        {"name": "WALLETS_OPERATOR_KEY", "type": "secret_text", "text": operator_key()},
        {"name": "WALLETS_AGENT_KEY", "type": "secret_text", "text": agent_key()},
        {"name": "COFFER_PURSE_SECRET", "type": "secret_text", "text": purse_secret()},
        {"name": "COFFER_RPC_DEVNET_URL", "type": "secret_text", "text": relay_rpc_url("devnet")},
        {"name": "COFFER_RPC_MAINNET_URL", "type": "secret_text", "text": relay_rpc_url("mainnet")},
    ]
    # Fiat on-ramp template (production-wallets Phase 4): staged by
    # the operator at deploy time via the environment; absent = the
    # binding is omitted and the fiat door answers its named 503.
    onramp_template = os.environ.get("COFFER_ONRAMP_URL_TEMPLATE", "").strip()
    if onramp_template:
        bindings.append({"name": "COFFER_ONRAMP_URL_TEMPLATE", "type": "plain_text", "text": onramp_template})
        print("fiat on-ramp: template staged (fiat door configured)")
    else:
        print("fiat on-ramp: no template staged — the fiat door stays at its named 503")
    ork = openrouter_key()
    if ork:
        bindings.append({"name": "WALLETS_OPENROUTER_KEY", "type": "secret_text", "text": ork})
    print("model gateway key:", "staged" if ork else "not staged — the gateway door stays at its named 503")
    # Coffer Compute door (2026-11-27): the house compute door on
    # iron-01, reached through its own tunnel. The key lives with the
    # door (~/.coffer-compute/door.key, 0600); the URL is the door's
    # public hostname. When the key file is absent the bindings are
    # omitted and live compute stays at its named 503.
    compute_key_path = os.path.expanduser("~/.coffer-compute/door.key")
    if os.path.exists(compute_key_path):
        with open(compute_key_path) as f:
            compute_key = f.read().strip()
        bindings.append({"name": "COFFER_COMPUTE_DOOR_URL", "type": "secret_text", "text": "https://compute.medinatechlabs.net"})
        bindings.append({"name": "COFFER_COMPUTE_DOOR_KEY", "type": "secret_text", "text": compute_key})
        print("compute door: staged (live compute on)")
    else:
        print("compute door: key file absent — live compute stays at its named 503")
    # Coffer Keys Cloudflare bindings (2026-12-04): read-only, the
    # openrouter pattern. The operator stages the bootstrap master
    # (a Cloudflare token holding API Tokens Write and nothing
    # else) at ~/.pocketnova-wallets/cf-master.key and, when a
    # standing delivery credential is wanted, a Workers Scripts
    # Write token at ~/.pocketnova-wallets/cf-delivery.key — both
    # 0600, both his dashboard acts. Absent file → binding omitted
    # → the mint adapter reads not_issued and delivery reads
    # DELIVERY_NOT_CONFIGURED, by name, never faked. There is
    # nothing to generate here (a random value would be a fake
    # token), so this script never creates these files.
    for fname, binding in (("cf-master.key", "COFFER_CF_MASTER_TOKEN"), ("cf-delivery.key", "COFFER_CF_DELIVERY_TOKEN")):
        fpath = os.path.join(KEY_DIR, fname)
        if os.path.exists(fpath):
            with open(fpath) as f:
                bindings.append({"name": binding, "type": "secret_text", "text": f.read().strip()})
            print(f"coffer keys {binding}: staged")
        else:
            print(f"coffer keys {binding}: not staged — its door stays at its named refusal")
    # Solscan witness key (2026-12-09): the second-witness
    # cross-checks read Solscan's indexed data through its Pro
    # API v2, which needs an API key (a free Level 1 key covers
    # the core endpoints). The operator stages it at
    # ~/.pocketnova-wallets/solscan.key (0600, registered at
    # solscan.io/apis). Same pattern as the Coffer Keys files:
    # absent file → binding omitted → the witness reports
    # not_configured by name and claims nothing; the explorer
    # deep links and signature-complete receipts need no key.
    # There is nothing to generate here, so this script never
    # creates the file.
    solscan_path = os.path.join(KEY_DIR, "solscan.key")
    if os.path.exists(solscan_path):
        with open(solscan_path) as f:
            bindings.append({"name": "COFFER_SOLSCAN_API_KEY", "type": "secret_text", "text": f.read().strip()})
        print("solscan witness COFFER_SOLSCAN_API_KEY: staged")
    else:
        print("solscan witness COFFER_SOLSCAN_API_KEY: not staged — the witness stays at its named not_configured")
    # Dedicated devnet RPC endpoint (Monday-demo pass, 2026-12-19):
    # the demo note's prescribed cure for the devnet 503s is a
    # dedicated provider endpoint (Helius / QuickNode / Alchemy
    # devnet tier) instead of the shared public rotation alone.
    # The endpoint URL is READ-ONLY here, staged by the architect
    # at ~/.pocketnova-wallets/devnet-rpc.key (0600) — the file
    # holds the full provider URL (it may carry the provider API
    # key in its path/query). Same pattern as the Solscan key:
    # absent file → binding omitted → the devnet rotation runs on
    # the public endpoints alone; present → the URL stages as
    # COFFER_RPC_DEVNET_DEDICATED_URL and HEADS the devnet read
    # rotation (health-scored like any pool member). There is
    # nothing to generate here (a random value would be a fake
    # endpoint), so this script never creates the file. Its value
    # is never printed.
    devnet_rpc_path = os.path.join(KEY_DIR, "devnet-rpc.key")
    if os.path.exists(devnet_rpc_path):
        with open(devnet_rpc_path) as f:
            bindings.append({"name": "COFFER_RPC_DEVNET_DEDICATED_URL", "type": "secret_text", "text": f.read().strip()})
        print("dedicated devnet RPC COFFER_RPC_DEVNET_DEDICATED_URL: staged")
    else:
        print("dedicated devnet RPC COFFER_RPC_DEVNET_DEDICATED_URL: not staged — devnet reads run on the public rotation alone")
    # House account id (house admin screen, 2026-12-23): the
    # registry's bootstrap marker. house-register.mjs recorded the
    # house account at ~/.pocketnova-wallets/house-account.json —
    # this reads ONLY its account_id field (the api_key in the same
    # file never leaves it) and stages it as a PLAIN binding: the
    # id is not a secret (it appears in audit records) and the
    # registry serves it only behind the operator key. Absent file
    # → binding omitted → the registry counts only accounts marked
    # in the data (POST /v1/admin/house).
    house_account_path = os.path.join(KEY_DIR, "house-account.json")
    if os.path.exists(house_account_path):
        with open(house_account_path) as f:
            house_account_id = json.load(f).get("account_id", "")
        if house_account_id:
            bindings.append({"name": "COFFER_HOUSE_ACCOUNT_ID", "type": "plain_text", "text": house_account_id})
            print("house account COFFER_HOUSE_ACCOUNT_ID: staged")
        else:
            print("house account COFFER_HOUSE_ACCOUNT_ID: not staged — house-account.json carries no account_id")
    else:
        print("house account COFFER_HOUSE_ACCOUNT_ID: not staged — no house-account.json on this host")
    # Agent-pay (x402) door (the architect's decision, 2026-12-24):
    # the three settings open since Dec 17 are closed — facilitator
    # Sendapay SUBMIT, a dedicated production receiving wallet,
    # $0.005 per call. The values are staged at
    # ~/.pocketnova-wallets/agentpay.json (written when the
    # receiving wallet was created; its payto is that wallet's
    # address). All-or-nothing, like the door itself: any required
    # field missing → no AGENTPAY bindings → the door keeps
    # refusing AGENTPAY_NOT_CONFIGURED by name. A facilitator auth
    # value, if one is ever required, stages as its own secret
    # file (agentpay-facilitator.key) and never rides the JSON.
    agentpay_path = os.path.join(KEY_DIR, "agentpay.json")
    agentpay = None
    if os.path.exists(agentpay_path):
        with open(agentpay_path) as f:
            agentpay = json.load(f)
    ap_required = ("facilitator_url", "payto", "price_raw", "asset", "network")
    if agentpay and all(str(agentpay.get(k, "")).strip() for k in ap_required):
        bindings.append({"name": "COFFER_AGENTPAY_FACILITATOR_URL", "type": "plain_text", "text": str(agentpay["facilitator_url"]).strip()})
        bindings.append({"name": "COFFER_AGENTPAY_PAYTO", "type": "plain_text", "text": str(agentpay["payto"]).strip()})
        bindings.append({"name": "COFFER_AGENTPAY_PRICE_RAW", "type": "plain_text", "text": str(agentpay["price_raw"]).strip()})
        bindings.append({"name": "COFFER_AGENTPAY_ASSET", "type": "plain_text", "text": str(agentpay["asset"]).strip()})
        bindings.append({"name": "COFFER_AGENTPAY_NETWORK", "type": "plain_text", "text": str(agentpay["network"]).strip()})
        if str(agentpay.get("facilitator_label", "")).strip():
            bindings.append({"name": "COFFER_AGENTPAY_FACILITATOR_LABEL", "type": "plain_text", "text": str(agentpay["facilitator_label"]).strip()})
        if str(agentpay.get("daily_cap", "")).strip():
            bindings.append({"name": "COFFER_AGENTPAY_DAILY_CAP", "type": "plain_text", "text": str(agentpay["daily_cap"]).strip()})
        print("agent-pay COFFER_AGENTPAY_*: staged (facilitator + receiving wallet + price + asset + network)")
    else:
        print("agent-pay COFFER_AGENTPAY_*: not staged — agentpay.json absent or incomplete; the door stays at AGENTPAY_NOT_CONFIGURED")
    ap_auth_path = os.path.join(KEY_DIR, "agentpay-facilitator.key")
    if os.path.exists(ap_auth_path):
        with open(ap_auth_path) as f:
            bindings.append({"name": "COFFER_AGENTPAY_FACILITATOR_AUTH", "type": "secret_text", "text": f.read().strip()})
        print("agent-pay COFFER_AGENTPAY_FACILITATOR_AUTH: staged")
    # Math engine (2026-12-24): the Python service at
    # math.medinatechlabs.net that computes the operating
    # minimums. Its URL stages at ~/.pocketnova-wallets/
    # math-engine.url (a plain URL, not a secret). Absent → no
    # binding → the minimums panel names the engine not staged
    # and shows no figures.
    math_engine_path = os.path.join(KEY_DIR, "math-engine.url")
    if os.path.exists(math_engine_path):
        with open(math_engine_path) as f:
            math_engine_url = f.read().strip()
        if math_engine_url:
            bindings.append({"name": "COFFER_MATH_ENGINE_URL", "type": "plain_text", "text": math_engine_url})
            print("math engine COFFER_MATH_ENGINE_URL: staged")
        else:
            print("math engine COFFER_MATH_ENGINE_URL: not staged — math-engine.url is empty")
    else:
        print("math engine COFFER_MATH_ENGINE_URL: not staged — no math-engine.url on this host")
    metadata: dict = {
        "main_module": "worker.js",
        "compatibility_date": "2025-06-01",
        "bindings": bindings,
    }
    if migrate:
        metadata["migrations"] = {"tag": "v1", "new_sqlite_classes": ["WalletsStore"]}
    body, ctype = multipart(metadata, script)
    status, resp = call("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}", body, ctype)
    print("upload:", status)
    if status != 200:
        print(json.dumps(resp)[:800])
        return 1
    status, resp = call(
        "POST",
        f"/accounts/{ACCOUNT}/workers/scripts/{SCRIPT}/subdomain",
        json.dumps({"enabled": True}).encode(),
        "application/json",
    )
    print("subdomain:", status, json.dumps(resp.get("result", resp))[:200])
    if set_schedules() != 0:
        print("WARNING: cron trigger not attached — burner expiry relies on the lazy per-request sweep until deploy.py --schedules succeeds")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

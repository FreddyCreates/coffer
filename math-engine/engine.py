#!/usr/bin/env python3
"""Coffer math engine — coffer-math/2 (Phase 0, 2026-12-24).

Every minimum, rent, fee, price and derived-rate figure Coffer
(and, on the wiring sequence, the house's other lanes) shows is
computed HERE — in Python, from live chain reads — never as an
inline constant or hand arithmetic in a product. The stale-rent
lesson is the defect this kills: the tree once priced rent at
890,880 lamports from a constant while the chain said 329,600.

Phase 0 (the Sendapay lane's measured audit, 2026-12-24) is the
bar this version is built to clear: /minimums p95 < 5s and
>= 99% success on BOTH networks. coffer-math/1 failed it
measurably — 5 sequential UNCACHED reads per request through
the rotating egress proxy, 4 attempts x 15s sleeps: 1 success
in 8 calls, 142.9s when it landed. The fixes, in the audit's
order:

1. CACHING + FRESHNESS DISCIPLINE (the root cause). Every figure
   is cached with a per-kind TTL (rent 1h — it moves on
   governance timescales; priority median 20s; base fee 5m;
   price 30s; balance 30s), refreshed by a background thread
   before it goes stale-soft, and served with its provenance:
   value, slot, read time, AGE, and a stale flag. A failed
   refresh serves the last true value WITH ITS AGE NAMED (the
   incumbent adapter's discipline — beaten here on provenance:
   the adapter serves its last value silently, the engine
   prints the age beside it). Refuse-don't-invent is
   unchanged: a figure with no true read behind it at all is
   a 503 naming the figure, never a guess.
   SERVE-STALE-WHILE-REVALIDATE (2026-12-24, the Sendapay
   lane's measured finding): v2's first cut still let a
   request that found a figure past its soft TTL pay for the
   refresh synchronously — cold-window first calls measured
   7–11s against a warm p95 of 0.26s/1.45s, so a consumer
   had to bound the engine at 2s and treat it as a second
   source. Now a caller NEVER waits on a refresh: past the
   soft TTL the last true value serves immediately (age +
   stale flag honest) and the refresh runs in the
   background, landing behind the answer. The only blocking
   read left is a figure with NO cached value at all — the
   cold start, where refuse-don't-invent leaves nothing true
   to serve.
2. ENDPOINT HYGIENE + THE HOUSE RPC DOOR. solana-devnet-rpc
   .publicnode.com is REMOVED (proven 404 weeks before this
   audit; it sat in the devnet list poisoning every other read
   set). The engine's FIRST read path is the house RPC door
   (chain-relay on this host, 127.0.0.1:8941, read class) —
   one home for RPC reads: a localhost call with health-routed
   keyed upstreams, immune to the egress-proxy rotation that
   made v1's public-endpoint reads a lottery. House keyed
   endpoints can still be staged per network via
   MATH_RPC_MAINNET_URL / MATH_RPC_DEVNET_URL, and the public
   clusters remain as the last resort.
3. SOL/USD PRICE READ — POOL-DERIVED FIRST (2026-12-24, the
   named follow-on that closes Phase 0's last open limit):
   the spot price is derived ON-CHAIN from the Raydium AMM v4
   SOL/USDC pool's vault reserves, read through the house RPC
   door (read path 1) — never the egress proxy. The pool was
   chosen on live liquidity evidence, not habit (survey
   2026-12-24: ~$9.30M of reserves; the runner-up, a Raydium
   CLMM SOL/USDC pool, held ~$0.32M in its vaults). The math
   is an exact rational in the engine: integer reserves in,
   integer cents out (round-half-up). The old off-chain
   ladder (Jupiter -> CoinGecko -> Binance) remains as
   CORROBORATION and FALLBACK: while the pool serves, the
   ladder's figure rides beside it in the derivation, and a
   divergence beyond the named band (100 bps — the pool's own
   25 bps swap fee makes small gaps ordinary) is printed to
   the journal and NAMED in the answer; the pool figure
   serves, never an average of the two. /credit-rate
   un-gates on the pool rung: it consumes the exact integer
   cents whenever the pool serves.
4. CREDIT-RATE DERIVATION — POST /credit-rate: an integer-exact
   served twin of the facilitator's deriveRateCredits
   (milli-credits = ceil(gas x priceCents x 13 / 1,000,000);
   credits rendered milliToCredits-style), fed by the engine's
   own typical-gas and price reads.
5. BALANCE READS — POST /balance, and /minimums accepts an
   `address` and reads the balance itself (the caller-supplied
   balance is still accepted and is NAMED as caller-supplied).
6. ARBITRARY RENT SIZES — POST /rent takes any size list
   (0 wallet, 82 mint, 165 token account, program sizes).
7. PAYLOAD-PRICED FEE — POST /fee-for-message prices a
   caller-supplied compiled message via getFeeForMessage: the
   honest bridge between typical and judged figures, for quotes.

NEVER the engine's business (the audit's boundary, respected):
payload-derived judgments, protocol rule arithmetic (the x1.30
injection rule, split equality, caps, policy) — those stay
where they are judged, bit-for-bit local.

Hosting (the chain-relay shape): a stdlib Python service on
this host, 127.0.0.1:8944, systemd unit coffer-math-engine
(Restart=always, enabled, restore-listed), published through
its own Cloudflare tunnel as https://math.medinatechlabs.net
— Medinatech is the data home. Operate/update: see README.md
in this directory (the repo is the source of record; the
running copy is deployed from it).

Reads (all live, cached per the discipline above):
- getMinimumBalanceForRentExemption [size] -> rent, any size
- getLatestBlockhash + a minimal compiled transfer message
  priced by getFeeForMessage               -> the base fee
- getRecentPrioritizationFees              -> the priority market
- getBalance                               -> named balances
- getSlot                                  -> provenance
- the SOL/USDC pool's vault reserves (via the
  house RPC door); the price ladder as
  corroboration/fallback                    -> SOL/USD
"""

import base64
import json
import os
import sys
import threading
import time
import urllib.request
from decimal import ROUND_HALF_UP, Decimal, localcontext
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PUBLIC_ENDPOINTS = {
    "mainnet": [
        "https://api.mainnet-beta.solana.com",
        "https://solana-rpc.publicnode.com",
    ],
    # solana-devnet-rpc.publicnode.com REMOVED (Phase 0 gap 2):
    # proven 404 long before the audit; it poisoned every
    # devnet read set it rode in.
    "devnet": [
        "https://api.devnet.solana.com",
    ],
}

RELAY_BASE = os.environ.get("MATH_RPC_DOOR_BASE", "http://127.0.0.1:8941")
RELAY_TOKEN_FILE = os.environ.get("MATH_RPC_DOOR_TOKEN_FILE", "/home/hatch/.chain-relay/token")
NETWORKS = ("mainnet", "devnet")


def _endpoints(network: str):
    """The read path for one network, as (url, label) pairs —
    the label is what provenance may print; a URL carrying a
    token is NEVER labeled by itself.

    FIRST: the house RPC door (chain-relay, 127.0.0.1:8941) —
    the fleet's own authenticated JSON-RPC door, whose read
    allowlist covers every figure this engine reads. It is a
    localhost call: no egress proxy, no rotating credential,
    and its upstreams are health-routed keyed endpoints. This
    is the "one home for RPC reads" the Phase 0 order shapes
    the engine for, and it is why the engine can clear the bar
    while the public egress is in a dead window.
    THEN: a house keyed endpoint staged per network
    (MATH_RPC_MAINNET_URL / MATH_RPC_DEVNET_URL), then the
    public clusters via the egress proxy."""
    out = []
    try:
        with open(RELAY_TOKEN_FILE) as f:
            token = f.read().strip()
        if token:
            out.append((f"{RELAY_BASE}/{token}/{network}", "chain-relay (house RPC door)"))
    except OSError:
        pass
    env_url = os.environ.get(f"MATH_RPC_{network.upper()}_URL")
    if env_url:
        out.append((env_url, env_url))
    for url in PUBLIC_ENDPOINTS[network]:
        out.append((url, url))
    return out


# The reference compute budget a typical venue transaction is
# priced against when estimating its priority fee. An input to
# the estimate, named in the output — not a chain figure.
REFERENCE_CU = 200_000

PORT = int(os.environ.get("MATH_ENGINE_PORT", "8944"))
SOL_MINT = "So11111111111111111111111111111111111111112"
USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

# The SOL/USD price pool (Phase 0 follow-on, 2026-12-24):
# Raydium AMM v4 SOL/USDC, chosen on live liquidity evidence
# read through the house RPC door — reserves ~$9.30M (77,479
# SOL / 4,648,467 USDC at survey) against ~$0.32M of vault
# value in the runner-up Raydium CLMM SOL/USDC pool. The
# offsets were NOT trusted from memory: they were located by
# byte-scan of the live account (the mints sit at 400/432,
# the vaults at 336/368) and are RE-VALIDATED on every read —
# the mint bytes at their offsets must be wrapped SOL and
# USDC, the decimals 9 and 6, each vault token account's own
# mint field must match its side. A layout change or a wrong
# account refuses the rung instead of pricing from garbage.
PRICE_POOL = {
    "venue": "raydium-amm-v4",
    "address": "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2",
    "account_len": 752,
    "coin_decimals_off": 32,
    "pc_decimals_off": 40,
    "coin_vault_off": 336,
    "pc_vault_off": 368,
    "coin_mint_off": 400,
    "pc_mint_off": 432,
}

# The divergence band between the pool price and the ladder,
# in basis points. The AMM's own 25 bps swap fee makes gaps
# inside ~25 bps ordinary (its no-arbitrage band); 100 bps
# sits far above that noise and far below any wrong-pool
# error. Beyond it, the divergence is logged loudly (journal)
# and named in the served figure — the two prices are never
# averaged into a third, invented one.
PRICE_DIVERGENCE_BAND_BPS = 100

# Freshness discipline (Phase 0 gap 1/6): the soft TTL is how
# long a figure serves as fresh; past it the figure serves
# STALE-WHILE-REVALIDATE — the last true value answers at once
# with stale=true and its true age while a background refresh
# lands the next value behind it. A caller never waits on a
# refresh. A figure with NO true read behind it is refused by
# name. The TTL is the freshness contract callers judge by —
# it is printed in the README's figure table.
TTL = {
    "rent": {"soft": 3600},
    "base_fee": {"soft": 300},
    "priority": {"soft": 20},
    "price": {"soft": 30},
    "balance": {"soft": 30},
}


def _b58decode(s: str) -> bytes:
    alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    n = 0
    for ch in s:
        n = n * 58 + alphabet.index(ch)
    raw = n.to_bytes((n.bit_length() + 7) // 8, "big") if n else b""
    pad = len(s) - len(s.lstrip("1"))
    return b"\x00" * pad + raw


def _b58encode(raw: bytes) -> str:
    alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    n = int.from_bytes(raw, "big")
    out = ""
    while n > 0:
        n, r = divmod(n, 58)
        out = alphabet[r] + out
    pad = len(raw) - len(raw.lstrip(b"\x00"))
    return "1" * pad + (out or "1")


def _shortvec(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def _minimal_transfer_message(blockhash_b58: str) -> str:
    """A compiled legacy message: one System transfer of 1
    lamport between two fixed accounts under a third payer —
    the smallest real shape getFeeForMessage will price."""
    system = bytes(32)
    payer = _b58decode("11111111111111111111111111111111")
    dest = _b58decode("11111111111111111111111111111112")
    blockhash = _b58decode(blockhash_b58)
    msg = bytearray()
    msg += bytes([1, 0, 1])                    # header: 1 signer, 0 ro-signed, 1 ro-unsigned
    msg += _shortvec(3)                        # keys: payer, dest, system
    msg += payer + dest + system
    msg += blockhash
    msg += _shortvec(1)                        # one instruction
    msg += bytes([2])                          # program index (system)
    msg += _shortvec(2) + bytes([0, 1])        # accounts: payer, dest
    data = (2).to_bytes(4, "little") + (1).to_bytes(8, "little")
    msg += _shortvec(len(data)) + data
    return base64.b64encode(bytes(msg)).decode()


FOUNTAIN = os.environ.get(
    "EGRESS_PROXY_FOUNTAIN", "/home/hatch/workspace/raceproxy/.egress-proxy.current")


def _proxy_arg():
    """The CURRENT egress proxy as a curl --proxy value, read
    from the fountain per call (the credential rotates every
    ~2 minutes; a captured value 407s). None when no fountain
    value is readable — curl then rides the ambient path."""
    try:
        with open(FOUNTAIN) as f:
            proxy = f.read().strip()
        return proxy or None
    except OSError:
        return None


def _http(url, data=None, timeout=8):
    """One HTTP call through curl — the fleet's proven transport
    under the rotating egress proxy. Python's urllib does not
    forward proxy credentials into the CONNECT tunnel on this
    platform (measured: 407 on every call while curl with the
    same fountain value answers), so the engine rides curl like
    every other house service that survives the rotation.
    Returns the decoded body; raises on transport failure."""
    import subprocess

    cmd = ["curl", "-s", "-m", str(timeout), "-w", "\n%{http_code}"]
    if "://127.0.0.1" in url or "://localhost" in url:
        # Loopback (the house RPC door) NEVER rides the egress
        # proxy: the call is local, and the door's URL carries
        # its class token, which no proxy may ever see.
        cmd += ["--noproxy", "*"]
    else:
        proxy = _proxy_arg()
        if proxy:
            cmd += ["--proxy", proxy]
    if data is not None:
        cmd += ["-H", "content-type: application/json", "--data-binary", "@-"]
    cmd.append(url)
    proc = subprocess.run(cmd, input=data, capture_output=True, timeout=timeout + 5)
    out = proc.stdout.decode("utf-8", "replace")
    if proc.returncode != 0:
        raise RuntimeError(f"curl exit {proc.returncode}: {proc.stderr.decode('utf-8', 'replace')[:120]}")
    body, _, code = out.rpartition("\n")
    if not code.strip().isdigit() or int(code) >= 400:
        raise RuntimeError(f"http {code.strip() or '?'} from {url}")
    return body


def _rpc(endpoints, method, params, timeout=8):
    """One JSON-RPC call, endpoints in order; returns (result,
    source_label) or raises with every endpoint's answer named
    (by label — a token-carrying URL never prints)."""
    errors = []
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    for url, label in endpoints:
        try:
            body = json.loads(_http(url, data=payload, timeout=timeout))
            if isinstance(body, dict) and body.get("result") is not None:
                return body["result"], label
            errors.append(f"{label}: {str(body)[:120]}")
        except Exception as e:  # noqa: BLE001 - the next endpoint is the answer
            errors.append(f"{label}: {type(e).__name__}: {str(e)[:100]}")
    raise RuntimeError(f"{method} failed on every endpoint: {'; '.join(errors)}")


class Refusal(Exception):
    """A figure the engine will not state: no true read has
    ever landed behind it. Named, never invented."""

    def __init__(self, figure: str, detail: str):
        super().__init__(figure)
        self.figure = figure
        self.detail = detail


# ----------------------------------------------------------------
# The figure cache (Phase 0 gap 1). One entry per (kind, network,
# param): the value, the slot it was read at, when, and from
# where. A background thread keeps hot figures inside their soft
# TTL so the request path is a cache read. A request that finds
# a figure past soft TTL serves the last true value IMMEDIATELY
# (stale=true, true age) and kicks a deduplicated background
# refresh — serve-stale-while-revalidate; no caller ever waits
# on a refresh. A failed refresh leaves the last true value
# serving with its age growing. The only synchronous read on
# the request path is a figure with no cached value at all
# (cold start): it fetches once, or refuses by name.
# ----------------------------------------------------------------

_cache: dict = {}
_cache_lock = threading.Lock()
_hot: set = set()  # keys the refresher keeps warm
_refreshing: set = set()  # keys with a background refresh in flight


def _fetch(kind: str, network: str, param):
    """The raw read behind one cache key. Returns (value, slot,
    source). Raises on failure — the cache layer decides what a
    failure means."""
    endpoints = _endpoints(network)
    if kind == "rent":
        value, src = _rpc(endpoints, "getMinimumBalanceForRentExemption", [int(param)])
        slot, _ = _rpc(endpoints, "getSlot", [])
        return int(value), int(slot), src
    if kind == "base_fee":
        bh, src = _rpc(endpoints, "getLatestBlockhash", [])
        fee, _ = _rpc(endpoints, "getFeeForMessage", [_minimal_transfer_message(bh["value"]["blockhash"])])
        return int(fee["value"]), int(bh["value"]["lastValidBlockHeight"]), src
    if kind == "priority":
        prio, src = _rpc(endpoints, "getRecentPrioritizationFees", [])
        samples = sorted(int(p.get("prioritizationFee", 0)) for p in (prio or []) if int(p.get("prioritizationFee", 0)) > 0)
        median = samples[len(samples) // 2] if samples else 0
        slot = int(prio[-1]["slot"]) if prio else None
        return median, slot, src
    if kind == "balance":
        bal, src = _rpc(endpoints, "getBalance", [str(param)])
        return int(bal["value"]), int(bal["context"]["slot"]), src
    if kind == "price":
        return _fetch_price()
    raise RuntimeError(f"unknown figure kind {kind}")


def _relay_endpoint(network: str):
    """The house RPC door as the ONLY endpoint — for reads
    whose whole point is that they never ride the egress
    proxy (the pool price). Raises when the door's token is
    unreadable: the rung fails by name and the ladder serves."""
    try:
        with open(RELAY_TOKEN_FILE) as f:
            token = f.read().strip()
    except OSError as e:
        raise RuntimeError(f"house RPC door token unreadable: {e}") from e
    if not token:
        raise RuntimeError("house RPC door token file is empty")
    return [(f"{RELAY_BASE}/{token}/{network}", "chain-relay (house RPC door)")]


def _fetch_price_pool():
    """Rung 1 of the price: SOL/USD derived ON-CHAIN from the
    named pool's vault reserves, read through the house RPC
    door ONLY (never the egress proxy). Returns (price float,
    slot, source, detail) — the detail carries the exact
    rational's inputs and the integer-exact cents, so /price
    and /credit-rate serve the derivation, not just a number.
    Every structural fact is re-validated on every read; any
    mismatch refuses the rung (the ladder then serves, named)."""
    p = PRICE_POOL
    endpoints = _relay_endpoint("mainnet")
    res, _ = _rpc(endpoints, "getAccountInfo", [p["address"], {"encoding": "base64"}])
    value = (res or {}).get("value")
    if not value:
        raise RuntimeError(f"pool account {p['address']} not found on mainnet")
    slot = int(res["context"]["slot"])
    data = base64.b64decode(value["data"][0])
    if len(data) != p["account_len"]:
        raise RuntimeError(f"pool account length {len(data)} != {p['account_len']} — layout changed, refusing the rung")
    coin_dec = int.from_bytes(data[p["coin_decimals_off"]:p["coin_decimals_off"] + 8], "little")
    pc_dec = int.from_bytes(data[p["pc_decimals_off"]:p["pc_decimals_off"] + 8], "little")
    if data[p["coin_mint_off"]:p["coin_mint_off"] + 32] != _b58decode(SOL_MINT):
        raise RuntimeError("pool coin mint is not wrapped SOL at its offset — refusing the rung")
    if data[p["pc_mint_off"]:p["pc_mint_off"] + 32] != _b58decode(USDC_MINT):
        raise RuntimeError("pool pc mint is not USDC at its offset — refusing the rung")
    if (coin_dec, pc_dec) != (9, 6):
        raise RuntimeError(f"pool decimals {coin_dec}/{pc_dec} != 9/6 — refusing the rung")
    coin_vault = _b58encode(data[p["coin_vault_off"]:p["coin_vault_off"] + 32])
    pc_vault = _b58encode(data[p["pc_vault_off"]:p["pc_vault_off"] + 32])
    multi, _ = _rpc(endpoints, "getMultipleAccounts", [[coin_vault, pc_vault], {"encoding": "base64"}])
    slot = max(slot, int(multi["context"]["slot"]))
    raws = []
    for i, v in enumerate(multi["value"]):
        if not v:
            raise RuntimeError("a pool vault account is missing — refusing the rung")
        td = base64.b64decode(v["data"][0])
        expect = _b58decode(SOL_MINT) if i == 0 else _b58decode(USDC_MINT)
        if len(td) < 72 or td[0:32] != expect:
            raise RuntimeError("a pool vault's mint field does not match its side — refusing the rung")
        raws.append(int.from_bytes(td[64:72], "little"))
    coin_raw, pc_raw = raws
    if coin_raw <= 0 or pc_raw <= 0:
        raise RuntimeError("a pool vault reads empty — refusing the rung")
    # The spot price as an EXACT rational: USDC per SOL =
    # (pc_raw / 10^pc_dec) / (coin_raw / 10^coin_dec). The
    # cents figure rounds that rational half-up in pure
    # integer arithmetic — no float ever touches the money.
    num = pc_raw * 10 ** coin_dec
    den = coin_raw * 10 ** pc_dec
    with localcontext() as ctx:
        ctx.prec = 50
        price = Decimal(num) / Decimal(den)
    cents = (200 * num + den) // (2 * den)
    detail = {
        "kind": "onchain_pool_spot",
        "venue": p["venue"],
        "pool": p["address"],
        "read": "getAccountInfo + getMultipleAccounts via chain-relay (house RPC door) only — no egress proxy",
        "coin": {"mint": SOL_MINT, "vault": coin_vault, "raw": coin_raw, "decimals": coin_dec},
        "pc": {"mint": USDC_MINT, "vault": pc_vault, "raw": pc_raw, "decimals": pc_dec},
        "formula": "price_usd = (pc_raw / 10^pc_decimals) / (coin_raw / 10^coin_decimals) as an exact rational; price_cents_exact rounds it half-up in integers",
        "price_cents_exact": cents,
    }
    source = f"{p['venue']} SOL/USDC pool {p['address']} via chain-relay (house RPC door)"
    return float(price), slot, source, detail


def _fetch_price_ladder():
    """The off-chain SOL/USD ladder (money-core/fx.mjs's
    discipline): Jupiter -> CoinGecko -> Binance; the first
    rung that answers a sane price wins and is NAMED as the
    source. Since the pool rung landed, this ladder is the
    corroboration and the fallback — not the price of first
    resort, and the only price path that rides the proxy."""
    rungs = []
    try:
        j = json.loads(_http(f"https://lite-api.jup.ag/price/v2?ids={SOL_MINT}", timeout=8))
        price = float(j["data"][SOL_MINT]["price"])
        if price > 0:
            return price, None, "jupiter"
        rungs.append("jupiter: non-positive")
    except Exception as e:  # noqa: BLE001
        rungs.append(f"jupiter: {type(e).__name__}: {str(e)[:80]}")
    try:
        j = json.loads(_http("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", timeout=8))
        price = float(j["solana"]["usd"])
        if price > 0:
            return price, None, "coingecko"
        rungs.append("coingecko: non-positive")
    except Exception as e:  # noqa: BLE001
        rungs.append(f"coingecko: {type(e).__name__}: {str(e)[:80]}")
    try:
        j = json.loads(_http("https://api.binance.com/api/v3/ticker/price?symbol=SOLUSDT", timeout=8))
        price = float(j["price"])
        if price > 0:
            return price, None, "binance"
        rungs.append("binance: non-positive")
    except Exception as e:  # noqa: BLE001
        rungs.append(f"binance: {type(e).__name__}: {str(e)[:80]}")
    raise RuntimeError("SOL/USD ladder failed: " + "; ".join(rungs))


def _fetch_price():
    """SOL/USD, rung order: (1) the pool-derived on-chain read
    through the house RPC door; (2) the off-chain ladder — as
    CORROBORATION while the pool serves (its figure and the
    divergence ride in the derivation), and as FALLBACK when
    the pool rung fails (the failure is named in the detail).
    A pool-vs-ladder divergence beyond
    PRICE_DIVERGENCE_BAND_BPS is printed to the journal and
    named in the served figure; the pool figure serves —
    the two are never averaged into an invented third price.
    Both rungs down = the figure refuses, as always."""
    pool = None
    pool_err = None
    try:
        pool = _fetch_price_pool()
    except Exception as e:  # noqa: BLE001 - the ladder is the answer
        pool_err = f"{type(e).__name__}: {str(e)[:160]}"
    ladder = None
    ladder_err = None
    try:
        ladder = _fetch_price_ladder()
    except Exception as e:  # noqa: BLE001 - the pool may still serve
        ladder_err = f"{type(e).__name__}: {str(e)[:160]}"
    if pool is not None:
        value, slot, source, detail = pool
        if ladder is not None:
            lprice, _, lrung = ladder
            div = abs(Decimal(str(value)) - Decimal(str(lprice))) / Decimal(str(lprice)) * 10000
            div_bps = int(div.quantize(Decimal("1"), rounding=ROUND_HALF_UP))
            corr = {
                "source": lrung,
                "price_usd": lprice,
                "divergence_bps": div_bps,
                "band_bps": PRICE_DIVERGENCE_BAND_BPS,
                "within_band": div_bps <= PRICE_DIVERGENCE_BAND_BPS,
            }
            if div_bps > PRICE_DIVERGENCE_BAND_BPS:
                corr["status"] = ("DIVERGENT — the pool figure serves; the ladder figure is "
                                  "named here, never averaged into the served price")
                print(f"coffer-math: PRICE DIVERGENCE pool={value} ladder({lrung})={lprice} "
                      f"divergence={div_bps}bps band={PRICE_DIVERGENCE_BAND_BPS}bps — serving the pool figure",
                      file=sys.stderr, flush=True)
            detail["corroboration"] = corr
        else:
            detail["corroboration"] = {
                "status": "ladder unavailable — the pool figure serves uncorroborated",
                "detail": ladder_err,
            }
        return value, slot, source, detail
    if ladder is not None:
        lprice, lslot, lrung = ladder
        return lprice, lslot, lrung, {
            "pool_rung": {
                "status": "unavailable — the ladder serves as fallback",
                "detail": pool_err,
            }
        }
    raise RuntimeError(f"SOL/USD failed on every rung — pool: {pool_err}; ladder: {ladder_err}")


def _refresh_now(key):
    """Run one refresh for a key NOW (the caller owns the
    thread). Deduplicated through _refreshing: at most one
    fetch per key is ever in flight, whoever asked — the
    refresher loop or a request that found the figure stale.
    A failed refresh leaves the last true value in place; its
    age, named at read time, is the failure's receipt."""
    kind, network, param = key
    with _cache_lock:
        if key in _refreshing:
            return
        _refreshing.add(key)
    try:
        entry = _entry_from_fetch(_fetch(kind, network, param))
        with _cache_lock:
            _cache[key] = entry
    except Exception:  # noqa: BLE001 - last true value stands, age named at read
        pass
    finally:
        with _cache_lock:
            _refreshing.discard(key)


def _entry_from_fetch(res):
    """Build a cache entry from a _fetch result: (value, slot,
    source), plus an optional fourth element — a detail dict
    carrying the figure's derivation (today: the price's pool
    reserves and exact cents), which serving routes surface
    beside the provenance."""
    entry = {"value": res[0], "slot": res[1], "source": res[2], "read_at": time.time()}
    if len(res) > 3 and res[3] is not None:
        entry["detail"] = res[3]
    return entry


def _refresh_async(key):
    """Kick a background refresh for a key (no-op when one is
    already in flight). The caller never waits on it."""
    with _cache_lock:
        if key in _refreshing:
            return
    threading.Thread(target=_refresh_now, args=(key,), daemon=True).start()


def figure(kind: str, network: str, param=None, want: str = ""):
    """Read one figure through the cache. Returns the entry:
    {value, slot, source, read_at, age_seconds, stale}. A
    caller NEVER waits on a refresh: fresh serves fresh; past
    the soft TTL the last true value serves at once with
    stale=true and its true age while a background refresh
    lands behind it. Raises Refusal only when no true value
    has ever been read — the cold start, where the request
    path makes the one synchronous first read (or refuses)."""
    key = (kind, network, param)
    now = time.time()
    with _cache_lock:
        _hot.add(key)
        entry = _cache.get(key)
    soft = TTL[kind]["soft"]
    if entry is not None:
        age = now - entry["read_at"]
        if age <= soft:
            return {**entry, "age_seconds": round(age, 3), "stale": False}
        # Serve-stale-while-revalidate: the last true value
        # answers immediately, its age and stale flag in plain
        # sight — the caller judges freshness from the numbers
        # (the incumbent adapter's discipline, beaten on
        # provenance: it serves its last value silently). The
        # refresh runs behind the answer, never in front of it.
        _refresh_async(key)
        return {**entry, "age_seconds": round(age, 3), "stale": True}
    # Cold start: nothing true to serve. The one blocking case
    # the discipline allows — fetch the first read now, or
    # refuse by name. Never invent.
    try:
        fresh = _entry_from_fetch(_fetch(kind, network, param))
        with _cache_lock:
            _cache[key] = fresh
        return {**fresh, "age_seconds": round(time.time() - fresh["read_at"], 3), "stale": False}
    except Exception as e:  # noqa: BLE001
        raise Refusal(want or kind, f"{kind} read failed and no true value has ever been read for it: {str(e)[:240]}") from e


def _refresher():
    """Keep hot figures inside their soft TTL so the request
    path stays a cache read. One pass every 10 seconds; each
    refresh goes through the same deduplicated path a stale
    read kicks, so a key is never fetched twice at once. A
    failed refresh leaves the last true value (and its growing
    age) in place — the request path names the staleness."""
    while True:
        try:
            now = time.time()
            with _cache_lock:
                keys = list(_hot)
                snapshot = dict(_cache)
            for key in keys:
                kind = key[0]
                entry = snapshot.get(key)
                if entry is None or now - entry["read_at"] > TTL[kind]["soft"]:
                    _refresh_now(key)
        except Exception:  # noqa: BLE001 - the refresher never dies
            pass
        time.sleep(10)


def _prov(entry):
    return {
        "slot": entry["slot"],
        "source": entry["source"],
        "read_at_ms": int(entry["read_at"] * 1000),
        "age_seconds": entry["age_seconds"],
        "stale": entry["stale"],
    }


def _typical(network: str):
    """The typical per-transaction fee from cached figures:
    live base fee + median priority at the reference CU."""
    base = figure("base_fee", network, want="base fee")
    prio = figure("priority", network, want="priority median")
    priority_typical = int(prio["value"]) * REFERENCE_CU // 1_000_000
    return base, prio, priority_typical, int(base["value"]) + priority_typical


def compute_minimums(body: dict):
    network = body.get("network", "mainnet")
    if network not in NETWORKS:
        return 400, {"error": f"unknown network {network!r}", "networks": list(NETWORKS)}
    needs_token = body.get("needs_token_account")
    sponsor = body.get("sponsor") or {}
    try:
        rent_wallet = figure("rent", network, 0, want="wallet rent (0 bytes)")
        rent_token = figure("rent", network, 165, want="token account rent (165 bytes)")
        base, prio, priority_typical, per_tx_typical = _typical(network)
        # The balance: engine-read when an address is named
        # (Phase 0 gap 5), caller-supplied otherwise — and the
        # answer NAMES which.
        balance = body.get("balance_lamports")
        balance_source = "caller_supplied" if isinstance(balance, int) else None
        balance_entry = None
        if body.get("address"):
            balance_entry = figure("balance", network, str(body["address"]), want="wallet balance")
            balance = int(balance_entry["value"])
            balance_source = "engine_read"
    except Refusal as r:
        return 503, {"error": "figure refused", "figure": r.figure, "detail": r.detail}
    operating = int(rent_wallet["value"]) + per_tx_typical + (int(rent_token["value"]) if needs_token else 0)
    evaluation = None
    if isinstance(balance, int):
        shortfall = max(0, operating - balance)
        evaluation = {
            "balance_lamports": balance,
            "balance_source": balance_source,
            "operating_minimum_lamports": operating,
            "shortfall_lamports": shortfall,
            "state": "ready" if shortfall == 0 else "below_minimum",
        }
    sponsor_eval = None
    if sponsor.get("provisioned"):
        per_tx_cap = int(sponsor.get("per_tx_cap_lamports") or 0)
        sponsor_eval = {
            "provisioned": True,
            "per_tx_cap_lamports": per_tx_cap,
            "covers_network_fee": per_tx_cap >= per_tx_typical,
            "covers_token_account_rent": per_tx_cap >= per_tx_typical + int(rent_token["value"]),
            "note": "Sponsor coverage is judged per act at build time by Coffer's policy judge; these are the cap comparisons against the live figures above.",
        }
    return 200, {
        "engine": "coffer-math/2",
        "runtime": "python",
        "network": network,
        "slot": rent_wallet["slot"],
        "reads": {
            "rent_exempt_0_bytes": rent_wallet["value"],
            "rent_exempt_165_bytes": rent_token["value"],
            "base_fee_1_signature": base["value"],
            "prioritization_median_micro_lamports_per_cu": prio["value"],
            "reference_compute_units": REFERENCE_CU,
        },
        "provenance": {
            "rent_exempt_0_bytes": _prov(rent_wallet),
            "rent_exempt_165_bytes": _prov(rent_token),
            "base_fee_1_signature": _prov(base),
            "prioritization_median": _prov(prio),
            **({"balance": _prov(balance_entry)} if balance_entry else {}),
        },
        "minimums": {
            "wallet_rent_exempt_lamports": rent_wallet["value"],
            "token_account_rent_lamports": rent_token["value"],
            "per_tx_base_fee_lamports": base["value"],
            "per_tx_priority_typical_lamports": priority_typical,
            "per_tx_typical_fee_lamports": per_tx_typical,
            "operating_minimum_lamports": operating,
            "needs_token_account": needs_token,
        },
        "evaluation": evaluation,
        "sponsor": sponsor_eval,
    }


def compute_rent(body: dict):
    network = body.get("network", "mainnet")
    if network not in NETWORKS:
        return 400, {"error": f"unknown network {network!r}", "networks": list(NETWORKS)}
    sizes = body.get("sizes")
    if not isinstance(sizes, list) or not sizes or len(sizes) > 16 or any(not isinstance(s, int) or s < 0 for s in sizes):
        return 400, {"error": "sizes must be a list of 1..16 non-negative byte sizes"}
    try:
        out = {}
        for s in sizes:
            e = figure("rent", network, s, want=f"rent ({s} bytes)")
            out[str(s)] = {"lamports": e["value"], "provenance": _prov(e)}
    except Refusal as r:
        return 503, {"error": "figure refused", "figure": r.figure, "detail": r.detail}
    return 200, {"engine": "coffer-math/2", "network": network, "rent_exempt": out}


def compute_balance(body: dict):
    network = body.get("network", "mainnet")
    if network not in NETWORKS:
        return 400, {"error": f"unknown network {network!r}", "networks": list(NETWORKS)}
    address = body.get("address")
    if not isinstance(address, str) or not address:
        return 400, {"error": "address is required"}
    try:
        e = figure("balance", network, address, want="balance")
    except Refusal as r:
        return 503, {"error": "figure refused", "figure": r.figure, "detail": r.detail}
    return 200, {"engine": "coffer-math/2", "network": network, "address": address,
                 "lamports": e["value"], "provenance": _prov(e)}


def compute_price(body: dict):  # noqa: ARG001 - one pair today
    try:
        e = figure("price", "mainnet", want="SOL/USD price")
    except Refusal as r:
        return 503, {"error": "figure refused", "figure": r.figure, "detail": r.detail}
    detail = e.get("detail") or {}
    if isinstance(detail.get("price_cents_exact"), int):
        cents = detail["price_cents_exact"]
        cents_basis = "integer-exact from the pool reserves (see derivation)"
    else:
        cents = int((Decimal(str(e["value"])) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        cents_basis = "decimal-rounded from the served figure"
    out = {"engine": "coffer-math/2", "pair": "SOL/USD", "price_usd": e["value"],
           "price_cents": cents, "cents_basis": cents_basis, "provenance": _prov(e)}
    if detail:
        out["derivation"] = detail
    return 200, out


def _milli_to_credits(milli: int) -> str:
    """The facilitator's milliToCredits, exactly: whole =
    milli div 1000; a 3-digit fraction, trailing zeros trimmed,
    omitted when zero."""
    neg = milli < 0
    v = -milli if neg else milli
    whole, frac = divmod(v, 1000)
    if frac == 0:
        body = str(whole)
    else:
        body = f"{whole}.{frac:03d}".rstrip("0").rstrip(".")
    return f"-{body}" if neg else body


def compute_credit_rate(body: dict):
    """The served twin of deriveRateCredits (facilitator):
    credits = gasLamports/1e9 SOL x solUsd x 1.30 / 0.001 USD,
    integer-exact — milli-credits = ceil(gas x priceCents x 13 /
    1,000,000). Gas defaults to the engine's typical per-tx fee
    on the named network; the price is the engine's
    pool-derived read (the ladder corroborates and falls
    back). Every input is named with its provenance."""
    network = body.get("network", "mainnet")
    if network not in NETWORKS:
        return 400, {"error": f"unknown network {network!r}", "networks": list(NETWORKS)}
    try:
        price = figure("price", "mainnet", want="SOL/USD price")
        price_detail = price.get("detail") or {}
        if isinstance(price_detail.get("price_cents_exact"), int):
            # The pool rung serves: the derivation's own
            # integer-exact cents, no float round-trip.
            price_cents = price_detail["price_cents_exact"]
        else:
            price_cents = int((Decimal(str(price["value"])) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
        gas = body.get("gas_lamports")
        gas_source = "caller_supplied"
        base = prio = None
        if not isinstance(gas, int):
            base, prio, _pt, per_tx_typical = _typical(network)
            gas = per_tx_typical
            gas_source = "engine_typical"
    except Refusal as r:
        return 503, {"error": "figure refused", "figure": r.figure, "detail": r.detail}
    if gas <= 0 or price_cents <= 0:
        credits = "0"
        milli = 0
    else:
        milli = -(-gas * price_cents * 13 // 1_000_000)  # ceil for positive ints
        credits = _milli_to_credits(milli)
    return 200, {
        "engine": "coffer-math/2",
        "network": network,
        "gas_lamports": gas,
        "gas_source": gas_source,
        "sol_price_cents": price_cents,
        "margin": "x1.30",
        "milli_credits": milli,
        "credits": credits,
        "formula": "milli-credits = ceil(gas_lamports x sol_price_cents x 13 / 1,000,000); credits = milli-credits / 1000 (the facilitator's deriveRateCredits, integer-exact)",
        "provenance": {"price": _prov(price),
                       **({"price_derivation": price_detail} if price_detail else {}),
                       **({"base_fee": _prov(base), "priority": _prov(prio)} if base else {})},
    }


def compute_fee_for_message(body: dict):
    """getFeeForMessage on a CALLER-SUPPLIED compiled message —
    the bridge between typical and judged figures, for quotes
    (Phase 0 gap 7). Not cached: the figure belongs to the
    payload. The judge's own payload-derived figures never route
    here — this prices shapes for quoting; nothing settles on it."""
    network = body.get("network", "mainnet")
    if network not in NETWORKS:
        return 400, {"error": f"unknown network {network!r}", "networks": list(NETWORKS)}
    message = body.get("message_base64")
    if not isinstance(message, str) or not message:
        return 400, {"error": "message_base64 is required"}
    try:
        fee, src = _rpc(_endpoints(network), "getFeeForMessage", [message])
        slot, _ = _rpc(_endpoints(network), "getSlot", [])
    except Exception as e:  # noqa: BLE001
        return 503, {"error": "figure refused", "figure": "fee for message", "detail": str(e)[:300]}
    return 200, {"engine": "coffer-math/2", "network": network,
                 "fee_lamports": int(fee["value"]), "slot": int(slot), "source": src}


ROUTES = {
    "/minimums": compute_minimums,
    "/rent": compute_rent,
    "/balance": compute_balance,
    "/price": compute_price,
    "/credit-rate": compute_credit_rate,
    "/fee-for-message": compute_fee_for_message,
}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # quiet; the journal is not a log sink
        pass

    def _send(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ("/", "/health"):
            with _cache_lock:
                cached = len(_cache)
            self._send(200, {"ok": True, "service": "coffer-math-engine", "engine": "coffer-math/2",
                             "runtime": "python", "data_home": "medinatechlabs.net",
                             "cached_figures": cached, "routes": ["GET /health"] + [f"POST {r}" for r in ROUTES] + ["POST /capture"]})
        else:
            self._send(404, {"error": "not found", "routes": ["GET /health"] + [f"POST {r}" for r in ROUTES]})

    def do_POST(self):
        if self.path == "/capture":
            # The house webhook-receiver test door: records the
            # last delivery (headers + body) so a Coffer trigger
            # delivery can be verified off the wire, byte for
            # byte, by an independent receiver — the proof
            # harness for the hybrid signature format. The
            # payload is a signed webhook, public by design;
            # nothing secret is ever posted here.
            try:
                length = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(length)
                record = {
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": raw.decode("utf-8", "replace"),
                }
                with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "last-capture.json"), "w") as f:
                    json.dump(record, f)
                self._send(200, {"ok": True, "captured": len(raw)})
            except Exception as e:  # noqa: BLE001
                self._send(500, {"error": "capture failed", "detail": f"{type(e).__name__}: {e}"[:200]})
            return
        handler = ROUTES.get(self.path)
        if handler is None:
            self._send(404, {"error": "not found", "routes": ["GET /health"] + [f"POST {r}" for r in ROUTES] + ["POST /capture"]})
            return
        try:
            length = int(self.headers.get("content-length") or 0)
            body = json.loads(self.rfile.read(length).decode() or "{}")
        except Exception:
            self._send(400, {"error": "body must be JSON"})
            return
        try:
            status, obj = handler(body)
        except Exception as e:  # noqa: BLE001 - the engine names its faults
            status, obj = 500, {"error": "engine fault", "detail": f"{type(e).__name__}: {e}"[:300]}
        self._send(status, obj)


if __name__ == "__main__":
    # Pre-warm the figures every caller needs, on both networks,
    # so the first request is already a cache read.
    for _net in NETWORKS:
        for _kind, _param in (("rent", 0), ("rent", 165), ("base_fee", None), ("priority", None)):
            _hot.add((_kind, _net, _param))
    _hot.add(("price", "mainnet", None))
    threading.Thread(target=_refresher, daemon=True).start()
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()

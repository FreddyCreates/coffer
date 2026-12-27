# Coffer math engine — operation & update guide

The house math engine: every minimum, rent, fee, price and
derived-rate figure Coffer shows is computed here, in Python,
from live chain reads — never as an inline constant or hand
arithmetic in a product. Engine id: `coffer-math/2`.

**Source of record:** this directory, in the Coffer repository
on the house forge (`auro/coffer`, branch `ship-coffer` while
the ship line runs; the engine ships with the tree). The running
copy on the host is deployed FROM this source — never edit the
running copy; edit here, commit, push, read back, then deploy.

## What it serves

| Route | Figure | Read behind it |
|---|---|---|
| `POST /minimums` | operating minimum panel (wallet rent, token-account rent, per-tx typical fee, shortfall vs a balance, sponsor cap comparisons) | cached chain figures (below) |
| `POST /rent` | rent-exempt minimum for arbitrary byte sizes (0 wallet · 82 mint · 165 token account · program sizes) | `getMinimumBalanceForRentExemption` |
| `POST /balance` | a named address's lamports | `getBalance` |
| `POST /price` | SOL/USD | **pool-derived first**: the Raydium AMM v4 SOL/USDC pool's vault reserves, read on-chain through the house RPC door (path 1) as an exact rational — integer reserves in, integer cents out. The off-chain ladder (Jupiter → CoinGecko → Binance) corroborates and is the fallback; a pool-vs-ladder divergence beyond 100 bps is printed to the journal and named in the answer's `derivation` — the pool figure serves, never an average |
| `POST /credit-rate` | the facilitator's `deriveRateCredits` as a served, integer-exact twin (ceil(gas × priceCents × 13 / 1,000,000) milli-credits) | typical-gas read + the price figure (pool-derived cents consumed exactly when the pool rung serves — the route un-gates on it) |
| `POST /fee-for-message` | the base fee for a caller-supplied compiled message (quotes; nothing settles on it) | `getFeeForMessage` |
| `POST /capture` | the house webhook-receiver test door (records the last delivery for byte-exact signature verification) | — |
| `GET /health` | liveness + cache census | — |

Every figure answers with provenance: value, slot, source,
read time, **age**, and a stale flag. A figure with no true
read behind it is **refused by name** (503) — the engine never
invents a number.

## Freshness discipline

| Figure | Soft TTL | Past TTL |
|---|---|---|
| rent (any size) | 1 h | serve-stale-while-revalidate (below) |
| base fee | 5 min | same |
| priority median | 20 s | same |
| SOL/USD price | 30 s | same |
| balance | 30 s | same |

A background refresher thread keeps every requested figure
inside its soft TTL, so the request path is a cache read
(measured 2026-12-24 after the Phase 0 rework: /minimums
10/10 both networks, p95 0.26s mainnet / 1.45s devnet —
`probe.py` is the harness; the Phase 0 bar is p95 < 5s and
≥ 99% success over a day of probes on both networks).

**Serve-stale-while-revalidate:** a caller NEVER waits on a
refresh. Past the soft TTL, the last true value answers
immediately with `stale: true` and its true age while a
deduplicated background refresh (at most one fetch per
figure in flight) lands the next value behind the answer; a
failed refresh leaves the last true value serving, its age
growing in plain sight. The only blocking read is a figure
with no cached value at all — the cold start — which fetches
its first read or refuses by name. (Added 2026-12-24 on the
Sendapay lane's measurement: cold-window first calls had
taken 7–11s when a past-TTL read paid for its refresh
synchronously.)

## Read path

1. **The house RPC door (chain-relay)** — `http://127.0.0.1:8941/<read-token>/<network>`,
   token read per call from `~/.chain-relay/token` (0600; the
   token never appears in any response or log — provenance
   prints the label `chain-relay (house RPC door)`). Localhost:
   no egress proxy, health-routed keyed upstreams. Its read
   allowlist covers every chain figure above.
2. Optional keyed endpoints per network: `MATH_RPC_MAINNET_URL`
   / `MATH_RPC_DEVNET_URL` environment.
3. The public clusters (mainnet: api.mainnet-beta +
   solana-rpc.publicnode.com; devnet: api.devnet.solana.com —
   `solana-devnet-rpc.publicnode.com` is REMOVED, proven 404)
   via curl through the rotating egress proxy (fountain file
   `~/workspace/raceproxy/.egress-proxy.current`, re-read per
   call). HTTP rides **curl** deliberately: Python's urllib
   does not forward proxy credentials into the CONNECT tunnel
   on this platform (measured 407s while curl answers).

The SOL/USD price's FIRST rung no longer rides path 3: it is
derived on-chain from the Raydium AMM v4 SOL/USDC pool
(`58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2` — chosen
2026-12-24 on live evidence, ~$9.30M of reserves against the
runner-up CLMM pool's ~$0.32M of vault value) read through
path 1, the house RPC door, with every structural fact
(mints, decimals, vault mint fields) re-validated on every
read. The off-chain ladder (path 3) remains as corroboration
and fallback: when the egress window is shut, the ladder
fails by name in the derivation and the pool figure serves
alone — the price, and with it `/credit-rate`, no longer
stalls on the proxy. When both rungs answer, a divergence
beyond 100 bps (the pool's own swap fee is 25 bps, so small
gaps are its no-arbitrage band) is logged loudly and named
in the figure; the pool price serves unaveraged.

## Run / update (no Auro required)

- Service: `coffer-math-engine.service` — systemd, `Restart=always`,
  **enabled**, unit source in the fleet system repo
  (`~/workspace/system/coffer-math-engine.service`) and named in
  `restore-boot-units.sh` (survives reboot + VM replacement).
  Listens on `127.0.0.1:8944`.
- Public door: `https://math.medinatechlabs.net` via the
  dedicated tunnel `cloudflared-math.service` (tunnel
  `coffer-math`; also enabled + restore-listed). Coffer calls
  the engine through this door (`COFFER_MATH_ENGINE_URL`,
  staged at deploy time from `~/.pocketnova-wallets/math-engine.url`).
- Deploy an update:
  1. Edit `engine.py` here; commit + push to the forge; read the
     branch back (`git ls-remote`) — the push is not done until
     the read-back matches.
  2. `cp math-engine/engine.py ~/workspace/coffer-math-engine/engine.py`
  3. `sudo systemctl restart coffer-math-engine`
  4. Verify: `curl -s http://127.0.0.1:8944/health` (engine id),
     then `python3 math-engine/probe.py --rounds 10` — both
     networks 200, p95 in the low seconds or better.
- Logs: `journalctl -u coffer-math-engine -f`. The engine is
  stdlib-only Python 3 — no pip installs, no build step.

## The boundary (do not cross)

Payload-derived judgments and protocol rule arithmetic NEVER
route here (the Sendapay audit's ruling): the facilitator's
payload gas, the ×1.30 injection rule, split equality, caps,
and policy judgments stay bit-for-bit local to their judges.
The engine owns chain state and live prices — inputs, not
verdicts.

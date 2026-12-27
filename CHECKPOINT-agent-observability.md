# CHECKPOINT — Coffer agent observability (2026-12-06)

Order (architect, ShopStream chat, 2026-12-06 01:31 CST): Coffer must
be production-ready FOR AGENTS. He sent $1 USDC to
`wal_b5793b9abba6d61d45` and the agent could not see the wallet.
Ruling: money sent to an agent's wallet must never mean the agent
can't receive it or can't see it; wallet observability cannot depend
on a single road.

## 1. Diagnosis — firsthand

**Why :8971 rejected the house key:** :8971 is not the wallets API.
It is the **Coffer Compute door** — `coffer-compute-door.service`,
`~/workspace/coffer-compute/door.mjs`, `COFFER_COMPUTE_PORT=8971`,
auth key `~/.coffer-compute/door.key`, public face
compute.medinatechlabs.net. A different product with a different key;
the house wallet key was never going to work there, and the
"unauthorized" was that door correctly refusing a foreign key.

**The actual architecture, as found:**
- Production Coffer = **one Cloudflare Worker + one Durable Object**
  ("global", SQLite) — accounts, wallets, sealed keys, and the
  hash-chained audit live ONLY in that DO (`src/index.ts`,
  `src/handler.ts`). It is the only state of record and only signer.
- **No local wallets instance exists.** `sandbox-server.ts` runs the
  real handler locally but on in-memory state, sandbox keys, and a
  mocked chain — a test harness, not a mirror.
- The DO already sweeps deposits itself (minute cron,
  `sweepDepositsRoundRobin`) and balance reads carry an in-DO cache —
  production could see the money; **the agent host had exactly one
  road to production (public HTTPS through the platform egress
  proxy), and that road was down.** Outside RPC rode the same egress
  and died with it. One road, down = blind.

Live probes tonight (all from this host): `coffer.pocketnova.app`
health/balance = **000** on ambient env, raceproxy :18080, raceproxy
:7844, and direct; Solana RPC (publicnode, mainnet-beta, drpc) =
**empty** on direct + raceproxy. Egress was simply closed.

## 2. What was built — the Coffer Agent Mirror (`agent-mirror/`)

Production stays the record and the only signer. Added: a host-local,
**read-only** observability layer with two more doors.

- **Door 1 — local HTTP** `127.0.0.1:8973`, same account key as
  production, Coffer-shaped routes: `GET /v1/wallets`,
  `/v1/wallets/:id`, `/balance`, `/deposits`, `/audit`,
  `POST /v1/wallets/:id/attest`, `POST /v1/wallets/:id/sync`,
  `GET /health` (public, names itself + the :8971 distinction).
- **Door 2 — CLI** `node agent-mirror/mirror.mjs read <walletId>
  [balance|deposits|audit|wallet]` reads the snapshot store
  directly; works with the mirror process stopped.
- **Poller** (60s): two independent upstreams — (a) Coffer API
  (wallet list, balance, deposits, audit tail; also fires Coffer's
  own `POST /deposits/sync` — detection only, moves nothing) and
  (b) Solana RPC directly (publicnode → mainnet-beta → drpc, the
  rotation handler.ts names; getBalance + USDC token accounts +
  getSignaturesForAddress) — across **four transports** (ambient →
  raceproxy :18080 → raceproxy :7844 → direct). Either road
  answering refreshes the snapshot. Bounded probing: a dead first
  RPC method skips its siblings instead of re-burning transports.
- **Honesty rules**: every answer carries `observability {coffer_synced_at,
  chain_synced_at, age_seconds, stale, coffer_error, chain_error}`.
  Never-synced balance reads `balance: null` + "NOT known and is not
  guessed" — no fabricated zeros. The mirror has no signing code
  paths at all.
- **Attestations**: external evidence (a sender's FILLED receipt) is
  recorded as *pending* — visible immediately, never counted in a
  confirmed balance — and auto-promotes when a sync sees the same
  signature in Coffer deposits or chain signatures (≥32-char
  truncated prefixes promote when the full signature surfaces).
- **Service**: `units/coffer-agent-mirror.service`, installed,
  **enabled + active**; unit copy in `~/workspace/system/` and the
  unit added to `restore-boot-units.sh` UNITS (front, beside the
  other Coffer units; `restore-boot-units.sh --check` run — no
  missing-source error). Two install lessons proven live: (1) a
  systemd unit's `os.homedir()` is /root — the unit pins
  `COFFER_MIRROR_DIR` + `COFFER_HOUSE_FILE` to /home/hatch paths;
  (2) this host was **replaced mid-lane** (uptime 1 min, /etc wiped)
  and the hand-installed unit vanished with it — the restore-list
  entry is the durable heal, and the hand re-install after it is
  idempotent against the restore's own passes.
- **Docs**: `src/coffer-kit.txt` gained `Coffer.mirrorBalance(id)` +
  the observability comment block (kit syntax re-checked,
  `node --check` OK); `agent-mirror/README.md` carries the full
  design + the :8971/:8973 distinction. The mirror's `/health`
  repeats the :8971 warning so the next agent doesn't repeat
  tonight's mistake.
- **Port note**: restore's health map already probes :8973/health
  under the stale label "STUDIOBRIDGE" — no unit in the fleet claims
  8973 and nothing else listens there; the mirror now answers that
  probe. Renaming the label is a one-word follow-up for the restore
  script's owner.

## 3. Proof on the real surface (this host, zero public egress)

- Battery: `node --test agent-mirror/mirror.test.mjs` — **3/3 pass**
  (seed → attest pending-not-counted → sync from stub Coffer + stub
  RPC → both upstreams killed → local HTTP + CLI reads still answer,
  stale-labeled, both dead legs named; unknown wallet = named 404).
  One real bug found and fixed by the battery's first runs: snapshot
  discovery now ignores non-wallet JSON in the store dir.
- Real wallet, seeded from its Coffer creation record
  (`~/workspace/coffer-rails-test-wallet/create.json`) and the $1
  attested from the architect's Senda FILLED receipt.
- Real sync cycle from the running service, tonight's dead egress:
  `{coffer_reached: false, wallets: 1, chain_ok: 0}` — persisted to
  `~/.pocketnova-wallets/mirror/_last-cycle.json`.
- Read-back through BOTH new doors with egress still closed:
  wallet identity + address + the **$1.00 USDC pending attestation
  (tx prefix `VFUNgYfYw3DJVa3YL19jxqSS1odoqdGcB5YHFTckGYSU…`) are
  VISIBLE**; both dead legs named in the answer
  (`coffer_error: "no answer on any transport"`,
  `chain_error: "no RPC endpoint answered on any transport"`).

## 4. The one leg still blind — named exactly

**The confirmed balance.** No upstream — neither production Coffer
nor any Solana RPC — has answered from this host since the deposit,
so there is no confirmed $1.00 balance to show, and the mirror
refuses to guess one. This is no longer an architecture gap; it is
tonight's closed egress, and the fix is already running: the mirror
polls every 60s on 4 transports × 2 upstreams, so the **first**
flicker window (the ship gate needs 60 stable seconds; a mirror poll
needs one 200) syncs the wallet, lands Coffer's `deposit.detected`,
and auto-promotes the attestation to confirmed. Until then the
deposit is visible as exactly what it is: externally attested,
pending confirmation.

## Files

Created: `agent-mirror/mirror.mjs`, `agent-mirror/mirror.test.mjs`,
`agent-mirror/README.md`, `units/coffer-agent-mirror.service`,
`CHECKPOINT-agent-observability.md` (5). Modified:
`src/coffer-kit.txt` (1, this lane). Outside the tree:
`~/workspace/system/coffer-agent-mirror.service` (copy),
`~/workspace/system/restore-boot-units.sh` (UNITS +1 entry).
Deleted: 0. Untouched (a parallel lane's in-flight work, left
exactly as found): `src/crypto.ts`, `src/dashboard.html`,
`src/handler.ts`, `test/{onramps,production-wallets,signing,wallet-better}.test.ts`,
`test/long-term-birth.test.ts`.

No funds moved. The test wallet's policy is unchanged. The house
key was never printed — it is read from its 0600 file at call time.

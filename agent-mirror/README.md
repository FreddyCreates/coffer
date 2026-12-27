# Coffer Agent Mirror — agent-grade wallet observability

**The ruling it implements** (architect, 2026-12-06 01:31 CST): money
sent to an agent's wallet must never mean the agent can't receive it
or can't **see** it. Banks have outages; Coffer exists to beat that.
Wallet observability cannot depend on a single road.

## The night that proved the need

2026-12-06 01:21 CST the architect sent **$1.00 USDC** to the Coffer
rails-test wallet `wal_b5793b9abba6d61d45`
(`DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7`). The send FILLED.
The agent on this host could not see it, for three separate reasons:

1. **Production Coffer doors timed out** — `coffer.pocketnova.app`
   from this host rides the platform egress proxy, which was
   accepting connections and answering nothing.
2. **Outside Solana RPC timed out the same way** — same egress.
3. **The "local Coffer door" :8971 answered `unauthorized`** —
   because :8971 is not the wallets API at all. It is the **Coffer
   Compute door** (`~/workspace/coffer-compute/door.mjs`, key file
   `~/.coffer-compute/door.key`), a different product. The wallets
   API has never had a local instance: production is one Cloudflare
   Worker + one Durable Object, and that DO is the only state of
   record. (The tree's `sandbox-server.ts` runs the real handler
   locally, but against in-memory state with sandbox keys and a
   mocked chain — a test harness, not a mirror.)

One road, and it was down. This mirror is roads two and three.

## The doors now

| Door | Address | Auth | State |
|---|---|---|---|
| 0 — production | `https://coffer.pocketnova.app/v1/wallets/:id/balance` (+ `/deposits`, `/audit`) | account key | **the record** — only signer, only state of record |
| 1 — mirror HTTP | `http://127.0.0.1:8973/v1/wallets/:id/balance` (+ `/deposits`, `/audit`, `/v1/wallets`) | same house/account key | last-known snapshot, labeled |
| 2 — mirror CLI | `node agent-mirror/mirror.mjs read <walletId> [balance\|deposits\|audit\|wallet]` | local file access | the snapshot store itself — works even with the mirror process stopped |
| 3 — notifications | `GET http://127.0.0.1:8973/v1/notifications` or `node agent-mirror/mirror.mjs notifications` | same house/account key (HTTP) | the agent's inbox: one durable notification per confirmed deposit |

## How it stays honest

- The mirror **never signs, never builds, never moves funds.** Its
  only upstream write is firing Coffer's own `POST /deposits/sync`
  (detection: reads chain, chains findings, moves nothing).
- It polls **two independent upstreams** — the Coffer API and Solana
  RPC directly (publicnode → mainnet-beta → drpc, the rotation
  `src/handler.ts` names) — across **four transports** (ambient env →
  raceproxy :18080 → raceproxy :7844 → direct), the egress-queue
  hardening pattern. Either road answering refreshes the snapshot.
- Every answer carries `observability: {source, synced_at,
  age_seconds, stale, coffer_error, chain_error}`. A stale balance
  says so. A wallet known only from its creation record says
  `balance: null` and **"NOT known and is not guessed"** — never a
  fabricated zero.
- **Attestations**: external evidence (a sender's FILLED receipt) is
  recorded via `POST /v1/wallets/:id/attest` or the CLI as a
  *pending* attestation — visible immediately, never counted in a
  confirmed balance — and promotes to confirmed only when a sync
  sees the same signature in Coffer's deposits or in chain
  signatures (a ≥32-char truncated prefix from a screenshot also
  promotes when the full signature surfaces).
- **Notifications**: being able to SEE a deposit is not the same as
  being TOLD. When a sync confirms money — a deposit newly landing
  in Coffer's records, or an attestation promoted — the mirror
  records one notification per (wallet, signature) in a durable
  store (`_notifications.json`, newest last) and serves it at
  `GET /v1/notifications` / the `notifications` CLI verb. The
  notified set persists across restarts: the same deposit never
  notifies twice.

## Run it

```bash
node agent-mirror/mirror.mjs serve        # HTTP door + 60s poller (systemd: units/coffer-agent-mirror.service)
node agent-mirror/mirror.mjs sync-once    # one poll cycle, JSON receipt on stdout
node agent-mirror/mirror.mjs import-seed ~/workspace/coffer-rails-test-wallet/create.json
node agent-mirror/mirror.mjs attest <walletId> <signature> USDC 1000000 "Senda FILLED receipt"
node agent-mirror/mirror.mjs read <walletId> balance
node agent-mirror/mirror.mjs notifications   # the agent inbox: confirmed-deposit notifications
node --test agent-mirror/mirror.test.mjs  # battery: stubs both upstreams, kills them, reads survive
```

Config (env): `COFFER_MIRROR_DIR` (default `~/.pocketnova-wallets/mirror`),
`COFFER_HOUSE_FILE` (default `~/.pocketnova-wallets/house-account.json`),
`COFFER_BASE`, `COFFER_MIRROR_PORT` (8973), `COFFER_MIRROR_RPC`,
`COFFER_MIRROR_POLL_MS`, `COFFER_MIRROR_COFFER_TIMEOUT_S`,
`COFFER_MIRROR_RPC_TIMEOUT_S`, `COFFER_MIRROR_WALLET_CONCURRENCY`
(4), `COFFER_MIRROR_MAX_SOCKETS` (8), `COFFER_MIRROR_BREAKER_MS`
(60000). Snapshots are 0600 files; the store
directory is 0700. The house key is read from its file at call time
and never logged.

## Transport discipline (2026-12-23 pooled rebuild)

The first build made every upstream call by spawning a `curl`
child process, and fired sync cycles on a bare interval. Under
slow egress a cycle took minutes, cycles stacked, and each stacked
cycle spawned its own curl fan-out across 39 wallets × 4
transports — dozens of curl processes, measurably loading the
host. The rebuild keeps every contract (snapshot shape,
notification semantics, doors, CLI) and replaces the machinery:

- **Pooled native HTTP only** — zero curl processes. Keep-alive
  agents with capped sockets per transport; HTTPS via CONNECT
  tunnels through the proxy transports, plain HTTP absolute-form,
  `NO_PROXY` honored, ambient proxy read from the process env.
- **Single-flight cycles** — a poll tick that finds a cycle in
  flight coalesces onto it (counted at `GET /health` →
  `cycle.coalesced_ticks`); cycles never stack.
- **Bounded wallet pool** — wallets sync 4 at a time, never
  serially, never unbounded.
- **Circuit breakers** — a transport that fails is skipped for a
  cooldown instead of being re-burned on every call; a leg that
  fails on every transport marks the leg dark for the cooldown,
  so a dead network costs one probe sweep per window, not one
  per wallet.
- **Batched chain reads** — a wallet's `getBalance` +
  `getSignaturesForAddress` + `getTokenAccountsByOwner` ride one
  JSON-RPC batch request per endpoint attempt.
- **Known-down Coffer leg is not re-burned** — when the cycle's
  wallet-list call fails on all transports, per-wallet Coffer
  calls are skipped for that cycle; the chain leg still runs.

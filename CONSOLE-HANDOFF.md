# Coffer — console room hand-off

For the Operator Console lane: what a Coffer room can show today, from
which reads, and what does not exist yet. **Read state only. No toggles**
— per the standing console pattern (the VaultNet room's rule): charging
flips and key operations are deploy/operator acts, not console buttons.

## Identity

- Product: **Coffer** — the wallets & vaults API
- Door: https://coffer.pocketnova.app · Docs: /docs
- Worker script (internal): `pocketnova-wallets` · DO class: `WalletsStore`
- Network: Solana mainnet-beta

## Live reads the room can use today

| Read | Auth | Gives the room |
| --- | --- | --- |
| `GET /health` | none | {ok: true, service: "coffer"} — door liveness |
| `GET /v1/pricing` | none | The live pricing config exactly as served: {model, currency: "USDC", usdcPer1000Requests: 0.25, freeRequestsPerMonth: 1000, **liveCharging: false**, network} + the v1 signing boundary text |
| `GET /v1/usage` | account key | That account's {period, requests} + pricing — per-account only, when a key is supplied to the room |
| `GET /v1/admin/overview` | **operator key** | Service-wide aggregates (below) |

Display list for the room (from the public reads): door health,
pricing ($0.25 / 1,000 requests), free tier (1,000/month), **charging
flag: OFF**, network (mainnet-beta), signing boundary ("the API never
signs server-side"), balance coverage (per-read `coverage` field on
balance responses: `full-scan`, or `registry` over 51 tracked mints).

## Operator aggregate — NEW in the v2 pass (2026-11-15)

`GET /v1/admin/overview` exists and is proven live. Auth: the operator
key as Bearer (same hash-compare discipline as key minting; account
keys and anonymous calls answer 401; the read is not usage-metered).
It returns counts only — no account names, no addresses, no secrets:

- `accounts` — total account count
- `wallets: {active, deleted, by_type: {operational, token, agent}}`
- `vaults: {active, deleted, items}` — items = live vault item rows
- `usage: {period, requests_this_period, requests_all_periods}`
- `audit_entries` — total hash-chained audit rows
- `pricing` — the live pricing config (incl. `liveCharging: false`)

The room can now show real platform numbers from this one read. It
stays read-only: there is still no console write path of any kind.

Also not console surface, by design:

- **No key minting from the room.** Account keys are minted by
  `POST /v1/keys` under the operator key (a 0600 file at
  ~/.pocketnova-wallets/operator.key). The room never holds it.
- **No charging toggle.** liveCharging is a config const flipped at
  deploy time on the architect's word only.
- **No secrets, ever.** No API response contains wallet secrets or vault
  values except the owner's own authorized export — which is an API
  call for the owner, not a console read.

## Rename note

The room should file this app as **Coffer** (door coffer.pocketnova.app).
It was briefly live pre-launch as "PocketNova Wallets" at
wallets.pocketnova.app; that door is removed and must not be linked.
Internal names (Worker script, ~/.pocketnova-wallets/) intentionally
keep the old stem — see STATUS.md before "correcting" them.

## Addendum — wallet tech expansion (2026-11-15, design-pass lane)

Facts above predate the eight-type expansion; deltas for the room:

- `GET /v1/pricing` now also returns `wallet_types`: the eight-type
  catalogue ({type, chain, secret, summary} — operational, token,
  agent, watch, hd, evm, multisig, burner). Two types hold NO secret
  (watch, multisig); chain is "ethereum" for evm, "solana" otherwise.
- `GET /v1/admin/overview` wallets block now carries `by_chain`
  ({solana, ethereum}) beside `by_type` (all eight types), plus a
  top-level `hd_families: {active, deleted}` count block.
- New read surfaces if the room ever wants them: `GET /v1/hd-families`
  (account key), wallet views carry `holds_secret` + per-type blocks
  (hd / multisig) and flat burner fields (ephemeral, expires_at).
- The /app console itself was redesigned (rooms IA) in the same pass;
  this handoff's read-only rule is unchanged — still no toggles.

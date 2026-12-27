# Coffer deposit notifications — checkpoint (2026-12-06, final)

> Status: **built, battery-proven, and the code commits are on
> auro/coffer `ship-coffer` on the forge** (push receipt at the
> bottom; this checkpoint's final form follows in one commit).
> **Deploy is OWED via the egress queue — nothing here is claimed
> live.** Production Coffer and the mirror service pick this up on
> the next deploy window; until then the live doors do not yet
> have the notifications doors.

## The defect (architect's words, Coffer chat)

> "I sent you the dollar yesterday — did you not even get a
> notification or anything? If you didn't, then Coffer is still
> missing."

Correct: nobody got notified. A detected deposit landed ONLY as a
`deposit.detected` line on the hash-chained audit trail. No
webhook, no push, no owner-visible feed. This pass builds all
three, on both sides of the product (production Coffer + the local
Agent Mirror), and audits every balance read path for the USDC
leg — the $1 was USDC (mint
`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), not SOL.

## Diagnosis (read firsthand before touching anything)

- **Detection is shared, as the brief hoped.** `syncWalletDeposits`
  (src/handler.ts) is the single detection function; both entry
  points call it — `POST /v1/wallets/:id/deposits/sync`
  (`depositsRoute`) and the minute-cron sweep
  (`sweepDepositsRoundRobin` in src/index.ts). One wiring point
  covers both doors. The sweep passes a stub account
  (`{id: row.accountId}`), so notification settings are loaded
  fresh by account id inside the fan-out — never read off the
  (possibly stub) account object.
- **No outbound webhook/HMAC pattern existed anywhere in the
  codebase** (crypto.ts's hmac is SLIP-0010 HD derivation only;
  the service catalog's Webhook Sandbox literally said "No live
  webhook service in Coffer yet"). Per the brief: no custody
  scheme invented — the account may register a shared secret,
  sent as the `x-coffer-webhook-secret` header, only when set.
- **Accounts had no settings JSON** — settings are per-column via
  the `ensureColumn` migration pattern (recoveryAddress is the
  model). Account doors live in the `if (head === 'account')`
  block; the recovery-wallet POST is the style/gate model
  (live-secret binding required to change where money/word goes).

## What was built — all 4 parts IN

### 1. Production webhook on detection (src/handler.ts)

- Schema: `accounts.notifyUrl` + `accounts.notifySecret`
  (ensureColumn, after recoveryAddress). The secret is the OWNER's
  secret for THEIR endpoint — never a Coffer credential, never
  returned by any door, never written to the audit chain.
- `notifyDeposits()` runs inside `syncWalletDeposits` whenever new
  deposits were found (so BOTH doors — sync + cron sweep — fire
  it), and `syncWalletDeposits`'s result gains
  `notifications: {attempted, delivered, failed}`.
- Delivery: `deliverDepositWebhook()` — POST via ctx.fetchFn,
  5s timeout (AbortSignal.timeout), **max 2 attempts**, retry only
  on throw or 5xx, 750ms between. Payload per deposit:
  `{event:'deposit.detected', account_id, wallet_id,
  wallet_address, network, signature, asset, mint, amount,
  decimals, detected_at}`. No keys, no sealed material, ever.
- **Delivery can never block or fail detection**: the whole
  fan-out is wrapped; every outcome chains —
  `deposit.notified {signature, endpoint_host, status, attempts}`
  or `deposit.notify_failed {signature, endpoint_host, status?,
  error?, attempts}`. The audit carries the endpoint HOST only,
  never the full URL (a URL path can carry a token).
- Registration doors (in the account block, existing style):
  - `POST /v1/account/notifications` — **live-secret gate**
    (`NOTIFY_BIND_FORBIDDEN`, same posture as recovery-wallet:
    test-mode keys may test, the live binding is the account
    secret). `{url}` validated (string ≤2048, parses, http/https
    only). Optional `secret` (≤256; absent = keep, null = clear).
    `{url: null}` clears both. Chains `account.notify_set
    {endpoint_host, secret_set}` / `account.notify_cleared`.
  - `GET /v1/account/notifications` — the owner feed: every
    `deposit.detected` across the account's wallets, newest
    first, each carrying its delivery state derived from the
    chain (`delivered` / `failed` / `not attempted` /
    `no webhook registered`), plus the webhook registration
    state (URL + secret_set flag — never the secret).
  - `GET /v1/account` self view gained a `notifications` block.
  - Discovery docs: `account.notifications` door line +
    `deposit_detection` line extended (webhook + feed named).

### 2. Owner-visible deposits feed in the app (src/dashboard.html)

Edited in place (never rewritten), live context only: a
**"Recent deposits"** card at the top of the Services view —
feed rows (asset, raw amount + decimals, delivery-status pill,
time, wallet id, signature/mint prefixes), the webhook URL +
optional secret inputs, Save / Clear / Refresh, and a state line
that says plainly when no webhook is registered ("deposits chain
and show here, but nothing is pushed out"). Backed by the new
GET door above; same esc()/api()/flash() style as the page.

### 3. Agent-side notifications (agent-mirror/mirror.mjs + README)

- Durable notifications store `_notifications.json` in the
  mirror's data dir (underscore prefix so the snapshot listing
  ignores it; 0600; capped at 500 items). `recordNotifications()`
  dedupes on `wallet_id:signature` against the PERSISTED notified
  set — the same deposit never notifies twice, across restarts.
- `syncWallet` now captures pre-sync deposit signatures, and
  `promoteAttestations` returns what it promoted. Candidates:
  promotions first (`via: 'attestation-promoted'`, source
  `'coffer'` when the signature is in Coffer's deposits else
  `'chain'`), then deposits Coffer newly shows (`via: 'deposit'`,
  source `'coffer'`). Promotion + deposit for one signature =
  ONE notification (the durable set dedupes). Fresh notifications
  log to **stderr** — the CLI's stdout is a JSON channel and a
  log line there corrupts the sync-once receipt (this bit the
  existing battery once during this pass; fixed at the source).
- Doors: `GET /v1/notifications` on the local HTTP door (house
  key, like every mirror door) + `notifications` CLI verb +
  README rows.

### 4. USDC read completeness — audited, verified, pinned

| Read path | Before | After |
|---|---|---|
| Production Solana balance (`GET /v1/wallets/:id/balance` → `readWalletBalanceValue` → `fetchBalances`) | **Already complete**: batched `getBalance` + `getTokenAccountsByOwner` FULL-SCAN across BOTH token programs (legacy + Token-2022), merged/deduped, `coverage.mode: 'full-scan'`; nested-wallet rollups read leaves through the same door; the card door rides the same route. No SOL-only Solana path exists (the only `getBalance` sites in handler.ts are inside `fetchBalances`). | **Unchanged — pinned by test** (below). No fix invented where none was needed. |
| Production EVM balance | Native balance + caller-named ERC-20s via `?tokens=` only. | Unchanged — documented, honest limitation, named here. |
| Mirror chain leg (`fetchChainLeg`) | **Already reads USDC**: `getBalance` + mint-filtered `getTokenAccountsByOwner` → `balance_chain {lamports, usdc {mint, amount, decimals, uiAmount}, at}` (the observability checkpoint's claim verified in code). | Unchanged — pinned by test (the pre-existing mirror battery already asserted `chain_observed.usdc.uiAmount === 1`; the new battery asserts it again on its own stubs). |

## Tests — final counts

- **Typecheck: CLEAN** — `tsc -p tsconfig.json --noEmit` exit 0;
  `tsc -p tsconfig.test.json` exit 0.
- **New handler battery `test/notifications.test.ts` + onramps:
  10/10 pass.** Cases: webhook fires per deposit with the right
  payload + secret header and chains `deposit.notified` ×2 (and a
  second sync refires nothing); a throwing endpoint gets exactly
  2 attempts per deposit, detection still returns 200 with both
  deposits, `deposit.notify_failed` chained with the error, feed
  shows `failed`; a 500-ing endpoint likewise (status chained);
  no registration = zero calls, feed says `no webhook registered`;
  registration validation (missing field 400, bad URL 400,
  ftp:// 400) and clear-stops-firing; the secret appears in NO
  response and NO audit detail; **USDC balance pin** — the
  production read returns the USDC token account (25,000,000 raw,
  6 decimals) beside 5,000,000 lamports, coverage `full-scan`.
- **Mirror batteries: 7/7 pass** (3 pre-existing + 4 new in
  `agent-mirror/mirror-notify.test.mjs`): quiet wallet notifies
  nothing + chain-leg USDC pin; a Coffer-records deposit notifies
  exactly once across repeat syncs (each CLI call is a fresh
  process = the restart case); an attestation promoted by chain
  evidence notifies once (`via attestation-promoted`, source
  `chain`); the HTTP door serves the inbox with the house key
  (200) and refuses without (401).
- **Full handler suite: 259/259 pass across the 27 stubbed test
  files** (agent, agentkit, api, approvals, bvm, cards, catalog,
  compute, flows, long-term-birth, models, notifications, onramps,
  pages, production-wallets, readlayer, recovery, robinhood,
  servicekeys, services, signing, signup, trade, types,
  wallet-better, wallet-expansion, widget) — run as one
  `node --test` invocation over the compiled dist-test tree after
  the monolithic `npm test` run stalled (below).
- **Two files are environmentally blocked, proven pre-existing —
  NOT a regression:** `deepening.test.js` and `identity.test.js`
  wire the REAL global fetch into their handler context and block
  in `do_epoll_wait` on the dead egress proxy (sockets ESTABLISHED
  to the proxy on :3128, ~2s CPU in 25 min). The monolithic
  `npm test` run was killed after ~25 min stuck on them. A/B
  proof: both files were run solo with a 240s timeout in this
  tree AND in a pristine baseline worktree at `2b2b9a4` (the
  commit before this lane's edits) — **all four runs hang
  identically** ("Promise resolution is still pending but the
  event loop has already resolved"). They will pass or fail on
  their own merits when egress returns; nothing in this lane's
  diff touches their paths (vaults / identity), and the 27 files
  that DO cover this lane's paths — api, signup, recovery,
  readlayer, pages, wallet-better, services, catalog included —
  are all green.

## Files

- **Created (3):** `test/notifications.test.ts`,
  `agent-mirror/mirror-notify.test.mjs`, this checkpoint.
- **Modified (4):** `src/handler.ts` (+209/−ε: schema, fan-out,
  doors, discovery docs), `src/dashboard.html` (+36: deposits
  card + loaders), `agent-mirror/mirror.mjs` (+108/−ε: store,
  wiring, doors), `agent-mirror/README.md` (+10).
- **Deleted: 0.**
- Also on this branch, committed just before this lane's edits:
  `2b2b9a4` — a pre-existing uncommitted parallel-lane change found
  in the tree (dashboard instances-card refresh button + its
  wallet-better assertions), committed separately and named as
  pre-existing in its message so this lane's diff stays clean.

## Deliberately NOT built

- **No MCP tool for the feed.** The MCP catalog asserts a tool
  count ("76 tools") that other surfaces pin; adding a tool is a
  parity change across catalog/docs/tests, not a silent add. The
  REST doors + dashboard + mirror door cover the ruling; the MCP
  tool is the named follow-up if parity is wanted.

## Hard limits honored

No funds moved. No signing behavior changed. Test wallet policy
untouched. House account key read in-process only, never printed,
logged, or committed. Webhook bodies carry no keys or sealed
material; the registered secret travels only as the header to the
owner's own endpoint and appears in no response, audit line, or
log.

## What remains

1. **Deploy rides the egress queue — OWED, not claimed live.**
   Production Coffer + the mirror service pick this up on the
   next deploy window; until then the live doors do not yet have
   the notifications doors.
2. Re-run `deepening` + `identity` when egress returns, to close
   the suite out at 29/29 files (expected environmental, per the
   A/B proof above).
3. Optional follow-up (named, not built): an MCP tool for the
   account notifications feed, as a deliberate catalog-parity
   change.

## Push receipt

- Repo: auro/coffer · branch: `ship-coffer`
- Commits: `2b2b9a4` (pre-existing in-flight work, see Files) →
  `fae9471` (deposit notifications: handler + dashboard + tests +
  the interim checkpoint) → `a56eb16` (agent mirror inbox). The
  two lane commits were carried to the branch by the parallel
  coffer-fix-live lane, which also folded its own handler changes
  into `fae9471` (its diff is larger than this lane's edits
  alone). This checkpoint's final form lands in one follow-up
  commit on top.
- Push state verified firsthand 2026-12-06 ~11:10 CST:
  `git ls-remote forge-bare ship-coffer` =
  `a56eb1611edd81ad87b3fe075f65980dd6e6f3c5` = local HEAD at
  verification time — the code commits are ON the forge
  (`forge-bare` = `/home/hatch/.kiln-swarm/git/auro/coffer.git`).
  The checkpoint-finalization commit is pushed the same way and
  its read-back is reported with this lane's close-out.

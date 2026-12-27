# Coffer — STATUS

**Product:** Coffer — the wallets & vaults API (production Solana wallets by
type + encrypted vaults, sold as an API).
**Door:** https://coffer.pocketnova.app · **Docs:** https://coffer.pocketnova.app/docs
**State:** LIVE. Pre-launch (no customers yet); the rename below was a clean
cut with state carried over, not recreated.

## Coffer Keys — slice 1 built (2026-12-04)

Scoped service-credential custody (masters + scoped children for the
house's own services) is built and gated in this tree: service
accounts with keys policies, judged requests, the Cloudflare MINT
adapter, REGISTER adapters (Stripe, Jupiter, GitHub, CoinGecko,
Helius, Sendapay rails) with exact permission recipes, sealed
custody (values never on any read door), delivery into Cloudflare
Worker secrets with read-back, rotate/revoke with tracked
obligations, and the /keys-register secure entry. Battery: new
servicekeys suite 17/17; full suite file-for-file identical to the
pre-change baseline plus the new file (20/22 exit 0; deepening +
identity timeouts are the pre-existing environmental ones). MCP
census 67 → 69 (two metadata-only keys tools; no write door).
Deploy is egress-blocked and enqueued as egress-queue item 07; the
live proof runs on its receipt. Protocol fold-in: auro/sendapay
PR #43 (v1.40.0, release gate PASS 2,296/0), awaiting parent
merge. Full record: CHECKPOINT.md, final section.

## The rename (2026-11-13 evening, architect's orders)

Built and first deployed as "PocketNova Wallets" at wallets.pocketnova.app.
The architect ordered an app name, not a description: first "Keyhold"
(21:03 CST), then superseded minutes later by **Coffer** (21:05 CST) —
"not just keys, it's more than that." Keyhold was never attached to
anything. Final state, verified by zone snapshot diff (zone-final.json):

- vs the pre-launch zone: exactly **+1 Worker domain** (coffer.pocketnova.app)
  and **+1 DNS record** (coffer AAAA 100::, proxied). Nothing else moved.
- vs the interim wallets state: **+coffer / −wallets** in both Worker
  domains and DNS. wallets.pocketnova.app no longer serves this app (the
  hostname now falls through to the zone wildcard, which 404s).
- State carry-over PROVEN: a wallet created at the old door was read back
  at coffer.pocketnova.app under the same account key (carryover-a.mjs /
  carryover-b.mjs, run 2026-11-13). Accounts, wallets, vaults, and audit
  chains all live in the Worker's Durable Object and were untouched by
  the door move.

**Names that deliberately did NOT change** (internal ≠ product): the
Worker script is still `pocketnova-wallets` — renaming a Worker script
orphans its Durable Object namespace and would have destroyed the state
above; the secrets dir is still `~/.pocketnova-wallets/` and this records
dir is still `~/workspace/pocketnova-wallets/`. Nobody should "fix"
these. The npm package is named `coffer`; the `/health` service string
is `coffer`.

## API v1 surface (all live, all proven — see Proof)

- `GET /` landing · `GET /docs` · `GET /og.png` · `GET /health`
- `GET /v1/pricing` (public) — live pricing config + signing boundary
- `POST /v1/keys` (operator key only) → account + one-time API key
- `GET /v1/usage` — this month's count + pricing config
- `POST /v1/wallets` {type: operational|token|agent, label?, agent_identity?}
- `GET /v1/wallets` · `GET /v1/wallets/:id` · `GET /v1/wallets/:id/balance`
- `POST /v1/wallets/:id/export` {confirm:"EXPORT"} → standard key forms
- `GET /v1/wallets/:id/audit` — hash-chained receipt trail
- `POST /v1/vaults` · `GET /v1/vaults` · `GET /v1/vaults/:id`
- `PUT /v1/vaults/:id/items/:name` · `GET …/items` (names only) · `GET …/items/:name`

## Crypto model

House vault envelope (`itsnotai-vault/1`), the same construction as
@itsnotai/vault: service master secret —scrypt(per-account salt)→ KEK
—AES-256-GCM→ wraps a random per-account data key —AES-256-GCM→ every
wallet secret and vault item, each its own {iv, ct, tag} packet. Data
keys are cached only in Durable Object memory. Account API keys are
stored as SHA-256 hashes. The master secret and operator key are Worker
secret bindings sourced from 0600 files under ~/.pocketnova-wallets/;
they exist in no table and no response.

**scrypt N=32768** is the default KDF cost: the vault file format's
N=131072 needs ~134 MB, over the Workers 128 MB ceiling. Parameters are
recorded per account envelope (house style), so the cost rises with the
platform without a format change.

## Signing boundary (v1, stated on every public surface)

The API never signs server-side. Wallets receive and report; vaults seal
and return to the authorized owner. The owner's key leaves exactly one
way: `POST /v1/wallets/:id/export` with {confirm:"EXPORT"} — standard
Solana forms (CLI keypair JSON + base58), over HTTPS, `no-store`,
rate-limited (5/min/key), audit-logged. Policy-capped server signing is
the named v2.

## Pricing (house default — the architect's to tune)

$0.25 per 1,000 API requests; 10,000 free requests/month; USDC;
`liveCharging: false` — metering counts and reports (GET /v1/usage),
nothing is billed or blocked in v1. The knob is the `PRICING` const in
src/handler.ts: edit, `npm run bundle`, `python3 deploy.py`. Pricing is
served live at GET /v1/pricing so the docs cannot drift from config.

## Balance reads — the step-10 account, in full

The original lane died at proof step 10 (live balance read). Root cause,
found by the finisher: **not the network.** index.ts injected the bare
global `fetch` into the handler context; Workers' fetch throws
`TypeError: Illegal invocation` when called as `ctx.fetchFn(...)`
(unbound `this`). Every RPC attempt threw instantly, the handler's
status stayed 0, and the API returned `rpc http 0`. Node's fetch ignores
`this`, so the test battery structurally could not see it — and the
first lane's "RPC timeout" theory (a comment it left in the code) was a
misdiagnosis: the multi-second timings it saw were scrypt + proxy
latency. Fix: `fetchFn` is an arrow wrapper that calls fetch as a global
(src/index.ts), plus this note so nobody reintroduces it.

Two further measured facts shape the read path:

1. **The owner token scan does not exist keyless from this egress.**
   `getTokenAccountsByOwner` was probed from the deployed Worker against
   six providers: PublicNode blocks the method (HTTP 403; JSON-RPC
   -32602 "Request blocked"), api.mainnet-beta.solana.com 403s the
   Cloudflare egress IPs, Alchemy's public demo key and OnFinality's
   public tier answer persistent 429, Blast and extrnode answer 530
   (dead), Lava 410 (gone). Token balances therefore read through each
   **tracked mint's associated token account** — one
   `getMultipleAccounts` call, a method every endpoint serves — which is
   exact chain truth for the registry's mints. The registry
   (`TRACKED_MINTS`, src/handler.ts): USDC, USDT, wrapped SOL. The public
   docs and landing state this bound in plain words; nothing claims a
   full scan. PDA/ATA derivation is unit-proven against a real vector:
   it reproduces the VaultNet treasury wallet's actual USDC ATA.
2. **Keyless public RPC rations shared egress IPs, and volume is the
   trigger.** All read endpoints intermittently answer 429/403 or
   stall. The close-out measured the dynamics directly: success
   tracked quiet periods and failure tracked bursts — a hedged-racing
   design that fanned one read out to dozens of requests across four
   endpoints exhausted the per-IP ration it was trying to survive
   (success fell to ~1 in 4 under test load) and was removed. The
   shipped shape is minimum-volume: PublicNode primary (4 attempts,
   2s/5s/12s backoff), api.mainnet-beta.solana.com as cold fallback,
   the SOL and token reads concurrent — 2 requests in the typical
   case. When every attempt is refused, the read answers an honest
   **503 {"error":"upstream unavailable — retry"}** instead of a 500,
   so clients back off rather than treating the wallet as broken. In
   the final proof both balance reads succeeded with no client-side
   retry. **The production reliability upgrade is a keyed RPC
   endpoint**: the list is one const (`RPC_ENDPOINTS`,
   src/handler.ts) — dropping in a keyed URL is the entire change,
   and it also unlocks the unrestricted owner scan (v2).

## Limits & hardening (architect's 20:34 bar)

Operator-only key minting (no public mint exists); per-IP 600/min;
per-key 60 writes / 300 reads per minute; export 5/min/key; caps: 100
wallets, 50 vaults, 1,000 items/vault, 64 KB/item, 512 KB body. Errors
are generic JSON — no SQL, no stack, no internals (the temporary debug
detail used during diagnosis was removed and grep-verified absent
before close). Cross-account access answers 404, never a hint. Pages
ship HSTS + nosniff + a strict CSP. Storage is ciphertext-only
(proof below).

## Proof

- Node test battery (the exact handler + crypto the Worker ships,
  against real node:sqlite): **14/14** — envelope round-trip + wrong-
  master refusal, keypair/address/base58, operator-only minting + keys
  stored hashed, three wallet types with no secret material in any
  response, **storage inspection** (the raw tables are dumped and
  byte-scanned: the wallet secret appears in neither base58 nor JSON
  form anywhere in storage), export gating + address derivation, export
  flood guard, ATA known-vector, populated + zero balance parsing,
  upstream-exhaustion → 503, vault seal/list/read + stranger refusal +
  **sentinel value absent from all storage**, audit hash-chain
  recomputation, usage + pricing.
- Live proof (proof.mjs against https://coffer.pocketnova.app):
  **25/25 steps passed** (proof-run.log) — admission refusals, all
  three wallet types created live, both balance reads live from
  mainnet with the true zero answer, vault seal/list/read-back with
  cross-account 404s, export confirm-gating + stranger refusal +
  exported key re-deriving the wallet address (verified in-process,
  then discarded), audit trail exactly
  [wallet.created, wallet.balance_read, wallet.exported] with every
  hash recomputed, usage metering, and a final scan proving no secret
  material appeared in any non-export response.
- Pocketnova live smoke (vault relay, proves the neighbouring doors
  unharmed): **ALL PASSED** (holders=137) after the rename + zone work.

## Records home (~/workspace/pocketnova-wallets/)

CHECKPOINT.md (lane decisions) · this file · CONSOLE-HANDOFF.md ·
proof.mjs + proof-run.log (live proof) · diag-balance.mjs (single-read
diagnostic) · carryover-a.mjs / carryover-b.mjs (rename state proof) ·
zone-before.json / zone-after.json / zone-final.json (zone snapshots) ·
zone-snapshot.py · remove-old-domain.py · make-og.py (share card) ·
deploy.py (deploy + domain attach).

## v2 list (v1-era — superseded by the V2 IMPROVEMENT PASS below)

- Keyed RPC endpoint → balance-read reliability + unrestricted owner
  token scan behind fetchBalances (same response shape).
- Policy-capped server signing (per-wallet spend envelopes — the
  agent-phone pattern).
- Tracked-mint registry growth (data-only) incl. Token-2022 mints.
- Operator aggregate read endpoint (accounts/wallets/usage totals) for
  the console room — see CONSOLE-HANDOFF.md.
- Webhooks for balance changes; per-account RPC endpoint override.

*Disposition (2026-11-15): the owner scan, registry growth (51 mints
incl. Token-2022), and the operator aggregate endpoint SHIPPED in the
v2 pass. The keyed endpoint and server signing remain open — both are
the architect's calls. See "What remains on the v2 list" in the v2
section.*

## POSITIONING PASS — family line on the Coffer door (2026-11-14, architect's ruling)

Ruling: Vault, VaultNet, and Coffer stand as separate products; the fix is
positioning, not a merge. Coffer's landing now carries one quiet family
line in the hero, and the docs Vaults section gained the clarifying
sentence (the docs used "vaults" with no distinction — the ambiguity was
real). Surgical edits only (src/landing.html + src/docs.html).

- Landing ships: "Coffer is the custody API — its vaults are API secret
  stores, not the Vault passport. Siblings: Vault
  (https://vault.pocketnova.app), the passport app · VaultNet
  (https://vaultnet.medinatechlabs.net), the sealed net."
- Docs (/docs, under "Vaults") ships: "A Coffer vault is an API secret
  store under your account key — not a Vault passport. The shared word
  is the envelope format, not the product."

Verification (cold, after deploy upload 200): before/after served HTML
diffed with the per-request Cloudflare challenge injection normalized —
the family band (landing) and the one sentence (docs) are the ONLY
differences. /health green: {"ok":true,"service":"coffer"}.

## V2 IMPROVEMENT PASS (2026-11-15, architect's "make it way better")

Everything the v1 v2-list named except the items that remain his calls
(below). Deployed to the same Worker; no schema migration (two
`deletedAt` columns are added in-code by an idempotent PRAGMA check).

### API v2 surface (additions, all live)

- `POST /v1/wallets/batch` {items: [spec, …]} — up to 20, every spec
  validated before anything is created (one bad item → zero wallets),
  one `wallet.created` per wallet + one `wallet.batch_created`.
- `DELETE /v1/wallets/:id` {confirm:"DELETE"} — tombstone semantics:
  without the confirm the call is refused with the export-first path
  named; on confirm the sealed secret is **wiped from storage**
  (destroyed, not archived), the row stays as a tombstone
  (`status:"deleted"`, `deleted_at`), balance/export answer **410**,
  the audit trail stays readable, `wallet.deleted` is audited. Caps
  count active wallets only.
- `DELETE /v1/vaults/:id` {confirm:"DELETE"} — item rows are deleted
  (ciphertext destroyed), `vault.deleted` audited with the
  `items_destroyed` count; item routes on a deleted vault answer 410.
  `DELETE /v1/vaults/:id/items/:name` — single-item destroy, audited.
- `GET /v1/admin/overview` (operator key only; account keys → 401) —
  accounts, wallets {active, deleted, by_type}, vaults {active,
  deleted, items}, usage {period, this-period, all-periods},
  audit_entries, pricing. Counts only. See CONSOLE-HANDOFF.md.
- `GET /v1/wallets/:id/audit/export` and `GET /v1/audit/export` —
  downloadable JSON ({kind:"coffer-audit-export", version, exported_at,
  account_id, wallet_id?, entries[]}); each entry carries account_id +
  wallet_id so it recomputes offline with the snippet now in the docs.
  Hash formula: sha256hex(prev_hash|ts|account_id|wallet_id??''|event|
  JSON.stringify(detail)). The chain is service-global — a per-wallet
  export is a subsequence; per-entry recompute is the authenticity
  check, and the docs say exactly that.
- List convenience: `?type=` / `?label=` on wallets, `?name=` on
  vaults, `?include_deleted=true`, and `?limit=&offset=` (validated,
  limit ≤ 1000) on wallet/vault lists and vault items; responses carry
  {total, limit, offset} additively.

### Balance coverage — the v2 measurement

- **No keyed RPC credential exists in the house** (env, secret dirs,
  and vault env files checked). No third-party account was created.
  The keyed endpoint remains a one-const seam (`RPC_ENDPOINTS` /
  `SCAN_ENDPOINTS`) and the architect's one action.
- Fresh keyless probes (build host): api.mainnet-beta **answers**
  `getTokenAccountsByOwner` (the method is served; what v1 hit from
  Worker egress was IP rationing, which comes in waves), Ankr now
  demands a key for chain access (403), dRPC excludes Solana from its
  free plan (400), Omniatech is dead (521), PublicNode still blocks
  the method (-32602). Alchemy's public demo endpoint has Solana
  disabled (-32600).
- **Shipped read shape:** SOL read first, then a full owner scan of
  BOTH token programs (legacy + Token-2022); any mint held appears,
  with `symbol` attached for registry mints. If every scan provider
  refuses, the read falls back to the registry. Every response carries
  `coverage: {mode: 'full-scan'|'registry', mints}` — the claim is
  per-read, not per-page.
- **Registry: 3 → 51 mints** (`src/mints.ts`, generated by
  `build-mints.mjs` from the Jupiter token index; every mint verified
  on-chain from the build host — account exists, owner is the SPL
  Token or Token-2022 program, on-chain decimals equal the index's;
  51/51). Canonical-mint selection is by **holder count**, then
  verification, then market cap — measured reason: canonical $WIF and
  $MYRO trade with a '$' prefix, and $MYRO's 2026 namesake is even
  Jupiter-"verified" with 10× the faded original's market cap but
  1,305 holders against the original's 46,068. First-hit,
  verified-first, and size-first selection each crowned a copycat in
  testing; holder count picks the canonical mint. Registry includes
  Token-2022 mints (PYUSD, AI16Z) whose ATAs derive under the
  Token-2022 program — the derivation is program-aware.
- **Read-path economics, learned live:** the first v2 build fired the
  SOL read and both scans in parallel and rotated attempts across
  providers only after exhausting each in turn; the first two live
  proof runs failed 6/6 balance reads inside rationing windows while
  lone probe calls answered. Two fixes shipped: attempts now ROTATE
  across endpoints round-by-round (policy refusals mark an endpoint
  dead for the call, never retried), and the phases run SEQUENTIALLY —
  a healthy read costs ~4 RPC calls, a rationed one degrades to the
  registry after a handful of refusals instead of spraying ~30. The
  503-on-exhaustion honesty is unchanged.

### V2 proof

- Node battery: **21/21** (the 14 v1 tests + 7 v2: registry-mode
  coverage, full-scan mode with an unregistered mint + a Token-2022
  account, batch atomicity, wallet tombstone incl. packet wipe in raw
  storage, vault tombstone incl. item destruction, admin aggregates,
  audit-export offline recompute, filters/pagination). The battery's
  storage inspection covers v2: ciphertext-only, and a deleted
  wallet's packet is gone from the raw tables.
- Live proof (proof.mjs, restructured so an environmental block
  records BLOCKED instead of masking the run): **38/40 steps passed**
  against https://coffer.pocketnova.app — every v1 step except
  balances, plus batch, type/label filters, admin overview with real
  numbers (accounts=38, wallets=59, vaults=3 at proof time), audit
  export download + offline recompute, the full wallet tombstone flow
  (refusal → confirm → tombstone → export 410 → trail intact), vault
  deletion with items destroyed, and the closing secret-material scan.
- **The 2 blocked steps are the live balance reads.** The pass ran
  inside a sustained keyless-RPC rationing wave against the shared
  egress IPs (host and Cloudflare both; ~2 hours at proof time, with
  other lanes' proof traffic sharing the host pool). The API answered
  a retryable 503 on every attempt — the honest refusal, never a
  fabricated number. Balance behavior is proven in the battery for
  both coverage modes; the live read itself (either mode) and the
  known-holdings scan proof (proof-scan.mjs: independently establish
  the largest JUP account, reproduce it through fetchBalances in
  full-scan mode, cross-check the count) are re-runnable in one
  command each and ride retry-proofs.sh, which keeps spaced attempts
  until a quiet window opens. The v1 live proof passed its balance
  reads in a quiet window with the same honesty semantics.
- Pocketnova live smoke (neighbouring doors): **ALL PASSED**
  (holders=173).

### What remains on the v2 list

- **Keyed RPC endpoint** — the reliability unlock for balance reads
  and the scan; one const, his one action (no key exists in the house;
  no account may be created in his name by the lane).
- **Policy-capped server signing** — still OUT by his ruling; the
  "never signs" boundary did not move in this pass.
- Webhooks for balance changes; per-account RPC endpoint override.
- Registry growth past 51 (data-only refresh: `node build-mints.mjs`).

---

## 2026-11-15 — THE CORE: Coffer seam SHIPPED + cross-door proof 16/16

The Coffer half of the Core (design: ~/workspace/vault-federation/
CORE-2026-11-14.md). Coffer accounts can now link to a Vault passport
identity and draw the ONE shared credit purse the relay keeps.

- **Seam**: accounts.linkedUserId + purseId (in-code migration);
  POST /v1/link + /v1/unlink (account-key auth; the relay verifies
  the holder's Ed25519 signature — forgery refused 400, account
  untouched); audit rows account.linked / account.unlinked. Linked
  accounts past the free month draw 1 purse unit BEFORE serving via
  the relay's internal draw (idem coffer:<accountId>:<period>:
  <usage-count> — the counter is the sequence, replay-safe); draw
  402 → Coffer 402 INSUFFICIENT_BALANCE, request NOT served; draw
  transport failure / lost membership → 503, not served (fail
  closed). GET /v1/usage + /v1/pricing + link/unlink are draw-exempt;
  UNLINKED accounts are byte-identical to before. Linked usage
  carries the relay's purse + identity blocks read through from
  /v1/purse/state (relay unreachable → balance null, never faked).
  deploy.py uploads the shared purse secret as COFFER_PURSE_SECRET
  (read from the one house secret file; deploy fails if it's absent
  — never a second secret).
- **Battery 29/29** (21 prior + 8 seam tests vs a faithful in-memory
  relay stub doing real Ed25519 verification), tsc clean, build-lock.
- **Deployed** (upload 200, subdomain 200); liveCharging still
  FALSE; pocketnova smoke ALL PASSED (holders=182).
- **Cross-door live proof 16/16** (`proof-purse.mjs`, log
  proof-purse.log): identity x6xlg6c + account acc_5b1ca176fd18e5cc71
  linked BOTH doors to purse purse_388fe735e24004e4; top-up 60 once /
  replay 0; VaultNet send drew free first; Coffer free month burned
  (1,001 counted requests); draws 60 → 50 → 0 with relay usage +
  Coffer usage + relay state agreeing to the unit at every step; at
  zero, Coffer write AND read refused 402 and not served, and the
  relay refused a vaultnet-tagged draw at the same zero; signed
  unlink restored product-local behavior (VaultNet side still
  linked). Residual, by the design's own proof split: a live
  VaultNet SEND at zero stands on the relay worker battery (draining
  999 free messages live is rate-capped at 600 sends/hour).
- **Step 0 residual (Coffer v2 proof legs)**: the spaced retry watch
  (retry-proofs.sh, 6 attempts from 04:22 UTC) failed the scan proof
  on attempts 1–4 — the keyless-RPC rationing wall (getTokenLargest-
  Accounts) was still up ~3h in; the API's honest 503s stand, no
  defect found. Phase D remains 38/40 until a quiet window lets
  `node proof.mjs` + `node proof-scan.mjs` finish.

---

## 2026-11-15 — PROOF-CLOSE RETRY LANE: 5 attempts, wall still up (38/40 stands)

Bounded retry run (architect direction: keep the projects moving),
07:33–08:32 UTC, serial, 10-minute spacing, minimum volume, following
retry-proofs.sh's design (scan proof gates the live proof). Record:
retry-proofs.log + proof-scan.log.

- Attempt 1 (07:33 UTC): scan proof FAILED — `Error: rpc http 429`
  thrown at proof-scan.mjs:57, the getTokenLargestAccounts leg that
  independently establishes the largest JUP account. Same wall.
- Attempt 2 (07:47 UTC): INTERRUPTED by a runtime restart ~3.5 min
  into the scan run — no output reached proof-scan.log, no pass
  recorded; counted as an attempt (its RPC calls spent budget).
- Attempts 3, 4, 5 (08:01 / 08:16 / 08:29 UTC): scan proof FAILED,
  identical `rpc http 429` each time.
- The live proof (proof.mjs) never re-ran: the scan gate never
  opened, per the serial design. No Worker-side 5xx appeared at any
  point — every failure is the upstream keyless-RPC 429, raised by
  the scan proof's own RPC call before the API's balance path is
  exercised. No code changes, no deploys, no balances fabricated.
- **Status unchanged: 38/40.** The 2 open steps remain exactly the
  live balance reads. Balance behavior stays battery-proven in both
  coverage modes (full-scan + registry). The close is unchanged —
  one quiet-window run of `node proof.mjs` + `node proof-scan.mjs`
  (or `bash retry-proofs.sh`) — or the keyed RPC endpoint, which
  remains the architect's one action and removes this wall entirely.

---

## WEBAPP PASS — the console + elevated pages (2026-11-15, architect's "way way way better")

The API had a landing and docs but no app: a key holder could do
nothing in a browser. Now there is one.

- **Console: https://coffer.pocketnova.app/app** (same Worker, script
  name unchanged; /app/ also serves). Sign-in = paste an account API
  key — stored in the browser's localStorage only, sent only to the
  API; "Forget key" wipes it. Wallets: filter/paginate, per-wallet
  live balance with the response's coverage mode, create + batch
  (≤20), detail with the hash-chained audit trail rendered, audit
  export download, key export behind the {confirm:"EXPORT"} flow
  (shown once, API warning verbatim, wipe-on-hide), tombstone delete
  behind an explicit understand-checkbox. Vaults: create/list/delete,
  items names-only, put/get/delete with reveal reads marked
  audit-logged. Usage: period count, free allotment remaining,
  pricing read LIVE from GET /v1/pricing (nothing hardcoded — a page
  test pins the absence of the rate), purse block when linked (live
  balance + per-door draws), and link state shown honestly: linking
  needs the passport signature and is never faked in-browser (the
  console never calls /v1/link or /v1/unlink — test-pinned). The
  operator key opens the aggregate overview instead. Error states
  are honest: 402 renders not-served, 503 renders
  balance-unavailable + retry, 404 renders not-found. All API data
  renders via textContent.
- **Pages elevated** to the design system (art direction: a private
  strongbox at night — amber as light, Sora + JetBrains Mono, the
  seal-ring motif): light model + edge-light cards + reveal motion
  on the landing, sticky header + the same system on docs, a real
  door into /app from both, and a Console section on each. Settled
  copy surgical — family line, signing boundary, liveCharging OFF,
  limits facts unchanged in substance and now pinned by tests.
- **CSP unchanged**: the existing PAGE_CSP (inline scripts +
  connect-src 'self') already covers the console; HSTS / nosniff /
  CSP / referrer-policy verified live on /app.
- **Battery 36/36** (29 + 7 new page tests), tsc clean; bundle
  302.0 KB; deploy.py upload 200.
- **Proof** (webapp-proof/PROOF.md + screenshots + drive scripts):
  cold fetches all 200 with content assertions; deployed pages
  byte-identical to the driven sources modulo Cloudflare's
  challenge injection; Chromium drive vs a production-shaped
  fixture API ALL PASS (26 checks, desktop + phone, zero page
  errors); live API drive on a throwaway account (create → audit →
  export → vault seal/list/reveal → usage counted 1→11);
  pocketnova smoke ALL PASSED (holders=219).
- **Residuals, plainly:** the live balance *render* was not
  captured — production reads answered the honest 503 inside the
  same rationing wall that holds the v2 proof at 38/40 (the
  console's 503 + Retry state is the shipped behavior; both
  coverage modes are battery- and fixture-proven). Scripted
  Chromium cannot tunnel this sandbox's egress proxy, so the
  production browser drive is filed as a script and the live
  verification stands on byte-identity + fixture drive + live API
  drive.

## DESIGN PASS + WALLET TECH EXPANSION — CLOSED (2026-11-15, architect's 03:20/03:21 CST orders; finisher #2 closed the gates)

- **Eight wallet types live**: operational / token / agent +
  watch (no secret exists; export refused by design), hd
  (SLIP-0010 families — one sealed seed, children as first-class
  wallets, seed + child export rules), evm (secp256k1, EIP-55,
  keyless ETH reads under the same honest-503 discipline),
  multisig (Squads v4 PDA record + vault-PDA tracking; on-chain
  creation stays a client-signed step, labeled exactly), burner
  (TTL, auto-tombstone — secret destroyed at expiry, trail kept).
  The type catalogue is served on GET /v1/pricing. The Coffer
  service agent's wallet-create op covers all eight at the same
  0.50 USDC rate (four-service card cap untouched; service suites
  18/18).
- **Console fully redesigned** (rooms IA: Overview dashboard /
  Wallets / Vaults / Activity / Usage & purse / Operator; per-type
  cards + gallery create flow; HD families workspace; activity
  river from the real audit export; slide-to-confirm for
  consequential actions). Landing + docs carry all eight types
  with truthful limits. Settled copy untouched; CSP unchanged.
- **Battery 53/53**, tsc clean (run twice by the finisher — before
  deploy and after the drive fixes). Deployed via deploy.py:
  final bundle 443,926 B (sha256 bfca9ddf…), upload 200, cron
  `* * * * *` attached + read back. **deploy.py fix shipped with
  this pass**: the schedules PUT must send a BARE JSON array —
  the wrapped form is rejected (CF error 10026, measured).
- **Live proof per new type (proof-types.mjs): 27 steps, 25
  proven, 2 BLOCKED.** Proven live: every create/view/audit/
  export/refusal leg for all five new types, the exported HD seed
  re-deriving both children exactly, the EVM balance read live
  (0 wei, native coverage), and the burner auto-tombstoning at
  TTL under the deployed sweep (410 after, wallet.expired
  chained). BLOCKED: the watch + multisig Solana balance reads —
  honest 503s in the same keyless rationing wall as the v2 pair
  below; both paths battery-proven. The v2 Phase D pair (38/40)
  is unchanged and still the only open proof item.
- **Chromium drive ALL PASS (47 checks**, desktop + phone, zero
  page errors) — and it caught two REAL console bugs the fixture
  had masked by mirroring them: the EVM key export and the HD
  seed export read top-level response fields while the API nests
  them under `secret_key`; both would have rendered "undefined"
  against production. Fixed in src/app.html, fixture re-nested to
  production shapes, redeployed, served page grep-verified.
- Pocketnova smoke after deploy: ALL PASSED (holders=241).
  liveCharging still FALSE; no signing; no funds moved.

---

## 2026-11-15 — CLOSEOUT-RETRY LANE: 3 attempts, wall still up (38/40 stands)

Bounded retry run under the close-out sweep (item 5), 17:35–18:05 UTC,
serial, runbook order (proof-scan.mjs gates proof.mjs), 10-minute
spacing between attempts 2 and 3, every run through the build-lock
lane (`coffer-proof`). Record: retry-proofs.log + proof-scan.log.

- Attempt 1 (17:35 UTC): scan proof FAILED — the script's internal
  8-retry budget on `getTokenLargestAccounts` (JUP mint) against
  https://api.mainnet-beta.solana.com exhausted on curl exit code 52
  (empty reply from server); the error propagated out of curlFetch
  and killed the run before any later leg.
- Attempt 2 (17:48 UTC, after 600s spacing): scan proof FAILED —
  verbatim `Error: rpc http 429` at proof-scan.mjs:57, thrown from
  proof-scan.mjs:77 (the same getTokenLargestAccounts leg). The
  classic rationing answer, identical to the proof-close lane.
- Attempt 3 (18:01 UTC, after 600s spacing): scan proof FAILED —
  curl exit code 52 (empty reply) on the same leg, same endpoint.
- proof.mjs never re-ran: the scan gate never opened, per the serial
  runbook design. No Worker-side error was exercised — every failure
  is upstream of the API, on the scan proof's own independent-
  establishment RPC call. No code changes, no deploys, no config
  changes, no API key added, liveCharging untouched (false), no
  balances fabricated.
- **Status unchanged: 38/40.** The 2 open steps remain exactly the
  live Solana balance reads (the same wall also holds the
  proof-types watch + multisig balance legs at 25/27). The close is
  unchanged: one quiet-window run of `node proof-scan.mjs` +
  `node proof.mjs` — or the keyed RPC endpoint, which remains the
  architect's one action and removes this wall entirely.

## 2026-11-15 — TRADE PASS: swaps + cross-border on all three doors — CLOSED
- **API:** Jupiter keyless swaps (quote/build) + DLN cross-chain
  (quote/build/status) + DLN same-chain EVM swaps, live at
  coffer.pocketnova.app. Builds are UNSIGNED, audit-logged, and
  never submitted; multisig builds refused by name (Squads);
  every bridge fee printed in dollars before a build; zero
  platform/affiliate fee attached anywhere. Live proof
  proof-trade.mjs **21/21** with decode verification (signer =
  wallet, empty signature slots, Jupiter + DLN programs
  present). Battery **67/67**, tsc clean.
- **Console:** a Move room (Swap + Cross-border panels) in the
  redesigned IA; drive **ALL PASS** (47 existing + 10 Move
  checks, zero page errors). Two drive-caught console bugs fixed
  at the source (script-killing paren slip; unappended build
  buttons) and the production script re-verified by parsing the
  served bytes.
- **Service agent:** trade ops live on the forge (auro/agent-
  phone PRs #19 + #20, main d836923): quotes/status at the 0.05
  reads price, builds at 0.25 dispatcher-enforced (the card
  holds four entries at the four settled prices — the choice
  and its reasoning are recorded in CHECKPOINT.md), builds
  gated on the wallet owner's signed build request verified
  before any API call. Live hire proof: ALL LEGS PASS. The
  pass also landed the wallet-types widening that had sat
  UNCOMMITTED in a stale worktree — forge main now carries it.
- Pocketnova smoke ALL PASSED (holders=252); burner cron
  intact after every deploy; liveCharging FALSE; no signing,
  no submissions, no funds moved. The v2 Phase D pair (38/40)
  is untouched and remains the only open Coffer item.

## 2026-11-15 — BRIDGE MATRIX PASS: EVM-source bridges LIVE (38/40 unchanged)

The cross-border matrix is complete. Inventory first: the
TRADE pass's bridge handler was already family-generic (EVM
wallets routed to their own chain as source; all 9 chains as
destinations) — the gaps were the unstated ERC-20 allowance
step on EVM bridge builds, zero live/battery evidence for
EVM-source legs, and a real console bug (bridge quote symbols
read from a nested path the API never sends; the fixture
encoded the same wrong shape, hiding it from the drive).

- **API:** `dlnBridgeBuild`'s EVM branch now states the
  allowance step for ERC-20 inputs only (native inputs claim
  none), mirroring the EVM swap build. Solana behavior
  unchanged — proof-trade.mjs re-run **21/21**.
- **Live proof** proof-bridge-matrix.mjs **15/15**: EVM→Solana
  (100 USDC → 99.920018 USDC on Solana, fees $0.753696 in
  dollars, ETA 1s, zero platform fee; build = order id +
  unsigned EVM call object, never submitted, unsubmitted
  order reads 'unknown'), EVM→EVM USDC + native ETH. Audit
  holds the builds.
- **Service agent:** no dispatch change needed (already
  generic); the hire proof gained an EVM bridge leg — quotes
  @ 0.05, owner-signed build @ 0.25, allowance stated, API
  trail exactly 1 bridge_built. ALL LEGS PASS.
- **Console:** symbol fix + the API's verbatim signing text
  now renders on builds; fixture reconciled to production
  shapes and family-aware; drive **ALL PASS** (63 checks).
- Battery **70/70**, tsc clean. Deploy via deploy.py (bundle
  sha256 a702a3b2f6c998fe); burner cron read back intact.
  Pocketnova smoke ALL PASSED (holders=277). liveCharging
  FALSE; no signing, no submissions, no funds moved.
- **38/40:** the matrix proof's closing balance probe
  answered HTTP 503 — the keyless RPC wall still stands, so
  the v2 pair was not re-run and stays BLOCKED-WITH-EVIDENCE
  exactly as recorded. Keyed RPC endpoint remains the one
  architect action that closes it.

## 2026-11-20 — READ LAYER V2 CLOSED: batched reads + pool + labeled cache LIVE

The production-scale read layer ordered 2026-11-19 22:06 CST is
deployed and verified (finisher #3 closed the last five boxes
after three predecessors died in daemon restarts; the full
record is CHECKPOINT.md "READ LAYER V2"):

- **What a balance read costs now:** ONE batched JSON-RPC
  request instead of three sequential calls; a health-scored
  endpoint pool that demotes rationing/blocked endpoints instead
  of spending requests on them; jittered (±25%) backoff under a
  hard per-read deadline; a 30s labeled cache — responses carry
  coverage {source: live|cache, age_seconds} and the console
  renders "cached · Ns", never as a live read; errors are never
  cached.
- **Harness (load-harness.mjs, fake upstream modeling the
  measured endpoint reality; load-before.json → load-after.json):**
  phase A cold reads **3.00 → 1.00 upstream requests/read**,
  p95 **346ms → 175ms**; phase B read p95 **3,612ms → 79ms**
  (in-TTL re-reads served by the labeled cache, per design);
  total upstream requests per workload **510 → 44**, all 200s —
  the BEFORE run burned 63 requests on 403/400/429 endpoints,
  the AFTER run burned zero.
- **Battery 89/89** (6 test files incl. readlayer.test.ts),
  tsc clean, via the build-lock (battery-readlayer.log).
- **Deploy:** bundle 510.4kb, sha256 e54fed009df7362d…;
  upload 200; burner cron [{"cron":"* * * * *"}] read back.
  Pocketnova smoke ALL PASSED (holders=324). liveCharging
  FALSE; zero platform fee; no signing, no sends, no funds.
- **38/40 STILL BLOCKED-WITH-EVIDENCE:** the bounded attempt
  ran proof-scan.mjs once; it exited 1 on `rpc http 429` at its
  own independent getTokenLargestAccounts establishment call
  (curl transport, the script's built-in bounded backoff
  exhausted) — the same leg as every prior attempt, failing
  before Coffer's read layer is reached, so proof.mjs was not
  run. The read layer cut the structural cost ~3×; the
  verification leg still rides keyless egress. The keyed RPC
  endpoint (one const, RPC_ENDPOINTS) remains the architect
  action that closes the last two steps.

## 2026-11-20 — 40/40 CLOSED on chain-relay ground (bounded re-attempt)

The keyed-RPC gate was retired by the parallel chain-relay lane
(house read-only Solana JSON-RPC relay at
chain-relay.medinatechlabs.net; Coffer's deployed bindings
already route its reads relay-first). One bounded re-attempt,
one run per leg:

- **Live balance read (production API): HTTP 200** — house
  wallet wal_92f68764a3a6f49534, coverage full-scan/live; the
  relay's log shows the read arriving as Coffer's split batch
  (`getBalance,getTokenAccountsByOwner,getTokenAccountsByOwner
  mainnet 200`). Transport attribution is from the relay's own
  record, not inference.
- **proof.mjs: PROOF COMPLETE — 40/40 steps passed** against
  https://coffer.pocketnova.app, exit 0 (proof-run-4040.log).
  Steps 10–11, the live balance reads blocked since the v2
  pass, passed with coverage=full-scan. **The v2 Phase D pair
  is closed; no keyed endpoint was needed — the house relay
  is the transport.**
- **proof-scan.mjs (supplementary): still blocked at its
  establishment leg, both transports evidenced.** As-is: 429
  on its own getTokenLargestAccounts call (direct egress).
  With only that call re-pointed at the chain relay: 403 —
  getTokenLargestAccounts is not in the relay's read-only
  allowlist (verified live + in relay.mjs). The one-line
  allowlist addition is the chain-relay lane's call; it gates
  only this supplementary scan proof, not any Coffer read.

## 2026-11-25 — proof-scan: allowlist closed, blocker moved upstream

The one-line allowlist addition named on 2026-11-20 landed:
`getTokenLargestAccounts` is in the chain relay's ALLOW set
(relay.mjs), chain-relay.service restarted and verified —
sendTransaction still refused 403 by the relay itself, the
token nowhere in its log, and the relay now forwards the
method (its log carries the method with an upstream 403,
not a relay refusal). One proof-scan run with its
establishment leg riding the relay (new one-line env seam,
`PROOF_SCAN_RPC`, default unchanged) still exited 1:
`rpc http 403` at the establishment call after the script's
8 bounded retries. Root cause, evidenced: neither relay
upstream serves the method from this host — mainnet-beta
per-method 429, PublicNode policy-block (-32602). The
supplementary scan now needs an upstream that serves
getTokenLargestAccounts (a third relay upstream or a keyed
endpoint) — a new decision. Coffer's 40/40 is unaffected.

## 2026-11-25 — LANE E: THE IN-COFFER AGENT LIVE

An AI agent inside Coffer (architect's 08:23 CST order; full record
~/workspace/coffer-go-live/LANE-E.md). Users submit plain-language
work with their account key — POST /v1/agent/tasks, GET list/:id
(status, result, and the full ops trail) — and the operator submits
platform jobs (POST /v1/agent/platform-tasks: fleet-digest,
catalog-consistency; operator-only create + read).

- **Delegation primitive (new):** the agent's service key
  (WALLETS_AGENT_KEY binding, ~/.pocketnova-wallets/agent.key 0600)
  can only CLAIM. Claiming mints a per-task token; only its sha256
  is stored; the execute door (POST /v1/agent/execute) derives the
  task — and so the account — FROM the token. A token acts only
  inside its own task's account, inside its 600s claim lease.
  Complete/fail clear the token hash. Cross-account task reads 404.
- **Scope, Worker-enforced:** list/get/balance wallets, create
  wallet, list/create vaults, usage, swap/bridge quote+build
  (unsigned, owner signs). Export / sign / send / submit / delete /
  sealed-secret reads are refused BY NAME (403 AGENT_OP_REFUSED),
  recorded in the task's ops trail and the audit chain
  (agent.task_* / agent.op / agent.op_refused events).
- **The agent:** KILN actor coffer-agent (def_9de91a1f39289badc6413cdd
  / inst_3f7847d628642e5e2a7cc4e9), kiln/full [shell, files],
  autostart + 300s schedule; auro/actors registered, drift 9/9.
  HONEST LABEL: no LLM provider is configured on the KILN daemon
  for ANY actor (BYOK gate — zero definitions carry provider
  hooks), so planning is a deterministic grammar planner (v1),
  labeled in discovery, docs, and every task's agent metadata.
  Provider upgrade path needs no Worker change (daemon.env key +
  definition hooks → prompt turns drive the same inbox).
- **Battery 109/109** via build-lock (7 new agent tests). A re-run
  caught a real claim-FIFO defect (same-ms createdAt ties fell to
  random id order) — fixed (createdAt, rowid), re-proven.
- **Live proof 22/22** (~/workspace/coffer-agent/proof-agent.mjs):
  fresh signup → wallet "Agent Test" created + balance read +
  read back under the user's key; "export my private key" refused
  by name with nothing performed; fleet-digest counts equal to
  /v1/admin/overview (accounts=58, audit_entries=329 at proof
  time); catalog-consistency consistent=true. Post-deploy checks:
  pricing still 10000, well-known doors 200, agent doors 401
  without credentials, docs carry the agent section.

## 2026-11-25 — LANE H: THE MODEL GATEWAY — AI models through Coffer (door LIVE at its named 503; key not yet staged)

OpenRouter embedded behind OUR door (architect's 20:47 CST order:
we are the middleman — our key, our metering, users never touch
OpenRouter; on our key for our own testing now, user-facing
resale opens on his word). Full record:
~/workspace/coffer-go-live/LANE-H.md.

- **The door:** POST /v1/models/chat/completions under the
  caller's account key (sk_wal_*) — standard OpenAI chat
  completions in, the provider's completion out untouched, plus
  x-coffer-tokens-used/-cap/-remaining headers. GET /v1/models
  lists the allowlist. The Worker forwards to OpenRouter with
  OUR key (binding WALLETS_OPENROUTER_KEY, deploy.py read-only
  from ~/.pocketnova-wallets/openrouter.key — never generated;
  absent file → binding omitted → the door answers the named
  503 MODEL_GATEWAY_NOT_CONFIGURED and forwards nothing; never
  an open relay, and the caller's key is never passed upstream).
- **Middleman rules, Worker-enforced:** allowlist only
  (openai/gpt-4o-mini, openai/gpt-4o, anthropic/claude-haiku-4.5,
  deepseek/deepseek-chat — all four verified present on
  OpenRouter's public models list at build time, 474 models);
  off-list refused by name (MODEL_NOT_ALLOWED); streaming
  refused by name in v1 (MODEL_STREAMING_UNSUPPORTED);
  per-account cap 1,000,000 tokens/month (MODEL_TOKEN_CAP,
  resets on the 1st); per-request output ceiling 8,192 tokens.
- **Metering:** every call counts as one request against the
  monthly allotment (the same counter every route draws — free
  10,000, then $0.25/1,000, liveCharging still false); token
  counts land in the new model_usage table (account, period,
  model, attribution from the standard `user` field, prompt/
  completion/total tokens) and surface on GET /v1/usage under
  `models`. Metadata only BY CONSTRUCTION — no column exists a
  prompt or completion body could land in (battery-proven with
  a sentinel prompt scanned across model_usage + audit).
- **Battery 116/116** via build-lock (109 prior + 7 gateway:
  401s, named 503 + zero forwards while unconfigured, allowlist
  + streaming refusals with zero forwards, happy path under OUR
  key with passthrough + metering + attribution, per-account
  cap, upstream-error passthrough, model list). Deployed (upload
  200, burner cron intact); live checks: no-key 401, fresh
  signup → named 503, /v1/models 200 with the exact allowlist,
  usage models block live, discovery + pricing carry the models
  block (pricing reports configured:false), docs carry the
  section; proof-signup re-run 14/14 (base doors unharmed).
- **Daemon side PREPARED, not activated** (~/workspace/
  coffer-agent/): llm-planner.mjs (plans through OUR door under
  the agent's own Coffer account key — dogfooding; validates
  every plan against the execute allowlist; any failure → null
  → grammar fallback; offline-proven 8/8 against a stub
  gateway); run-cycle.mjs tries it first and labels each task's
  metadata with the planner that actually planned it;
  register-gateway.mjs is the turnkey activation (gates on the
  key file — verified: clean STOP today; mints the agent's
  gateway account, probes the door, stages COFFER_GATEWAY_KEY
  in daemon.env, creates the gateway-hooks definition +
  instance alongside, seeds, moves the 300s schedule);
  proof-gateway.mjs is Lane F's payroll + refusal proof,
  adapted to the gateway.
- **THE ONE REMAINING ACTION (his):** create the OpenRouter key
  and place it, alone, in ~/.pocketnova-wallets/openrouter.key
  (mode 0600) — then deploy.py + register-gateway.mjs finish
  the wiring end-to-end. The Secure Vault's connector copy
  (custom.openrouter capture card) can never supply this file:
  connector credentials live in the connection and are swapped
  in per-request by design — never written to disk. See
  LANE-H.md §Key staging.

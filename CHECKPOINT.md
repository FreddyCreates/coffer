# Checkpoint — Coffer (business lane, architect's order 2026-11-13 20:32 CST)

## What this is
A NEW business app: a Wallets & Vaults API on a pocketnova subdomain, selling
the house's proven wallet/vault machinery as a production API. Built on OUR
tech: house vault envelope (scrypt KDF → KEK wraps data key → AES-256-GCM),
VaultNet API patterns (operator-issued keys, admission, metering config
shape), the operational-wallet class + treasury custody/handover shape.

## Name — Coffer (architect, 2026-11-13 21:05 CST)
Launched internally as "PocketNova Wallets" at wallets.pocketnova.app.
Architect: "Don't name it wallets, name it an app name" → "Keyhold"
(21:03, superseded) → **Coffer** (21:05: "Not just keys, it's more than
that — the whole strongbox"). Door moved to **coffer.pocketnova.app**
with Durable Object state carried over (proven, carryover-a/b.mjs);
wallets.pocketnova.app domain + DNS removed; Keyhold was never attached.
Final zone diff recorded in STATUS.md; snapshots zone-before/after/final.

## Decisions made
- Door: **coffer.pocketnova.app** (originally wallets.pocketnova.app,
  verified free at build time; renamed pre-launch, no users). Zone
  pocketnova.app id `1f9a7cef278c642092585e637e99bea6`, account
  `b313d14c9b479cd98a7206da631a15aa`. Existing domains untouched: beta,
  senda, vault, api, kiln, circles (all → other services).
- Worker script name: `pocketnova-wallets` (KEPT after the rename —
  renaming a script orphans its Durable Object namespace and would
  destroy state; internal name ≠ product name, see STATUS.md). State:
  ONE Durable Object ("global", SQLite) like the relay. Deploy:
  deploy.py patterned on vault/worker/deploy.py (connector surrogate
  auth; secrets generated to 0600 files under ~/.pocketnova-wallets/,
  never printed).
- Secrets: WALLETS_OPERATOR_KEY (~/.pocketnova-wallets/operator.key),
  WALLETS_MASTER_KEY (~/.pocketnova-wallets/master.key, 32-byte hex).
- Crypto: @noble/hashes scrypt (house KDF) + WebCrypto AES-256-GCM
  packets {iv, ct, tag} (house AeadPacket shape), @noble/curves ed25519
  for Solana keypairs, own base58 codec, own PDA/ATA derivation
  (unit-proven against the treasury wallet's real USDC ATA). KDF params
  recorded per account in the envelope (house style). N=32768 default —
  Workers 128 MB ceiling vs the vault file format's N=131072 (~134 MB);
  params are per-envelope so they can rise with the platform.
  Documented in STATUS.md.
- Key hierarchy: service master secret --scrypt(per-account salt)-->
  account KEK --AES-256-GCM--> wraps random account data key
  --AES-256-GCM--> every wallet secret + vault item for that account
  (each its own packet/IV). Unwrapped data keys cached in DO memory
  only.
- Signing boundary (v1, stated everywhere): API never signs
  server-side. Wallets receive + report; vaults seal + return to the
  authorized owner; owners export keys (standard Solana JSON + base58)
  and sign with their own tools. Policy-capped server signing = named
  v2.
- Pricing (house default, architect's to tune): $0.25 per 1,000 API
  requests, 1,000 free requests/month, liveCharging=false (metering
  counts + reports, never blocks/charges in v1).
- RPC (REVISED by the finisher, measured — full account in STATUS.md):
  reads are minimum-volume against keyless public endpoints: PublicNode
  primary (serves getBalance + getMultipleAccounts; the owner token
  scan is method-blocked there and everywhere else keyless from
  Cloudflare egress — six providers probed), mainnet-beta as cold
  fallback. Token balances read via the tracked-mint registry (USDC,
  USDT, wSOL) through associated token accounts. Fan-out/racing was
  tried and REMOVED: per-IP quotas punish request volume. A keyed RPC
  endpoint is the named v2 (reliability + full owner scan).
  STEP-10 ROOT CAUSE for the record: the original failure was never
  the network — index.ts passed the bare global `fetch` as the
  handler's fetchFn and Workers throws "Illegal invocation" on the
  unbound call (invisible to Node tests). Fixed with a bound arrow
  wrapper.
- Hardening bar (20:34 heads-up): operator-only key minting (no public
  mint), per-key + per-IP rate limits, flood caps on every write (body
  caps, per-account wallet/vault/item caps, item size cap), generic
  errors (no SQL/stack/internals — the diagnosis debug hook was removed
  and grep-verified before close), storage ciphertext-only, copy claims
  only what code proves (the landing/docs token-balance claims were
  rewritten to the tracked-registry truth during this close-out).

## API v1 surface
- GET /health · GET / (landing) · GET /docs · GET /og.png
- GET /v1/pricing (public)
- POST /v1/keys (operator) → account + one-time API key
- GET /v1/usage (account) → counts + pricing config
- POST /v1/wallets {type: operational|token|agent, label?, agent_identity?}
- GET /v1/wallets · GET /v1/wallets/:id · GET /v1/wallets/:id/balance
- POST /v1/wallets/:id/export {confirm:"EXPORT"} → standard key forms, audited
- GET /v1/wallets/:id/audit → hash-chained receipt trail
- POST /v1/vaults {name} · GET /v1/vaults · GET /v1/vaults/:id
- PUT /v1/vaults/:id/items/:name {value} · GET item · GET items (names only)

## Progress
- [x] Grounding: connector, zone, patterns (vault envelope, key-vault,
      treasury.ts, relay worker deploy/DO shape), npm deps installed.
- [x] src/crypto.ts, src/handler.ts, src/index.ts, landing/docs HTML
- [x] node tests 13/13 (envelope, keygen/address, ATA known-vector,
      audit chain, storage inspection, handler vs node:sqlite)
- [x] bundle + deploy.py + deploy + domain attach (wallets, then Coffer)
- [x] step-10 balance failure diagnosed to root cause and fixed
      (bound fetch; ATA tracked-mint reads; minimum-volume RPC)
- [x] rename to Coffer: content, OG card, door move with state
      carry-over proof, old door removed, zone diff recorded
- [x] live proof (proof.mjs) end-to-end at coffer.pocketnova.app +
      storage-inspection via test harness — see proof-run.log
- [x] STATUS.md + CONSOLE-HANDOFF.md + pocketnova smoke re-run
      (vault relay live smoke ALL PASSED, holders=137)

## Hard limits (from the brief)
Secrets never in responses/logs/commits (except the owner's own
authorized export response over HTTPS, no-store). No funds moved, no
mainnet tx signed or sent. Existing pocketnova doors unharmed. Nothing
to GitHub.

---

# V2 IMPROVEMENT PASS (architect: "make it way better", 2026-11-14 20:32 CST)

Build list (from this app's own v2/gap lists): (1) full token balances —
widest keyless coverage, measured; (2) operator aggregate endpoint for
the console room; (3) delete/archive for wallets + vaults (tombstones,
audit chain intact); (4) batch wallet creation + list filters/pagination;
(5) audit export (JSON download + offline verifier); (6) landing/docs/
STATUS refresh to the new truth. EXCLUDED by his ruling: policy-capped
server-side signing stays OUT — the v1 "never signs" boundary does not
move; it is reported as his decision line, not built.

Pre-flight findings:
- No keyed RPC credential exists in the house (no Helius/Alchemy/
  QuickNode/Triton key in env, ~/.pocketnova-wallets/, or the vault
  env files). Item 1 is therefore keyless-only; the keyed endpoint
  remains a one-const seam + his one action if the scan can't land.
- Code audit vs the build list: vault item listing has NO pagination;
  wallet/vault lists have NO filters; no DELETE routes; no admin route;
  audit exists per-wallet only (no account-wide trail, no download
  form). All confirmed absent in src/handler.ts @ 568 lines.

## V2 progress
- [x] Phase A: keyless scan probes (Ankr 403 key-required, dRPC 400
      not-on-free-plan, Omniatech 521 dead, PublicNode method-blocked,
      mainnet-beta ANSWERS the scan from build-host egress) + registry
      generated from the Jupiter token index: 51 mints, every one
      verified on-chain (exists, token-program owner, decimals match).
      Selection rule v4 = holder count first — measured: canonical
      $WIF/$MYRO trade with a '$' prefix and $MYRO's 2026 namesake is
      even Jupiter-'verified' with 10x mcap but 1,305 holders vs the
      original's 46,068. First-hit and verified+size both picked
      copycats in testing; holder count picks the canonical mint.
- [x] Phase B: handler — balances v2 (scan-first both programs,
      registry fallback, per-read `coverage` field), GET
      /v1/admin/overview, DELETE wallet/vault (tombstone: secret/items
      destroyed, row + audit trail kept, 410 after), POST
      /v1/wallets/batch (validate-all-then-create, max 20), list
      filters (type/label/name, include_deleted) + limit/offset with
      totals, vault item DELETE, audit export (wallet + account,
      content-disposition download) + index.ts (DELETE bodies, query
      params, response headers).
- [x] Phase C: node battery 21/21 (14 v1 + 7 v2: registry-mode
      coverage, full-scan mode with an unregistered mint, batch
      atomicity, wallet tombstone + packet wipe, vault tombstone +
      item destruction, admin aggregates, audit-export offline
      recompute, filters/pagination).
- [~] Phase D: DEPLOYED (bundle + deploy.py, upload 200, no migration
      needed — deletedAt columns added in-code). Live proof EXTENDED
      and RESTRUCTURED (a step blocked purely by upstream rationing
      records BLOCKED and the run continues, exiting 2 — one wall no
      longer masks the other evidence). RESULT 2026-11-15 ~04:05 UTC:
      **38/40 steps passed live** — all v2 capabilities proven against
      production (batch, filters, admin overview with real counts,
      audit export + offline recompute, wallet + vault tombstone
      flows, secret scan). Storage re-inspection is inside the node
      battery (21/21, incl. packet-wipe assertion on delete).
      THE 2 BLOCKED STEPS: the live balance reads, inside a sustained
      (~2h) keyless-RPC rationing wave against the shared egress IPs
      (host + Cloudflare); the API answered honest retryable 503s
      throughout. Root-cause work shipped in response (endpoint
      rotation across providers, serialized read phases — see STATUS
      v2 section). TO FINISH IN A QUIET WINDOW, one command each:
      `node proof.mjs` (exit 0 = full green; the coverage mode it
      prints is the production measurement) and `node proof-scan.mjs`
      (known-holdings: largest JUP account established independently,
      reproduced through the endpoint's own fetchBalances in
      full-scan mode, count cross-checked). retry-proofs.sh automates
      both with 10-min spacing; it ran 4 attempts (all scan-blocked —
      the getTokenLargestAccounts wall never opened in ~1h) and was
      terminated by SIGTERM before exhausting, so it is NOT running
      anymore; re-run `bash retry-proofs.sh` to resume the watch.
      ADDENDUM 2026-11-15 (proof-close lane, 07:33–08:32 UTC): 5
      further bounded attempts at 10-min spacing — attempts 1/3/4/5
      failed identically (`rpc http 429` on the scan proof's
      getTokenLargestAccounts leg), attempt 2 was interrupted by a
      runtime restart ~3.5 min in (no output, no pass, counted).
      Scan gate never opened, so proof.mjs did not re-run; no
      Worker-side 5xx seen. **Phase D stays 38/40** — see the
      2026-11-15 proof-close section at the end of STATUS.md.
- [x] Phase E: landing + docs rewritten to the v2 truth and DEPLOYED
      (cold-verified: /docs carries batch/delete/admin/audit-export/
      coverage, landing carries the 51-mint coverage line; health
      green). STATUS.md v2 section + CONSOLE-HANDOFF aggregate section
      written. Pocketnova smoke re-run: ALL PASSED (holders=173).

---

# WEBAPP PASS (architect: "make the Coffer webapp way way way better", 2026-11-15 01:30 CST)

The gap: the API is live and proven, but the web surface is a static
landing + docs — a customer holding an API key can do NOTHING in a
browser. This pass builds the app and elevates the pages.

Art direction (design-shop skill): "A private strongbox at night —
near-black steel, amber light pooled where the money is; secrets stay
in shadow, balances glow." Accent (amber) behaves as LIGHT: glows,
edge-light, the one primary action fill; green only for live/ok.
Type stays the product's locked pair: Sora (display) + JetBrains Mono
(figures). Motif: the seal ring (ring + core dot) — logotype, empty
states, loading.

Plan + results (2026-11-15, DEPLOYED — full record in
webapp-proof/PROOF.md):
- [x] src/app.html — customer console at /app, same Worker, wired to
      the real API end-to-end (no mock data): key sign-in (browser
      localStorage only, forget-key wipe), wallets (filters/pagination,
      per-wallet live balance + coverage mode, create, batch ≤20,
      detail + hash-chained audit render + audit export download,
      key export behind {confirm:"EXPORT"} shown once with warning,
      tombstone delete flow), vaults + items (names-only lists,
      put/get/delete), usage (period count, free remaining, pricing
      read LIVE from /v1/pricing, purse block when linked, link state
      shown honestly — linking needs the passport signature and is NOT
      faked in-browser; the console never calls /v1/link or /v1/unlink,
      test-pinned), operator view (admin/overview aggregates when the
      pasted key is the operator key). Honest error states:
      402 not-served, 503 balance-unavailable-retry, 404 not-found.
      All user strings render via textContent (no innerHTML of API
      data). Bugs found + fixed during the drive: [hidden] overridden
      by .acct's display:flex (phantom account box on the gate),
      count-up animation wiping the purse balance's unit label,
      phone header/row crowding.
- [x] src/index.ts — /app (+ /app/) route; script name unchanged;
      CSP unchanged (existing PAGE_CSP already allows same-origin
      inline console code + connect-src 'self' — zero extension;
      HSTS/nosniff/CSP/referrer verified live on /app).
- [x] landing + docs elevated to the same system (light model,
      edge-light cards, reveal-on-scroll in the house ease, seal-ring
      motif, console section + doors on both pages); settled copy
      surgical (family line, signing boundary, liveCharging OFF,
      limits facts verbatim in substance — test-pinned).
- [x] test/pages.test.ts — 7 page/route invariant tests (route wired,
      settled copy present, no hardcoded price in the console,
      localStorage-only key handling, no external scripts, no
      link/unlink calls from the console).
- [x] battery + tsc via build-lock: **36/36** (29 baseline + 7 new),
      tsc clean both configs. Bundle 302.0 KB. Deploy via deploy.py
      only: upload 200, subdomain 200.
- [x] verify: cold fetches / 200, /docs 200, /app + /app/ 200,
      health green; deployed pages byte-identical to the driven
      sources modulo Cloudflare's challenge injection (diff-verified);
      Chromium drive vs production-shaped fixture API **ALL PASS
      (26 checks, 1440px + 390px, zero page errors)**; live API drive
      with throwaway account acc_ca69e674ba052dd2c3 (create → audit →
      export → vault seal/list/reveal → usage 1→11; the one printed
      FAIL was the drive's own wrong size constant, corrected in the
      log); pocketnova smoke ALL PASSED (holders=219).
      RESIDUALS: (1) live balance RENDER in the console not captured —
      both production reads answered the honest 503 inside the same
      keyless-RPC rationing wall that holds the v2 proof at 38/40;
      the console's 503 state + Retry is the shipped behavior, and
      both coverage modes are battery- + fixture-proven. (2) scripted
      Chromium cannot tunnel this sandbox's egress proxy
      (ERR_TUNNEL_CONNECTION_FAILED, headless + headed) — the live
      browser drive script is filed in webapp-proof/ and the
      verification stands on byte-identity + fixture drive + live
      API drive.

Hard limits (unchanged): liveCharging FALSE, no server-side signing,
no mainnet sends, no funds moved, secrets only from the 0600 files,
never printed/logged/committed, nothing to GitHub.

---

# DESIGN PASS + WALLET TECH EXPANSION (architect, 2026-11-15 03:20/03:21 CST)

Orders: the WHOLE interface gets a full design pass, with the CONSOLE
as the centerpiece — "the console needs to pick design up, everything
needs a big design upgrade" (03:21 steering: console = full product
redesign of IA/navigation/dashboard/workspaces/flows/operator view,
not a reskin; landing + docs still get their pass) — AND the wallet
tech increases: more wallet types, more capability, all real.

## Design decisions (Part A — console redesign)

Art direction carries the house line forward: "a private strongbox at
night" — near-black steel, amber as LIGHT (glow/edge-light/one primary
fill), green only for live/ok, Sora + JetBrains Mono, seal-ring motif.
The redesign is structural, not cosmetic:

- **IA: rooms, not tabs-over-pages.** Left rail (desktop) / bottom bar
  (phone): Overview · Wallets · Vaults · Activity · Usage · (Operator
  when the key is the operator key). Detail opens as a sheet/room over
  the current room — place is never lost.
- **Overview is a dashboard of live objects**: account posture hero
  (total wallets by type as composed type tiles, vault count, usage
  vs the free allotment as a real meter from /v1/usage, purse state
  when linked), a recent-activity river from the account audit export
  (real timestamps only), and quick-create handles. NO invented
  series: the API has no balance history, so there is no fake chart —
  the activity river + usage meter are the data scenes, both real.
- **Wallets room**: type-filter chips for all 8 types, wallet cards
  with per-type iconography (own SVG hand, one stroke family),
  chain/coverage chips, balance as headline number with count-up +
  digit flash on refresh, designed empty/loading/503 states.
- **Creation as a sheet flow**: pick a type from a composed type
  gallery (each type states its custody truth in one line), per-type
  form, slide-to-confirm style gesture for the consequential creates
  (export/delete keep their confirm flows; slide-to-confirm replaces
  the plain button where a gesture is the confirmation).
- **Motion**: one spring family (cubic-bezier(0.22,1,0.36,1)),
  staggered list reveals, tab content travels spatially, sheets from
  the thumb with drag-to-dismiss, reduced-motion respected.
- Settled copy stays surgical (family line, signing boundary,
  liveCharging OFF, limits facts — test-pinned, pins extended to new
  surfaces). CSP unchanged. Landing/docs: elevated to the same system
  + full coverage of the new types (docs per-type sections + truthful
  limits table).

## Design decisions (Part B — wallet types)

Schema (additive, ensureColumn pattern, no migration): wallets gain
`meta TEXT` (per-type JSON) + `expiresAt INTEGER`; new table
`hd_families` (sealed seed packet per family). secretPacket stays
NOT NULL with '' = "no secret exists" (the same marker tombstones
use) — storage inspection proves watch/multisig rows hold '' and no
key material anywhere.

- **watch** — {type:'watch', address}: validates a 32-byte base58
  Solana address; stores NO secret (secretPacket ''); balances via
  the normal read path (each read audited = the observation trail);
  export refused 400 with the named reason ("watch-only: Coffer
  holds no secret for this wallet — there is nothing to export").
- **hd** — SLIP-0010 ed25519 (HMAC key "ed25519 seed", hardened-only
  CKD), path m/44'/501'/<index>' per the brief. One sealed 32-byte
  seed per FAMILY (hd_families row, seed sealed under the account
  data key like every secret). POST /v1/wallets {type:'hd'} creates
  a family + its index-0 child as one step (returns the child);
  children are first-class wallet rows whose secretPacket is the
  derived child's standard 64-byte key — so child export is the
  ordinary export. Family routes: GET /v1/hd-families(+/:id),
  POST /v1/hd-families/:id/children, POST /v1/hd-families/:id/export
  {confirm:"EXPORT"} → the SEED (format 'slip10-seed', hex + base58,
  warning, audit-logged, export rate limit), DELETE
  /v1/hd-families/:id {confirm:"DELETE"} → seed packet destroyed,
  family tombstoned; children keep their own sealed keys and stay
  live wallets (stated in docs). Derivation pinned to the published
  SLIP-0010 ed25519 test vector 1 (seed 000102…0f: m private
  2b4be7f1…, chain 90046a93…; m/0H private 68e0fe46…, chain
  8b59aa11… — from slip-0010.md @ satoshilabs/slips).
- **evm** — secp256k1 keypair (@noble/curves), address = keccak256 of
  the uncompressed pubkey, EIP-55 checksummed. Secret = the 32-byte
  private key sealed as bytes. Export {confirm:"EXPORT"} →
  {format:'ethereum-private-key', private_key:'0x…', address} +
  warning, audit-logged. Balances: eth_getBalance over keyless
  public JSON-RPC (PublicNode/dRPC/Cloudflare rotation, bounded
  rounds + backoff — the Solana read discipline), response names
  the bound honestly: native ETH only, coverage {mode:'native'},
  ERC-20 discovery NOT claimed. Exhaustion → the same honest 503.
  Pinned vectors: privkey 0x00…01 → 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf;
  Hardhat #0 key → 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266.
- **multisig** — a RECORD, labeled exactly: {type:'multisig',
  owners[1..16 unique Solana addresses], threshold 1..n,
  create_key?}. Address = Squads v4 multisig PDA:
  findProgramAddress(["multisig","multisig",createKey],
  SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf); the view also
  carries vault_address (vault PDA index 0,
  ["multisig",multisigPda,"vault",0]) because Squads funds live in
  the vault — docs say so and say a watch wallet on the vault
  address tracks its balances. create_key defaults to a fresh
  ed25519 public key (one-time derivation seed, exactly Squads'
  semantics; it is public data, stored in meta). NO secret exists
  (secretPacket ''); export refused 400 by design. Balances read
  at the multisig PDA per the brief. On-chain creation is a
  client-signed step the API does not perform — stated in the API
  response (record field), docs, and console. Derivation
  unit-proven against the official @sqds/multisig SDK (2.1.4):
  vectors generated with the SDK itself in a scratch dir (dev-only,
  never a shipped dependency) and pinned in the battery.
- **burner** — {type:'burner', ttl_seconds?} default 3600, bounds
  60..2,592,000 (30d). Real keypair; expiresAt recorded; view
  carries expires_at + ephemeral:true everywhere. Expiry =
  tombstone with the secret DESTROYED (packet wiped), audit
  'wallet.expired', status 'expired'; balance/export after expiry
  answer 410. Two sweep paths, one function: (1) the Worker's
  scheduled handler (cron every minute, set via the schedules API
  in deploy.py) → DO internal sweep; (2) a lazy sweep at the top of
  handleApi so reads are correct even between ticks. Both call the
  same sweepExpiredBurners().

Service agent (agent-phone repo, examples/coffer-service-agent):
the wallet-create op learns the new types (watch/hd/evm/multisig/
burner) — same 0.50 USDC price (creation costs the service the same
one API call per type; no type needs a named price — recorded here
per the brief). The card's four-service cap is untouched: only the
wallet-create op's accepted type set widens. Types whose creation
needs parameters the op cannot supply are refused BY NAME (see the
agent section of this checkpoint when written).

## Progress
- [x] Grounding: STATUS/CHECKPOINT/design skill + references read;
      handler/crypto/index/deploy/test shapes mapped.
- [x] Research: SLIP-0010 official ed25519 vectors pulled from the
      spec; Squads v4 program id + PDA shape confirmed
      (SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf; vault PDA holds
      the funds — never the multisig account).
- [x] Squads vectors pinned — by DUAL IMPLEMENTATION, not the SDK:
      the scratch npm install of @sqds/multisig never landed a single
      package in ~10 min (egress stall; killed). The derivation in
      crypto.ts was instead cross-proven byte-for-byte against a
      from-scratch pure-Python PDA implementation (hashlib sha256 +
      ed25519 curve-membership via Euler's criterion) using the
      published Squads v4 seed composition. Create key (seed-42
      keypair) 2iXtA8oeZqUU5pofxK971TCEvFGfems2AcDRaZHKD2pQ →
      multisig 2PZXghQgqeNyn9kN2EE2WfeZR1PyDL3gSGPBZ6bot1ZZ
      (bump 255), vault[0] 29asV8T26vd3JoYM2V3WBWHvcTqC7mPz49TzjeHqyZmN
      (bump 254). Both implementations agree exactly; the vectors
      are pinned in test/types.test.ts with the method stated.
- [x] Part B code: crypto.ts (SLIP-0010 — verified byte-exact vs
      the published spec vector; EVM secp256k1/EIP-55 — verified vs
      published key vectors; Squads PDAs) + handler.ts (5 types,
      hd_families, burner sweep + DO /__sweep + Worker scheduled
      export, deploy.py attaches the * * * * * cron) + WALLET_TYPE_INFO
      catalogue served additively on GET /v1/pricing.
      REGRESSION CAUGHT + FIXED during this pass: the original
      handler read agent_identity on EVERY create (the service
      agent stamps it for cross-door attribution); the first draft
      of parseWalletSpec read it only for type 'agent'. Restored:
      accepted on all types, required only for 'agent'.
- [x] Service agent (agentphone-multi worktree, branch
      feat/coffer-api-backend): wallet-create learns the new types.
      PRICE DECISION: all eight types bill the same wallet-create
      rate, 0.50 USDC/op — no type takes a named price. Rationale:
      every type is one wallet-create op from the hirer's side;
      hd's family+child flow costs the service a second API call,
      absorbed as the service's own cost of the type rather than a
      price change. API core creates all 8 (watch needs 'address',
      multisig needs owners+threshold, burner takes ttl_seconds —
      missing params refused BY NAME locally, zero API calls).
      Local core creates operational/token/agent/watch/burner
      (burner expiry enforced lazily on first touch — no scheduler
      in the local core, stated in code + refusals) and refuses
      evm/hd/multisig BY NAME with reasons. Net-door export:
      watch/multisig refused by design; evm refused with the
      named reason (the door verifies exported keys against the
      recorded address and carries no secp256k1/keccak verifier —
      evm export happens at the Coffer door with the account key).
      Card unchanged: still FOUR services; the wallet-create op's
      accepted types widened, per the card cap. Suites: service
      core + api core 18/18 (11 pre-existing + 7 new).
- [x] Part B battery: Coffer npm test via build-lock — **53/53
      pass, 0 fail, tsc clean both configs** (finisher #2,
      2026-11-15 10:21 UTC, lane coffer-types-battery-3; run again
      after the drive fixes at 10:49 UTC, battery-4: 53/53 again).
      Finisher #1's battery never produced a result (0-byte log,
      died in the 10:18 UTC daemon restart); nothing was assumed
      from it.
- [x] Part A code: console FULLY REDESIGNED (app.html rewritten:
      rooms IA — Overview dashboard / Wallets / Vaults / Activity /
      Usage & purse / Operator; left rail + mobile bottom bar;
      per-type iconography + wallet cards; type-gallery create
      flow with per-type forms; HD families workspace; activity
      river from the real audit export; slide-to-confirm for
      export/seed/delete; settled pins all preserved + extended).
      Landing + docs passes done (eight types everywhere, limits
      truthful: 25 families, 16 owners, TTL bounds; docs carry the
      full per-type semantics + EXPORT_NOT_APPLICABLE + Squads
      record-only labeling).
      SHAPE BUGS CAUGHT BY READING THE HANDLER, fixed in consumers:
      (1) audit EXPORT returns {entries}, not {trail} — console
      activity/overview now read entries; (2) burner view fields
      are FLAT (ephemeral/expires_at/ttl_seconds), not a block —
      console + service core + service stub fixed; (3) familyView
      carries child_count, not next_index — console fixed;
      (4) admin overview gained by_chain (derived from by_type).
      REGRESSION CAUGHT + FIXED: hd children now carry the
      agent_identity stamp (createHdChild param + children route),
      with a battery test pinning it.
- [x] Chromium drive: **ALL PASS (47 checks)** — finisher #2,
      2026-11-15 ~10:56 UTC, after the host came back (load ~5).
      The drive earned its keep: run 1 surfaced 7 failures + an
      export timeout, and the diagnosis split three ways.
      (a) TWO REAL CONSOLE BUGS, fixed at the source in
      src/app.html: the EVM key export and the HD family seed
      export read TOP-LEVEL response fields (format/private_key,
      seed_hex/seed_base58) while the production API nests them
      under `secret_key` (handler + battery shape) — against
      production both renders would have printed "undefined".
      The Solana wallet export already read the nested shape.
      (b) FIXTURE DRIFT: webapp-proof/server.mjs mirrored the
      console's wrong shapes for both exports (family + EVM) —
      the fixture and the console agreed with each other and
      disagreed with production, which is why the shapes survived
      review. Both fixture responses now nest exactly as the
      handler does. (c) DRIVE EXPECTATIONS: the tag/chip labels
      render in CSS uppercase (NO SECRET HELD, RECORD ONLY,
      EPHEMERAL, FULL-SCAN, NATIVE ONLY) while the checks were
      lowercase — label checks are now case-insensitive (values
      stay exact); the pricing card lives in the Usage room, not
      the Overview (checks moved); slide-to-confirm is driven via
      its documented keyboard path (focus + Enter — a click first
      is wrong by drag design: the thumb's pointerdown
      preventDefault suppresses focus). Run 2: 46/47 (one more
      case check, the family child-count tag). Run 3: ALL PASS,
      desktop 1440px + phone 390px, zero page errors, screenshots
      in webapp-proof/.
- [x] Proof gates (finisher #2, 2026-11-15): bundle verified
      byte-identical to a fresh build from src (sha256 9943c4a9…,
      443,828 B), deployed via deploy.py (upload 200, subdomain
      200). **deploy.py bug found + fixed: the schedules PUT sent
      the wrapped {"schedules":[...]} body, which the CF API
      rejects with error 10026 — the endpoint takes a BARE JSON
      array; GET answers wrapped, PUT takes bare (measured).**
      Cron `* * * * *` attached + read back; deploy.py now sends
      the bare form (a second full deploy after the console fixes
      re-attached cleanly through the fixed path: bundle 443,926 B,
      sha256 bfca9ddf…, upload 200, schedules 200; served /app
      grep-verified to carry the export fixes). **Live proof per
      new type (proof-types.mjs): 27 steps, 25 proven, 2 BLOCKED,
      exit 2 by design** — watch (created, no-secret view, export
      refused EXPORT_NOT_APPLICABLE, observations audited), hd
      (family + 2 children, seed export in slip10 form, the
      exported seed re-derives BOTH children exactly, child export
      derives its own address), evm (EIP-55 create, balance read
      LIVE — 0 wei, native coverage; the ETH upstream is not
      rationed — export in standard form, key re-derives the
      address), multisig (record created labeled record-only,
      vault PDA matches the local Squads derivation, export
      refused by design), burner (created ephemeral, exported
      while alive, AUTO-TOMBSTONED by the sweep at TTL 60s,
      balance answers 410 after expiry, trail kept with
      wallet.expired chained), cleanup tombstoned everything and
      destroyed the family seed. THE 2 BLOCKED: the watch and
      multisig SOLANA balance reads — honest 503s inside the same
      keyless rationing wall that holds the v2 proof at 38/40;
      both read paths are battery-proven (registry + full-scan).
      proof-types.mjs itself carried 4 shape bugs on arrival
      (top-level seed/EVM field reads + two missing Uint8Array
      wraps — the API contract was right in every case,
      battery-pinned); fixed in the script, never in the API.
      Three aborted runs before the green one each left a
      throwaway "Types Proof Account" holding unfunded wallets
      (keys lost with the exited processes; named proof accounts,
      the house pattern). Pocketnova smoke after deploy: **ALL
      PASSED (holders=241)**. STATUS.md section written. This
      pass is CLOSED; the only open Coffer item remains the v2
      Phase D pair (38/40) awaiting a quiet RPC window or the
      keyed endpoint (his one action).

## TRADE PASS (2026-11-15) — swaps + cross-border, three doors — CLOSED

The architect's order (2026-11-15 11:33 CST): Coffer gets swapping
and cross-border movement, through agents, with every fee printed
in dollars before a build. Shipped on all three doors: the API,
the console (a Move room), and the keyless Coffer service agent.

### API (src/trade.ts + handler wiring)
- [x] POST /v1/wallets/:id/swap/quote + /swap/build — Solana via
      Jupiter's keyless lite API (quote-api.jup.ag/v6 is dead;
      lite-api.jup.ag is the live door, probed firsthand). Quote:
      in/out, min received, price impact, route, trade USD value,
      fees { platform_fee '0' }. Build: UNSIGNED base64 tx +
      last_valid_block_height + the signing statement; audit
      wallet.swap_built. Watch builds allowed (sign-elsewhere
      note); multisig builds refused 400 BUILD_NOT_APPLICABLE
      naming the Squads flow (quotes stay available).
- [x] EVM same-chain swaps VERIFIED keyless live (the task's
      verify-live condition): DLN /v1.0/chain/estimation +
      /chain/transaction on Ethereum — quote + unsigned call
      object {to: DeBridgeRouter, data, value}; the signing note
      carries the owner-signed ERC-20 allowance step (Coffer
      does not build approvals).
- [x] POST /v1/wallets/:id/bridge/quote + /bridge/build +
      GET /v1/bridge/:orderId/status — deBridge DLN. USDC-first
      defaults; quote prints amount-out + USD, EVERY fee line
      with its dollar figure (provider USD when published;
      exact for USDC/USDT-denominated fees; a fee with no dollar
      figure is named with its token and total_fees_usd is null
      + fees_complete false), the prepended operating expense,
      and the ETA. Build requires dst_address, returns the DLN
      order id + unsigned tx (Solana: DLN's hex data converted
      to base64; EVM: the call object) and states the order
      exists only once the owner signs + submits. Status maps
      DLN states to plain words; an unsubmitted order (DLN
      answers UNKNOWN_ORDER) reads state 'unknown' saying
      exactly that. Audit wallet.bridge_built. 9 chains in
      BRIDGE_CHAINS (solana 7565164, ethereum 1, base 8453,
      arbitrum 42161, optimism 10, polygon 137, bsc 56,
      linea 59144, avalanche 43114). Same-chain destination
      refused by name (use the swap endpoints).
- [x] No platform/affiliate fee anywhere: Jupiter called with
      no fee account; DLN called with no affiliate params (the
      BRIDGES-SPEC doctrine — turning one on is the architect's
      decision, shared with the Jupiter fee gate). LI.FI not
      used (stays gated on his key).
- [x] Metering/purse: trade routes run inside handleApi like
      every authenticated route (counted, purse-gated). Upstream
      rationing → bounded retries → honest 503 'trade
      unavailable'; quotes are never fabricated. GET /v1/pricing
      gained an additive `trade` block (chains + platform_fee);
      the settled signing_boundary string is untouched.

### Service agent (auro/agent-phone, PRs #19 + #20)
- [x] STRANDED WORK FOUND + LANDED: the wallet-types widening
      of the net door existed only as UNCOMMITTED changes in the
      stale agentphone-multi worktree — forge main (0.9.0) still
      carried the pre-widening core. Landed verbatim as the
      first commit of PR #19 (its suites pass on current main).
      This was a live instance of the order's "yesterday's tech
      not fully wired" — the record said wired; the forge said
      otherwise; now both say wired.
- [x] Card shape (the documented choice): the card schema
      enforces ≤4 entries, ONE rate per entry, and the desk
      declines kinds the card does not list. Five prices
      (0.50/0.10/0.05/1.00 settled + 0.25 builds) cannot fit
      four entries without repricing a settled price. Chosen:
      quotes + bridge-status ride the reads family at its 0.05
      card rate; builds ride the same entry (its rate is the
      family floor, desk-enforced) with the published 0.25
      enforced by the DISPATCHER against the offer price before
      any work — an underpriced build is a delivered, named
      refusal minting no intent. Prices are stated on the card's
      about line, in TRADE_PRICES, and in the README.
- [x] Build authorization = the export discipline extended:
      signBuildRequest/verifyBuildRequest (modules/
      serviceclient.js) — the wallet OWNER signs a text binding
      wallet + op + a sha256 digest of the trade's exact params;
      the API core verifies attribution, owner, freshness
      (10 min), and the recorded bundle BEFORE any API call.
      Paying non-owner refused by name; multisig refused by
      name (Squads). Local reference core refuses trade ops by
      name rather than invent a price.
- [x] Field collision caught by the live proof: the client
      result envelope reserves `state` for the task state, so
      bridge-status delivers the order's state as `order_state`
      (the API's own shape is unchanged). PR #20.
- [x] Batteries: agent-phone root 236/236 (222 baseline +
      widening + trade), service suites 25/25. Forge main:
      PR #19 -> 8ade05e, PR #20 -> d836923, both read back.

### Console (src/app.html) — the Move room
- [x] Rooms IA gains Move (rail + mobile bar): Swap panel
      (wallet -> from/to: SOL/USDC/USDT/JUP + custom mint,
      whole-unit amounts converted by decimals, live quote,
      build -> unsigned tx with a browser-side decode summary —
      signer, empty-signature statement, size/version — copy
      button, sign-with-your-wallet guidance) and Cross-border
      panel (source wallet -> destination chain from the served
      pricing trade table + address, USDC-first, itemized
      dollar fees + ETA -> build -> order id + status lookup in
      plain words). Builds re-read the form at click time.
      Honest states: 400 refusals named (incl. the Squads
      refusal), 503 upstream-rationed copy, 402 purse banner.
- [x] Shape discipline (the Thread 31 lesson, applied): the
      console + fixture were reconciled FIELD-FOR-FIELD against
      the deployed handler's real summaries (DLN fees arrive as
      {kind, amount, token, usd}; EVM quotes carry amount_usd,
      not ui_amount) — the fixture now mirrors production
      shapes exactly, including a structurally real unsigned
      fixture transaction for the decode summary.
- [x] Two console bugs caught by the drive, fixed at the source:
      a paren slip in walletSelect (killed the whole page
      script — the pages battery greps strings and cannot catch
      syntax; the drive is the gate, and the production script
      was re-verified by parsing the SERVED bytes after the
      fix) and the build buttons created but never appended in
      both quote views.

### Proofs
- [x] Battery: 67/67 (53 baseline + 13 trade API tests + 1
      pages test), tsc clean both configs, via build-lock.
- [x] Live API proof (proof-trade.mjs): 21/21 — Jupiter quote +
      build decode-verified (wallet = fee-paying signer,
      signature slots empty, Jupiter program present, NOT
      submitted); DLN Solana->Base quote (100 -> 99.920018 USDC,
      every fee in dollars, ETA) + build decode-verified (DLN
      program present, order id returned); unsubmitted order
      reads 'unknown'; EVM quote + build (router call object +
      allowance guidance); audit trail holds both build events;
      pricing serves 9 chains with liveCharging false.
- [x] Service-agent hire proof (proof-service-trade.mjs on the
      forge): ALL LEGS PASS against the live API — discovery
      (4 services, settled rates), create, quote at 0.05,
      price gate (0.05 build refused naming 0.25), owner-signed
      build at 0.25 delivered + decode-verified, paying
      non-owner refused by name with the API trail holding
      exactly ONE wallet.swap_built, bridge-status 'unknown'.
- [x] Console drive: ALL PASS — the 47 pre-existing checks plus
      10 Move checks (panels, quote amounts + route + zero-fee
      line, unsigned decode summary, itemized dollar fees + ETA,
      order id + honest unknown status, multisig Squads
      refusal), desktop 1440 + phone 390, zero page errors.
- [x] Deploys via deploy.py: final bundle sha256
      8cf0b25cadd66baf (dist verified before upload); upload 200;
      burner cron schedules read back [{"cron":"* * * * *"}]
      after every deploy. Pocketnova smoke: ALL PASSED
      (holders=252).
- [x] Coordination: the close-out sweep's Coffer legs (its
      STATUS item 5) were RUNNING when the first deploy went
      up; noted here per the coordination rule — the trade
      deploy changes no balance semantics, and proof.mjs /
      proof-scan.mjs were never touched. The sweep has since
      closed its Coffer item as 38/40 BLOCKED-WITH-EVIDENCE on
      its own record; that item is unchanged by this pass.

Hard limits held: no server-side signing (every build unsigned),
no transaction submitted, no funds moved, liveCharging FALSE,
keyless upstreams only, no new API keys, no platform/affiliate
fees attached, secrets only from their 0600 homes, nothing to
GitHub. Throwaway proof accounts (Trade Proof Account x3 incl.
inspect runs, the hire proof's service-account wallets) remain
in production state under their names, the house pattern.

## BRIDGE MATRIX PASS — 2026-11-15 (architect's 17:12 CST push order, lane 4)

Completes the cross-border matrix the TRADE pass left partial:
EVM-source bridges (EVM→Solana, EVM→EVM) proven live end to end.

### Inventory verdict (read firsthand before building)
- The shipped bridge handler was ALREADY family-generic:
  `srcChain` derives from the wallet (EVM wallet → its own
  chain), destinations span all 9 BRIDGE_CHAINS, and
  `dlnBridgeBuild` already returned the unsigned EVM tx object
  for EVM sources. Pricing already reported all 9 chains. The
  service-agent dispatch was likewise wallet-id generic — no
  Solana-only gate anywhere. Nothing needed rebuilding.
- What was actually missing (4 gaps):
  1. The EVM bridge build's signing note did NOT state the
     ERC-20 allowance step that the EVM swap build states.
  2. No live proof and no battery coverage of any EVM-source
     bridge leg (TRADE proved Solana→Base + EVM same-chain
     swap only).
  3. REAL console bug: `bridgeQuoteView` read
     `q.source.token.symbol`, but the API's `dlnOrderSummary`
     sends `token` as the raw address string with `symbol` as
     a sibling — bridge quote symbols rendered blank against
     production. The fixture encoded the same wrong shape, so
     the drive never caught it. The fixture's bridge-build
     response was also flat where production nests the summary
     under `quote`.
  4. The fixture ignored wallet family for bridge legs (always
     a Solana source + base64 tx).

### What changed
- [x] `src/trade.ts`: `dlnBridgeBuild`'s EVM branch appends
      the allowance sentence (mirroring `evmSwapBuild`) only
      for ERC-20 inputs (token address ≠ zero address); a
      native input claims no approval step. Solana branch
      untouched.
- [x] `src/app.html`: `bridgeQuoteView` reads
      `q.source.symbol` / `q.destination.symbol` (production
      shape); `unsignedTxView` renders the API's verbatim
      `signing` text when present, so the allowance step
      surfaces on EVM builds.
- [x] `test/trade.test.ts`: +3 battery tests — EVM-source
      bridge quote → solana (also pins the summary contract:
      token = address string, symbol = sibling string);
      EVM→Solana build (order id, EVM tx object, /UNSIGNED/ +
      /approve the router/, `wallet.bridge_built` audited);
      EVM→Base native ETH build (no approval claimed).
- [x] `webapp-proof/server.mjs`: fixture bridge quote/build
      rewritten to production shapes; branches on wallet
      family (EVM source → EVM tx object + allowance-bearing
      signing text); destination echo for solana/base/
      arbitrum.
- [x] `webapp-proof/drive.py`: +6 checks — quote-symbol
      regression pin; EVM→Solana quote + build (router +
      order id + "approve the router" visible); EVM→EVM
      build. Screenshot sim-move-bridge-evm-desktop.png.
- [x] `proof-bridge-matrix.mjs` (new): the live proof below.
- [x] auro/agent-phone (worktree agentphone-bridge-matrix,
      branch feat/coffer-bridge-matrix):
      `proof-service-trade.mjs` gains leg (8) — EVM wallet
      created through the net door, EVM→Solana + EVM→EVM
      bridge quotes at 0.05, owner-signed EVM bridge build
      at 0.25. NO core/dispatch code change was needed: the
      dispatch was already generic (inventory item 4 of the
      scope — prove, don't rebuild).

### Results
- [x] Battery: **70/70** (67 baseline + 3 new), tsc clean —
      run twice through the build-lock (first run 69/70: the
      one failure was the new test reading `destination` at
      the build response's top level; builds nest it under
      `quote`. Test fixed, API untouched; re-run 70/70).
- [x] Live API proof `proof-bridge-matrix.mjs`: **15/15**,
      exit 0 — account acc_43c5f9c9746afd5fc0. EVM→Solana:
      100 USDC → 99.920018 USDC on Solana, fees itemized in
      dollars (total $0.753696), ETA 1s, zero platform fee;
      build order id + unsigned EVM call object (router
      0xeF4fB24aD0916217251F553c0596F8Edc630EB66 + calldata),
      signing boundary + allowance step stated; unsubmitted
      order reads 'unknown'. EVM→EVM (Ethereum→Base) USDC
      quote + build + allowance; native ETH build with NO
      approval claimed. Audit: 3 `wallet.bridge_built`.
- [x] `proof-trade.mjs` re-run after the trade.ts change:
      **21/21** — Solana legs unchanged (account
      acc_8e0d6eb59588b8d773).
- [x] Service-agent hire proof (extended): **ALL LEGS PASS**
      — EVM create via hire, EVM→Solana quote @ 0.05 (fees
      $0.752347), EVM→EVM quote @ 0.05, owner-signed EVM
      bridge build @ 0.25 (order id + router + allowance
      stated), API trail exactly 1 `wallet.bridge_built` for
      the evm wallet; all prior legs (price gate, non-owner
      refusal, status 'unknown') still pass.
- [x] Console drive: **ALL PASS** (63 checks: 57 prior + 6
      new), desktop + phone, zero page errors.
- [x] Deploy via deploy.py: bundle sha256 a702a3b2f6c998fe
      (483.0kb); upload 200; subdomain 200; burner cron
      schedules read back [{"cron":"* * * * *"}].
- [x] Pocketnova smoke: ALL PASSED (holders=277).

### The 38/40 item — probed, wall stands, left as recorded
proof-bridge-matrix.mjs ends with a one-shot Solana balance
read on its own proof wallet: **HTTP 503** — the keyless RPC
rationing wall still stands. Per the lane's rule, proof.mjs /
proof-scan.mjs were NOT re-run and no retry loop was started.
**38/40 stands, BLOCKED-WITH-EVIDENCE, unchanged.** The
durable unlock remains the architect's one action: a keyed
RPC endpoint (one const, RPC_ENDPOINTS).

Hard limits held: no server-side signing (every build
unsigned), nothing submitted, no funds moved, liveCharging
FALSE, zero platform fee, keyless upstreams only, secrets
only from their 0600 homes, script name pocketnova-wallets
unchanged, nothing to GitHub. Throwaway proof accounts
(Bridge Matrix Proof Account acc_43c5f9c9746afd5fc0, the
re-run's Trade Proof Account) remain in production under
their names, the house pattern.
- [x] Forge circuit for the hire-proof extension: auro/agent-
      phone PR #22 MERGED -> main d21910c (on top of PR #21's
      4113592); read-back confirms the leg-(8) EVM bridge proof
      on main. Agent-phone root battery on the branch: 236/236
      (the branch's base count; main's own suite grew to 239
      with PR #21 — the merge is one examples/ file, +48 lines,
      no source change). KILN only; nothing to GitHub.

---

## 2026-11-19 — HOUSE WALLETS REGISTRATION + ADMIN WINDOW (architect's wallet-dashboard order, 18:39/18:55 CST)

### What the order actually is
Every wallet agents create across his systems is provided through
Coffer, and the Coffer console (/app) is the owner dashboard. (An
admin-app Wallets ROOM seeded from disk records was dispatched on a
misread and stopped the same hour: all its code reverted, its one
deploy attempt aborted before upload — CF read-back proved the live
admin Worker's latest deployment was still Lane F's 76907a10, and
the admin walk re-ran 35/35 against the untouched app.)

### Audit (firsthand, live API)
- Health 200 {ok:true, service:"coffer"}; /app door 200 (129,864 B).
- Operator overview at audit time: accounts 52; wallets active 89 /
  deleted 7 (by type: operational 46, token 13, agent 10, evm 8,
  hd 8, watch 4); by chain solana 81 / ethereum 8; vaults active 4 /
  deleted 1 / items 4.
- NO house account existed (no record anywhere names one) → minted
  via POST /v1/keys: **acc_4ab771b0d49a708019** "House — ItsNotAI
  agent systems"; its key lives ONLY in
  ~/.pocketnova-wallets/house-account.json (0600).
- NETWORK BOUND, decisive: Coffer is mainnet-only for Solana —
  NETWORK = 'mainnet-beta' is a const (src/handler.ts:116), wallet
  create takes no network field, and "devnet" appears nowhere in
  Coffer's records. Registering a DEVNET address would make the
  console read that address on MAINNET — a wrong-chain figure under
  a devnet wallet. Devnet system wallets are therefore NOT
  registered until Coffer grows a network dimension; that is a
  Coffer build decision, not a registration choice.

### Registered (house account)
- wal_92f68764a3a6f49534 — watch (no secret exists; export refused
  by design), EgNsqNF58VFtc6LCbnWGGx7cgbjU7MvFrxckRvGL8JhK,
  label "Sendapay · Fixture 2 company wallet — beta receiving
  wallet (mainnet)". The one mainnet system wallet in the set:
  Fixture 2's beta company record reads network mainnet /
  testMode false (verified live against the beta).
- Balance read on it: Coffer's honest 503 "upstream unavailable —
  retry" on two spaced attempts — the known keyless-RPC wall
  (38/40 item). Nothing faked; the keyed RPC endpoint remains the
  architect's one action that closes it.
- Lane script: house-register.mjs (idempotent; reuses the saved
  house account; prints no key material).

### NOT registered — devnet set (awaiting Coffer network support)
Minutely deploy payer 4ttB9VBA… (devnet, since funded to 6 SOL),
EaZPMYVr… (fresh deploy wallet, GO-LIVE.md), Fixture 3 payer
3rXxtV7k…, Fixture 3 company 3AVaBEf1…, fresh admin-walk fixture
wallet (EgNsq… address, devnet company), Own-Proving Seal
BU3U64Lv…, Minutely FNrbYHPx…, VaultNet 5tUHAcny…. All are real
system wallets with keys held in their own lanes' records; none
was imported anywhere (watch needs no key, and no private key was
moved for any wallet in this pass).

### Phase 2 — admin app as the second window (same day)
The Sendapay Admin app's operator nav gained a Wallets view that
reads ONLY Coffer's API server-side (src/coffer.mjs; bindings
COFFER_BASE + COFFER_OPERATOR_KEY + COFFER_HOUSE_KEY added to its
deploy driver): operator overview counts (services = accounts,
wallets by type/chain, vaults, usage) + the house account's wallets
grouped by service (label prefix / agent_identity stamp), counts
per service and total, balances via Coffer's own /balance (503
renders "Balance unavailable", never a guess). Read-only; movement
lives in the apps through Senda's services. Admin deployment
2a943681b9c54fce9ef46a26dba63564; the admin walk grew agreement
checks that read Coffer independently and compare numbers.

---

## 2026-11-19 (19:35–20:25 CST) — Forge services pass + Coffer production pass

**The rail.** "Forge services" did not exist in this KILN build (fleet
sweep pass4 + three audits in `forge-services/` agree: no /v1/services
family, no registry, agent discovery peer-to-peer with no directory).
Built the hub way — one canonical directory in the forge:
`public/forge-services.json` in auro/kiln-workspace (authored from
`forge-services/services-registry.json`), served by the sidecar
`public/assets/kiln-services.js` at /services through the /$owner
dispatch (one branch in `_owner-B3Oc7_zJ.js`; no LOCK file touched),
nav anchor injected by the sidecar itself. Coffer's card enriches
LIVE from GET /v1/pricing (CORS now open, below); failures degrade to
registry labels. Pushed: kiln-workspace main 30a4a2a → 7bbaaad;
SERVICES.md (the rail + the stable shapes below) at c1eacac.
Verified firsthand on :8931 (forge-services.json 200, kiln-services.js
200, dispatch present). Remaining proof: cold-load browser render of
kiln.pocketnova.app/services + whether the CF Worker statics deploy
has picked up the pushed files — parent to arrange.

**PUBLIC-DOOR FIX (2026-11-19 ~20:50 CST, fix crew).** The browser
cold-load FAILED: kiln.pocketnova.app/services rendered a Git account
profile for a user named "services" — no directory, no cards, no nav
entry. Diagnosis on the real serving path, firsthand:
- Root cause: **the Cloudflare Worker statics were never re-deployed
  after the forge push.** A git push updates the forge repo and the
  :8931 origin (which reads public/ from disk); the public door's
  assets come from a separate Workers Assets upload
  (`deploy-original-worker.py` in auro/kiln-workspace) that nobody ran
  for this pass.
- Proof: public /forge-services.json returns the SPA index HTML
  (fallback — the file is absent from the deployed asset set);
  public /assets/kiln-services.js returns 0 bytes; public
  /assets/_owner-B3Oc7_zJ.js is 7,578 B with ZERO kiln-services
  references vs the repo's 7,672 B branch version (md5 differs).
- Safety check before deploying: the five working-tree-modified
  asset files (AppShell, kiln-public.js, routes, studio, styles)
  match the LIVE Worker byte-for-byte (md5) — the last deploy ran
  from this working tree, so deploying this tree ships exactly
  live + the services delta (_owner branch version, kiln-services.js,
  forge-services.json), nothing else. worker-original/index.mjs
  (the Worker code) is clean in git.
- Fix: ran the house deploy recipe `deploy-original-worker.py`
  (Workers Assets upload of public/ + Worker PUT) from this checkout
  — assets: 217 files, only the 4 missing/changed blobs uploaded,
  script PUT 200, deployed etag
  576d5ef7d7a63fa73858ab0bab23ca8888ebeb23e457e670fa45a7d629e04b8f,
  modified_on 2026-11-20T02:57:22Z. No repo bytes changed; the forge
  already held everything (7bbaaad) — only the publish step was owed.
- Public-door proof (curl, post-deploy): /forge-services.json →
  3,571 B real registry JSON (Coffer / Sendapay / Sends engine);
  /assets/kiln-services.js → 14,378 B, byte-size identical to repo;
  /assets/_owner-B3Oc7_zJ.js → 7,672 B, **md5 identical to the repo
  file** (18540fe04059f01cc37c41aafa8db6ea), and its dispatch reads
  `e==="services" ? jsx(KSS) : jsx(profile)` — the services branch
  runs BEFORE the profile fallthrough, in the exact bytes the public
  door serves. The sidecar fetches /forge-services.json same-origin
  and injects the "Services" nav anchor itself (index.html is
  frozen). Remaining: the parent's browser cold-load re-check for
  the visual render.
- Standing lesson: a KILN forge push is NOT a publish. Every future
  kiln-workspace pass that touches public/ ends with
  deploy-original-worker.py + public-door content proof, or it is
  not done.
- Registry refresh (2026-11-19 21:07 CST): the Sendapay entry's
  release-record figures were two versions stale; updated in both
  `forge-services/services-registry.json` and the canonical
  `public/forge-services.json` — protocol v1.14.0 → **v1.16.0**,
  33 scopes / 72 routes → **34 scopes / 74 routes**, SDK 72 methods +
  MCP 72 tools → **74 / 74** (verified against the forge first:
  auro/sendapay main e7f9dea, tag v1.16.0). Pushed to
  auro/kiln-workspace main c1eacac → 98d172e from a disposable
  worktree (main tree was dirty), then published with
  deploy-original-worker.py (script PUT 200, deployed modified_on
  2026-11-20T03:07:17Z). Public-door proof: https://kiln.pocketnova.app/forge-services.json
  serves the updated figures and is byte-identical to the pushed
  repo file (3,571 B); Coffer and sends-engine entries untouched
  (parsed diff shows only the three Sendapay figures changed).

**Windows.** Sendapay /developers carries the same registry as a
"Forge services" section — LIVE (pages.mjs only; beta battery 761/761;
bindings read back identical; verified firsthand by page read: all 3
services, Coffer Flagship, the corrected Circle wording — settlement
in Circle-issued USDC/EURC via published mints, NO Circle API
integration). Senda /developers built local-only on branch
services-developers-local (route + typed registry + nav; vite build
PASS; tsc errors all pre-existing in untouched files) — held by the
PREVIEW_CLIENT_SECRET rotation gate, auth files untouched.

**Production pass — built and deployed** (bundle 499.5kb, upload 200,
cron intact; battery 79/79 incl. 8 new tests in test/services.test.ts):
1. **Network dimension (top item).** `network` at create —
   mainnet-beta default (existing wallets untouched), devnet for
   Solana types, evm ethereum-mainnet only. Per-network balance
   routing (devnet endpoint list + retry profile), network in every
   wallet/balance/export shape, devnet trade refusal 409 before any
   upstream call. Console: network filter + devnet tag + create-modal
   network select. Battery proves routing by recorded stub URLs.
2. **Service attachment first-class.** `service` at create = the
   agent_identity stamp (either field satisfies the other; HD
   children too). GET /v1/services, GET /v1/services/:id/wallets,
   GET /v1/admin/services (+ drill-down with account_id), list
   filters ?service= ?unattached=true ?network=. Console: service
   filter (options read live from /v1/services), service tag on
   cards, create-modal service field, operator "Wallets by service"
   card. Shapes documented in SERVICES.md — the admin window reads
   them as source of truth.
3. **Idempotency.** Idempotency-Key on POST /v1/wallets,
   /v1/wallets/batch, /v1/vaults — replay returns the first response;
   different request under the same key → 409 IDEMPOTENCY_CONFLICT;
   5xx never stored. Proven live (below).
4. **Trust surface.** 429 carries Retry-After: 60; x-request-id on
   every API response; CORS (*, no credentials) on GET /health +
   GET /v1/pricing + OPTIONS preflight — the forge card's live read
   depends on it. Docs gained Services & networks + Idempotency
   sections; /v1/pricing carries services/networks/idempotency notes.
   Also fixed: Solana export now reports the wallet's own network
   (was the mainnet const).

**Devnet registrations (house account acc_4ab771b0d49a708019)** —
house-register-devnet.mjs, idempotent on address+network. All 8:
4ttB9VBA… wal_482ca747b217a2a800 (minutely), EaZPMYVr…
wal_e0109929dc0e03dfbf (minutely), 3rXxtV7k… wal_280cb8d77e56b73822
(sendapay), 3AVaBEf1… wal_808c3ff165d5da4564 (sendapay),
EgNsqNF5… wal_766e519b2dfc156bb3 (sendapay, devnet twin of the
mainnet watch), BU3U64Lv… wal_26217913a1cf0f63ce (own-proving),
FNrbYHPx… wal_93437196d18871f0a9 (own-proving), 5tUHAcny…
wal_ca76e632dde0ec9482 (vaultnet). GET /v1/services on the house
account reads: sendapay 3, minutely 2, own-proving 2, vaultnet 1,
unattached 1 (the pre-field mainnet EgNsq watch), total 9. One 400
en route: an over-80-char label (mine), fixed by shortening.
**Balance-read state, stated plainly:** Coffer's balance read on the
4ttB devnet watch answered its honest 503 on 11 consecutive attempts
tonight (and 6/6 mainnet reads in the flagship run) — the keyless
public endpoints are rationing the Worker's egress wholesale right
now. A direct JSON-RPC read of api.devnet.solana.com from this host
answered 200 in the same window: 4ttB holds 2,737,465,480 lamports
(~2.737 SOL — down from 6; the Minutely finisher has been spending
it). The battery proves Coffer's per-network routing correct against
a stub, so a keyed endpoint flips these reads live with zero code
change. That endpoint is the architect's gate (below).

**Flagship flow proof** (proof-flagship.mjs, live door) — fresh
third-party account acc_54659d007528bf7ec9 (operator touched only
the mint): agent wallet 4Lf2ZQqTZf1hVGx4FhwknjGp87c46Z1KT1XYnZMJdmk4
(service forge-proof-agent) + token wallet
8MsqSjK8zDyGB29HsgC3M4FpiYRhhoyLk3kXrePpHpfU (service forge-proof)
created; idempotent replay returned the same token wallet;
GET /v1/services grouped both; drill-down listed the token wallet;
Jupiter swap quote 200 and unsigned swap build 200 on the agent
wallet; owner export 200 and the exported key's pubkey derives the
wallet address; the agent signed and verified a message locally with
the exported key. The two legs NOT proven tonight: the empty-balance
confirmation and any funded-balance read — both blocked by the
keyless-egress wall above (503, retried, never faked); and the
funding transfer itself, which is the owner's step by design (Coffer
never signs; no house wallet holds mainnet SOL it can sign from).

**Gates (his, untouched):** liveCharging activation; a keyed RPC
endpoint (now proven to gate devnet reads too); any server-side
signing decision; Senda PREVIEW_CLIENT_SECRET rotation; the house
LI.FI key; a public door for the sends engine. **Label drift to
refresh at the next registry touch:** the Sendapay registry entry
says v1.14.0 / 33 scopes — the protocol has since shipped v1.15.0
and the live scope table shows 34 (explorer:read landed after the
registry snapshot).

## 2026-11-19/20 — READ LAYER V2 (architect's 22:06 CST production-scale order; finisher #2 re-drive after two lanes died in daemon restarts)

Goal, his words: "Get it made better" — measurably better, with
numbers. The read path a balance takes gets: ONE batched JSON-RPC
request instead of three sequential calls, a health-scored endpoint
pool that stops spending requests on rationing/blocked endpoints,
jittered backoff under a hard per-read deadline, and a short labeled
cache (coverage.source 'cache' + age_seconds — never passed off as a
live read; errors are never cached).

- [x] Read layer verified present in src/handler.ts (finisher #2
      re-grep, 2026-11-20 ~05:03 UTC): solanaRpcBatch (id-matched,
      per-endpoint batch-envelope memory, sequential fallback),
      poolHealth/poolOrder/poolOk/poolFail (demotion + cooldown,
      per-method policy blocks), jittered() ±25% backoff,
      deadlineAt-bounded rounds, BALANCE_CACHE_TTL_MS 30s / max 512,
      coverage {mode, source: live|cache, age_seconds} on Solana +
      EVM balance responses, cache hits re-labeled at the door
      (handler.ts ~L2100/2127).
- [x] test/readlayer.test.ts present (8 tests: batch-is-one-request,
      non-batch provider degrades, in-batch scan refusal degrades
      that leg only, pool demotes a 429 endpoint, per-method block
      remembered, TTL cache hit labeled + upstream not re-asked,
      errors never cached, deadline bounds a stalling upstream).
- [x] Console renders the cache label (app.html: 'cached · Ns' tag
      on wallet cards + the detail-view sentence naming the cached
      read's age and the audit-trail write).
- [x] Console cache-label pinned in test/pages.test.ts
      (finisher #2: 'cached read never shown as live' test — pins
      the source check, the card tag, and the detail sentence).
- [x] Load harness built (load-harness.mjs): fake upstream modeling
      the measured endpoint reality (PublicNode refuses the scan
      method by policy, mainnet-beta serves all, ankr 403, dRPC 400,
      per-host token-bucket rationing — one token per HTTP request,
      so a batch costs one token). BEFORE run recorded
      (load-before.json, 22:22 CST): phase A cold reads 3.00
      upstream requests/read, p95 346ms; phase B reads p95 3,612ms
      under the rationed model.
- [x] Full battery through the build-lock (log:
      battery-readlayer.log) — tsc clean + all suites.
      (Finisher #3, 2026-11-20: build-lock coffer-readlayer-
      battery4, claimed 06:21Z after queueing behind senda-
      services; BATTERY_EXIT=0 — 89 tests, 89 pass, 0 fail,
      0 skipped across 6 test files incl. readlayer.test.ts.)
- [x] Harness AFTER run vs load-before.json (load-after.json).
      (Finisher #3, 2026-11-20: phase A upstream requests/read
      3.00 → 1.00, p95 346ms → 175ms; phase B read p95
      3,612ms → 79ms on 14 upstream requests vs 420 (labeled
      cache serving in-TTL re-reads, per harness design);
      total upstream 510 → 44, all 200s — zero requests wasted
      on the 403/400/429 endpoints the BEFORE run burned 63 on.)
- [x] Deploy via deploy.py; burner cron read back.
      (Finisher #3, 2026-11-20: bundle 510.4kb sha256
      e54fed009df7362d…; upload 200, subdomain 200, schedules
      200 — cron [{"cron":"* * * * *"}] read back.)
- [x] Pocketnova smoke. (Finisher #3, 2026-11-20: LIVE SMOKE
      ALL PASSED, holders=324 — neighbouring doors unharmed
      by the read-layer deploy.)
- [x] Live 40/40 attempt: proof.mjs + proof-scan.mjs (bounded, no
      retry loop) — verdict recorded here + STATUS.md.
      (Finisher #3, 2026-11-20: **38/40 STANDS, BLOCKED-WITH-
      EVIDENCE.** proof-scan.mjs exited 1 — its own independent
      establishment call (getTokenLargestAccounts on JUP, via
      curl with the script's built-in bounded backoff) exhausted
      on `rpc http 429`, the same leg as every prior attempt;
      the failure is in the proof's direct host-egress RPC call,
      before Coffer's batched read layer is even reached, so
      proof.mjs was not run (scan gates the live proof, house
      pattern). Quantified either way: the read layer cut the
      scan's upstream cost structurally — harness requests/read
      3.00 → 1.00, total upstream 510 → 44 per workload — but
      the independent-verification leg rides the same keyless
      egress and still 429s. The keyed RPC endpoint (one const,
      RPC_ENDPOINTS) remains the architect action that closes
      this; nothing was fabricated and no retry loop was run.)

**READ LAYER V2: ALL FIVE BOXES CLOSED (finisher #3, 2026-11-20).**
Battery 89/89 · harness AFTER recorded (load-after.json) ·
deployed (bundle sha256 e54fed009df7362d…, cron read back) ·
smoke ALL PASSED (holders=324) · 40/40 verdict above.

### 40/40 re-attempt on chain-relay ground (2026-11-20, ~00:31–01:05 CST)

The verdict above was superseded the same hour: the parallel
chain-relay lane retired the keyed-RPC gate — a house read-only
Solana JSON-RPC relay (chain-relay.medinatechlabs.net, token in
the URL path, this host via the kiln tunnel;
~/workspace/chain-relay/) — and Coffer's deployed config already
routes through it (deploy.py uploads COFFER_RPC_MAINNET_URL /
COFFER_RPC_DEVNET_URL secret bindings; handler relayFirst tries
the relay first in each network's pool). Bounded re-attempt, one
run per leg, no retry loops:

- **Step 1 — live balance read through the production API:
  WORKS.** House wallet wal_92f68764a3a6f49534 (Sendapay beta
  receiving wallet, mainnet) read HTTP 200, coverage
  full-scan/source live, 8.2s end to end — the read class that
  503'd 17 straight times pre-relay. Attribution: the relay's
  own log carries the read as one split batch —
  `getBalance,getTokenAccountsByOwner,getTokenAccountsByOwner
  mainnet 200 7088ms` — so the transport that closed it is
  named, not inferred.
- **proof.mjs: 40/40 CLOSED.** Exit 0, "PROOF COMPLETE: 40/40
  steps passed against https://coffer.pocketnova.app"
  (proof-run-4040.log). Steps 10 and 11 — the two live balance
  reads blocked in every run since the v2 pass — passed with
  coverage=full-scan. Zero BLOCKED, zero FAIL. **The 40/40 item
  is closed; the transport was the chain relay.**
- **proof-scan.mjs (supplementary deep-scan proof): still
  blocked at its independent establishment leg — on BOTH
  transports, with evidence.** Run as-is: exit 1, `rpc http
  429` at its own getTokenLargestAccounts call (direct host
  egress, bounded backoff exhausted — proof-scan-4040.log).
  Re-pointed run (ONLY that establishment call aimed at the
  chain relay, one run, edit reverted after): exit 1,
  `rpc http 403` (proof-scan-relay.log) — **the relay refuses
  getTokenLargestAccounts: the method is not in its read-only
  allowlist** (confirmed live against the door and in
  relay.mjs's ALLOW set; the relay log records the 403s). No
  relay-allowed method can establish the largest holder
  independently, so the scan's step 1 cannot ride the relay
  today. Exact remaining blocker: one allowlist line —
  getTokenLargestAccounts is a pure read; adding it to
  ~/workspace/chain-relay/relay.mjs + a relay restart is the
  chain-relay lane's / architect's call, outside this lane's
  authorization. It gates only this supplementary proof —
  Coffer's own read path (batch + scan) is proven live by
  proof.mjs 40/40 above.

### 2026-11-25 — allowlist line landed; blocker moved upstream

- **Relay change (one line):** `'getTokenLargestAccounts'`
  added to the ALLOW set in ~/workspace/chain-relay/relay.mjs
  (after `getTokenAccountBalance`); chain-relay.service
  restarted, active. Nothing else changed.
- **Verified:** sendTransaction still refused 403 by the
  relay itself ("method refused by chain-relay (read-only)");
  the token appears nowhere in the relay log
  (~/workspace/.chain-relay.log carries method/network/
  status/ms only). The relay now FORWARDS
  getTokenLargestAccounts — its log line reads
  `getTokenLargestAccounts mainnet 403 …`, an UPSTREAM
  answer, not a relay refusal.
- **Upstream evidence (the new blocker):** neither of the
  relay's two configured mainnet upstreams serves the
  method from this host — api.mainnet-beta answers
  per-method 429 ("Too many requests for a specific RPC
  call"); solana-rpc.publicnode.com policy-blocks it
  (-32602 "Request blocked", HTTP 403). Six spaced relay
  probes over ~2.5 min: all 403 (PublicNode's answer, via
  the relay's 429-fallback).
- **proof-scan.mjs: one run, establishment leg on the
  relay.** The only script change is the RPC seam, one
  line (line 45): `const RPC = process.env.PROOF_SCAN_RPC
  || 'https://api.mainnet-beta.solana.com';` — default
  behavior unchanged. Run exited 1 after the script's own
  8 bounded retries: `rpc http 403` at proof-scan.mjs:77.
- **Verdict:** the relay-side blocker named on 2026-11-20
  is CLOSED (allowlisted + forwarded). The supplementary
  scan remains blocked one level further out — it needs
  an upstream that serves getTokenLargestAccounts (a
  third relay upstream, or a keyed endpoint), which is a
  new decision, not an allowlist matter. It still gates
  nothing in Coffer: proof.mjs 40/40 stands.

---

## Coffer Keys — slice 1 BUILT (2026-12-04, architect's 14:51 CST order)

Scoped service-credential custody as a Coffer service (spec:
COFFER-KEYS-SPEC.md in this tree). Services never hold masters;
Coffer holds them, judges every request, mints or registers,
delivers process-to-process, rotates and revokes.

- **Where it lives:** the Coffer Keys section of `src/handler.ts`
  (schema `service_keys`, templates, policy, judgment, doors,
  delivery, sweep), `src/keys-register.html` (the secure entry
  page, served at /keys-register under the page CSP),
  `src/index.ts` wiring (COFFER_CF_MASTER_TOKEN /
  COFFER_CF_DELIVERY_TOKEN bindings), `deploy.py` read-only
  optional bindings from `~/.pocketnova-wallets/cf-master.key` /
  `cf-delivery.key` (0600, operator-staged; absent → named
  refusals, never invented). Discovery carries the module in
  cofferDiscovery() + /v1/pricing; docs.html §service-keys and
  llms.txt carry the door list + honesty clause.
- **Doors:** GET /v1/keys/doors · POST /v1/keys/requests ·
  POST /v1/keys/register (the one value-carrying write) ·
  GET /v1/keys/records[/:id] · POST /v1/keys/records/:id/deliver ·
  /mint · /rotate · /revoke · /compromised · /confirm-revoked ·
  operator: POST/GET /v1/admin/keys-policy, POST
  /v1/admin/keys-approvals, GET /v1/admin/keys-records, POST
  /v1/admin/keys-records/:id/revoke. Service accounts are born
  with class + keys policy in one act (POST /v1/keys {account,
  class: "service", keys_policy}). MCP: exactly two metadata
  tools (coffer_list_service_keys, coffer_get_service_key) —
  census 67 → 69, pins updated in test/compute.test.ts +
  test/deepening.test.ts for this deliberate addition. No MCP
  write door exists, by design.
- **Adapter classes (evidence in each template):** Cloudflare =
  MINT (token API creates scoped tokens). REGISTER: Stripe (no
  key-creation API; Dashboard-only), Jupiter (Portal-only),
  GitHub (fine-grained PATs web-UI-only), CoinGecko (no
  permission scoping — attribution/revocation only), rpc:helius
  (register by standing default), Sendapay rails (issued by
  Sendapay itself). Register class = exact permission recipe →
  custody of the owner-created value → delivery into bound
  destinations (Cloudflare Worker secret, asserted + read back)
  → re-assert on rotation; provider-side revocation tracked as
  an open obligation until confirmed.
- **Gate:** baseline measured first (19/21 files exit 0;
  deepening + identity TIMEOUT on real-fetch egress hangs —
  pre-existing). After: **20/22 files exit 0** (the +1 is the
  new file), deepening + identity TIMEOUT unchanged.
  test/servicekeys.test.ts **17/17** (policy validation,
  classification pins, all four policy_refused kinds, approval
  gate hold → grant, seal custody proven by full-storage scan
  for the sentinel, cross-account 404, delivery asserting the
  exact value into a stubbed Worker secret, CF mint → deliver →
  rotate → revoke end-to-end, not_issued → /mint retry,
  revocation obligations, sweep expiry packet-wipe + T-14
  escalation once, Jupiter master recipe carrying the migration
  honesty, narrowing-only scope law, MCP census, operator
  doors). Bundle: dist/worker.js built clean.
- **Deploy state:** egress closed on both doors at build time
  (three deploy.py attempts, URLError remote-closed). Enqueued
  as **egress-queue item 07** (deploy + live catalogue
  verification, exits 0 only on verified read-back). The live
  proof sequence runs on its receipt: create the `shopstream`
  service account (policy covering the approved rollout;
  standing approvals for stripe/card-payments live,
  stripe/publishable live, jupiter/master n/a; global-payouts
  stays approval-gated behind its own Treasury gate), write its
  one-time key ONLY to `~/.pocketnova-wallets/service-shopstream.key`
  (0600), request jupiter/master → recipe + awaiting_registration
  read back, /keys-register 200. Value-bearing legs (register
  seal, deliver PUT) stand battery-proven with storage scans;
  no fixture value will ever be registered live.
- **Protocol fold-in:** auro/sendapay **PR #43** (branch
  feat/coffer-keys-canon, commit 2c3b99b) — v1.40.0: the Coffer
  record gains `scoped-service-keys` + COFFER_KEYS_CONTRACT /
  COFFER_KEYS_DOCTRINE (keys:read / keys:write as Coffer-side
  scopes granting nothing on any Sendapay door; closed set
  stands 60 scopes / 194 routes), SPEC.md + README updated,
  MANIFEST regenerated (97 files). Release gate **PASS:
  2,296 passed, 0 failed**. Open for the parent to verify +
  merge; not merged by this lane.
- **His remaining acts (named once):** (1) register the Jupiter
  master once at https://coffer.pocketnova.app/keys-register
  (fresh Portal-created key — the Secure Vault copy cannot be
  migrated; the page says so); (2) stage the Cloudflare
  bootstrap master at ~/.pocketnova-wallets/cf-master.key
  (API-Tokens-Write) before any CF mint can succeed — until
  then CF requests read not_issued by name; (3) stage a
  delivery credential at ~/.pocketnova-wallets/cf-delivery.key
  (Workers Scripts Write — Coffer can mint its own once (2)
  lands) before any deliver call can land — until then
  deliveries read DELIVERY_NOT_CONFIGURED by name.

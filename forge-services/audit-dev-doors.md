# Audit — Developer-Mode Doors & the Services Themselves
Date: 2026-11-19 ~18:50–19:00 CST (live pages crawled 2026-11-20 00:52 UTC)
Scope: Sendapay /developers, Sendapay's own services (incl. "Circle USDC rails"),
Senda's door, sends engine + Coffer registry facts. KILN forge is out of scope.
Read-only audit; nothing was changed except this file.
No secret values are printed anywhere below — existence/permissions only.

## Method / evidence note
- Localhost probes used `curl` directly and succeeded (sends engine, §4).
- `curl` from this shell to public `*.pocketnova.app` hosts repeatedly hung at the
  egress-proxy CONNECT tunnel (empty bodies, timeouts — the known host proxy fault,
  not a service outage). Public doors were therefore verified by a live page fetch
  (crawled 2026-11-20 00:52 UTC, quoted below) plus firsthand source reads.
  Status codes I could not obtain by curl are labelled as such; do not treat the
  curl timeouts as evidence about the services.

---

## 1. SENDAPAY /developers — LIVE

### Live evidence
- URL: `https://sendapay.pocketnova.app/developers`
- Live fetch (2026-11-20 00:52 UTC): title `Sendapay for developers · Beta`,
  H1 "Build on Sendapay." Full body returned — it is **server-rendered HTML,
  not a JS app shell** (the "thin JS app" concern does not apply here).
- `GET https://sendapay.pocketnova.app/health` → body `ok` (live fetch, same crawl).
- `GET https://sendapay.pocketnova.app/v1/storefronts` without a key → **HTTP 401**
  (the API door is live and auth-gated, exactly as documented on the page).

### What developer mode contains today
The page is a "map of its four doors" plus the governing law and the scope table:
1. **The app** (browser merchant suite; API keys are managed inside it).
2. **The REST API** — `curl https://sendapay.pocketnova.app/v1/storefronts -H "Authorization: Bearer spk_…"`,
   error envelope `{ error: { code, message } }`.
3. **The SDK** — `@itsnotailabs/sendapay-sdk`, zero-dependency JS/TS client,
   "published from the Sendapay protocol repository (auro/sendapay, sdk/)",
   with a `SendapayClient` / `createPaymentRequest({ amountCents: 4200, token: 'USDC' })` example.
4. **MCP** — `@itsnotailabs/sendapay-mcp` (`node server.mjs`, env `SENDAPAY_API_KEY` /
   `SENDAPAY_BASE_URL`), tools mirroring the scope model.
- **The scope table — the whole vocabulary**: rendered live from the protocol's
  closed scope list (33 scopes in the live table, incl. v1.14.0 additions
  `entitlements:read/write`, `offerings:read/write`, `identity:read/write`,
  `recurring:read`, and `operator:read` marked "OPERATOR DOOR ONLY — not an
  API-key scope"). Closing line: no money-out scope exists.
- **Docs**: this page *is* the developer docs door. There is no separate
  `/docs` route on the beta (unmatched GETs fall through to the landing page
  with 404 — see worker routing below).
- **API keys**: NOT issued on /developers itself. Keys are issued/managed in the
  signed-in app at `/app` — `appPage()` in `pages.mjs` has an `#apikeys` section
  ("API keys", ~line 1466; create form ~1475; scope checkboxes rendered from
  `API_SCOPES`; key shown exactly once, fingerprint only thereafter, ~2654–2667)
  and a `#webhooks` section (~1268: register HTTPS endpoint, HMAC-SHA256
  `sendapay-signature`, retries 1m/5m/30m/2h, dead-letter log + resend).
  /developers explains the key model (`spk_…`, scoped at creation) and links
  "Create a free account" → `/signup`.
- **Webhooks on /developers**: covered only as the `webhooks:manage` scope row;
  the working webhook UI is in `/app` (above). Webhook event vocabulary in the
  app code: 13 base event words in `pages.mjs` (~line 2011), protocol total
  19 after v1.14.0 (recurring.* + entitlement.granted/revoked — CHECKPOINT.md).

### Stack / repo that deploys it
- Beta app tree: `~/workspace/pay-beta/app/` — plain `.mjs`, no framework.
  - `src/worker.mjs` (658 lines) — Cloudflare Worker `sendapay-beta`, one
    Durable Object store; routing at the bottom: `POST /api`, `/v1/*` →
    `handleV1`, `GET /health` → `ok`, `GET /developers` → `developersPage()`
    (line 617), `/app` session-gated, public pay/link/checkout/offer/receipt/
    tag/counter/item/store routes, else landing with 404.
  - `src/pages.mjs` (3,031 lines) — all server-rendered pages.
  - Build: `app/build.mjs` (esbuild → `app/dist/worker.js`).
  - Deploy: `app/deploy.py` (Worker + DO + cron + custom domain
    sendapay.pocketnova.app) and version drivers, latest
    `~/workspace/pay-beta/deploy-v114-curl.py` (curl upload because the host
    proxy cuts large urllib bodies).
- Protocol is vendored into the beta: `app/vendor/sendapay/` (from
  `auro/sendapay`; pin record `app/vendor/VENDOR.md`: "v1.11.0 → v1.14.0 in
  one step"). Working protocol copy: `~/workspace/pay-beta/sendapay-repo/`.

### Where a "Services" listing plugs in — exactly
- **Page is mixed static/data-driven**: `developersPage()` in
  `~/workspace/pay-beta/app/src/pages.mjs` (lines 212–263) is a hand-written
  HTML template literal, EXCEPT the scope table, which is data-driven:
  `API_SCOPES.map(...)` imported from `../vendor/sendapay/api/index.mjs`
  (pages.mjs line 27; scopeRows built line 214).
- **Plug-in point (smallest, in-pattern)**: add a fifth card/section inside
  `developersPage()` after the four-door grid and before the scope-table card —
  e.g. "5 · House services — for builders" — rendered from a new static
  `SERVICES` array constant placed beside `developersPage()` in the same file,
  each entry `{ name, door, docs, capabilities[] }`, mapped to cards exactly
  the way `scopeRows` is mapped. No routing change (route already exists in
  `worker.mjs:617`), no store/DO change, no new dependency.
- Alternative (heavier, not needed for a listing): serve it from the protocol
  vendor tree so DFW/Minutely re-pins inherit it — that is a protocol pass in
  `auro/sendapay`, not a beta-only edit. For a truthful listing page, the
  beta-only edit above is sufficient and deploys with the normal
  build.mjs + deploy driver.
- Rebuild/redeploy gate: none known beyond the standing beta deploy pattern.

---

## 2. THE SENDAPAY SERVICES THEMSELVES — and the "Circle USDC rails" truth

### What "Circle USDC rails" concretely is in Sendapay — VERIFIED FROM SOURCE
**There is no Circle API integration in Sendapay.** A grep for `circle|cctp`
(case-insensitive) across `~/workspace/pay-beta/sendapay-repo` and the beta app
source finds Circle ONLY as an **issuer attribution**:
- `sendapay-repo/money-core/tokens.mjs`: USDC issuer "Circle", source "the
  issuer's published Solana mint"; EURC issuer "Circle", source "Circle's
  developer documentation (developers.circle.com), verified 2026-11-14".
- `sendapay-repo/SPEC.md` token table (~line 1620): USDC / EURC rows, issuer
  Circle, SPL Token, 6 decimals, USD/EUR 1:1; devnet section (~1691): devnet
  USDC is Circle's published Solana devnet mint.
- Tests assert the mainnet/devnet mints equal Circle's published mints
  (`sendapay-repo/tests/run.mjs` ~90–111, ~1066).

So the truthful meaning: **Sendapay's payment rails settle in Circle-issued
USDC (and EURC) on Solana, using Circle's canonical mints** — payment
requests, pay links, hosted checkout, counters, storefronts, batches, P2P
asks all denominated/settled in USDC et al., wallet→wallet, chain-proven.
Conversions between assets are **not** Circle either: `convert/` +
`convert/venue.mjs` run over **Jupiter** on "Senda's own pattern" (SPEC.md
~80, ~1058; landing: "Convert, on Senda's rails — live in this beta
(v1.10.0)"). Anyone writing "Circle CCTP / Circle API" into a registry entry
would be inventing it — **unverified / does not exist in the tree**.

### Concrete exposed surface (beta, live)
- Endpoints: `/v1/*` JSON API in `app/src/worker.mjs` `handleV1` — payment
  requests, pay-links, payouts (read), books statement/aging, webhook
  endpoints, batches, offers, p2p-requests, counters, digital-items,
  storefronts, orders, conversions (read), analytics/sales + /discounts +
  /recurring, customers, discounts, entitlements, entitlement-grants,
  offerings (+/current), customer-aliases, recurring-schedules, and
  `/v1/operator/{analytics,customers,entitlements,offerings,onboarding}`
  (GET-only, env operator token). Protocol totals per CHECKPOINT.md Lane F:
  **33 scopes / 72 routes, SDK 72 methods, MCP 72 tools, MANIFEST 60 files**.
- Docs route: `/developers` (§1). No `/docs`, no public pricing route on the
  beta (no `/pricing` / `/v1/pricing` handler exists in worker.mjs — verified
  by reading the full route table).
- Fees/charging: **no platform fee** — stated on the landing ("No platform
  fee. None is charged and none is hidden") and receipts print
  "Platform fee $0.00"; only the Solana network fee (~5,000 lamports base)
  paid by the payer's wallet.
- Test-mode labels: the product is badged **Beta** everywhere (page titles
  "· Beta"). Test mode is a **separate devnet account**, badged
  "Test money — devnet" on every page/receipt/API answer (landing, pages.mjs
  ~179); on devnet only USDC, EURC and SOL exist. Mainnet accounts in the
  same beta move real money — so the honest label is "Beta product; mainnet
  live + devnet test mode", NOT "test mode only". Cards scope is explicitly
  TEST-mode (`cards:operate`: "Operate the card program in TEST mode").

### Version — v1.14.0
- Source: `~/workspace/pay-beta/sendapay-repo/VERSION` = `1.14.0`;
  `package.json` version `1.14.0`, name `@itsnotailabs/sendapay`.
- Beta pin: `app/vendor/VENDOR.md` records the re-pin v1.11.0 → v1.14.0;
  `~/workspace/sendapay-admin-app/CHECKPOINT.md` Lane F records the beta
  redeploy (deployment ed10c9ee…, bundle 676,912 B) and suites 751/751.
- Live corroboration: the live /developers scope table contains the v1.14.0
  scopes (entitlements/offerings/identity/recurring/operator) — consistent
  with v1.14.0 being the deployed protocol.
- Caveat: **the live door exposes no version endpoint/body**, so "v1.14.0
  live" is verified from source + deploy records + live scope table, not
  from a version string served by the door itself.

### Truthful registry entry — "Sendapay (incl. Circle USDC rails)"
- Door: `https://sendapay.pocketnova.app` · Docs/developers:
  `https://sendapay.pocketnova.app/developers` · Health:
  `https://sendapay.pocketnova.app/health` → `ok`
- Capabilities: merchant payment processing in Circle-issued USDC/EURC +
  USDT, PYUSD, USDG, FDUSD, USDP, AUSD, USDe, SOL (9 stables + SOL, mints
  verified vs issuer/Jupiter registry); REST API + JS SDK + MCP, closed
  33-scope model, **no money-out scope, non-custodial, user signs**;
  webhooks (signed, retrying); conversions via Jupiter.
- Labels: `Beta` · `mainnet live (real money)` · `devnet test mode available
  (separate badged account)` · `no platform fee` · `protocol v1.14.0` ·
  `Circle = issuer of USDC/EURC only — no Circle API/CCTP integration`.

---

## 3. SENDA'S DOOR

### Local tree / repo state
- App tree: `~/workspace/repos/Senda` — React 19 + TypeScript + Vite +
  TanStack Start/Router (per its own `AGENTS.md`, read for this audit;
  local git remote is the GitHub repo `ItsNotAILABS/Senda`, HEAD `20d8598`
  "Put the live homepage back…", working tree clean at audit time).
  The forge repo is `auro/senda` (other house records cite it, e.g.
  `~/workspace/senda-sendapay-speed/audit-senda.md`: auro/senda @ 27f8a00 —
  an older commit than this local tree's HEAD; which tree is forge-current
  is **unverified** from here).
- Live door `https://senda.pocketnova.app/` (live fetch 2026-11-20 00:52 UTC)
  serves the earlier desk build: wallet-connect home, positions, pre-launch
  futures / PreStocks book — no developer surface visible on it.

### Does Senda have a developer mode/surface today? NO.
- Routes (`src/routes/`): accounts, agents, api (auth only), books, cage,
  cards, cover, docs, equities, house, index, invest, lab, legal, login,
  make, market, more, payments, pre, social, solana, table, vault, wallet,
  work. **No `developers` / `develop` route exists** (glob verified absent).
- The closest surface is `/docs` → `src/routes/docs.tsx` →
  `src/components/docs-desk.tsx` (`DocsDesk`): end-user product docs
  ("What Senda is", wallets, PreStocks, Pay…), rendered from a **static
  in-file `BOOKS` array** of `{id,label,lede,pages[]}`. It is documentation
  for users of the desk, not a developer mode: no API keys, no SDK, no
  services, no API reference.
- Nav: `src/components/app-shell.tsx` defines the rail (Home, PreStocks,
  Convert, Play, Shop, Make, AI Agent, Send, Portfolio, …, Books, Docs,
  Account) — no developer entry.

### Where a services listing would plug in
Two in-pattern options, both small:
1. **A new "Services" book inside DocsDesk** — add one entry to the `BOOKS`
   const in `src/components/docs-desk.tsx` (data-driven from that array;
   pages are `{h, p[]}` prose blocks, so door/docs/capability labels fit as
   prose, but there is no link/card component in that shape today).
2. **A new file route** `src/routes/developers.tsx` (+ one nav entry in
   `app-shell.tsx`'s rail array and its route-type union ~line 253),
   rendering a services array const — cleaner for real door links, and the
   TanStack file-router picks it up by filename alone.
Either is buildable in the local tree today (typecheck gate: `npm run
typecheck` per the repo's AGENTS.md).

### CRITICAL GATE — hard-coded PREVIEW_CLIENT_SECRET — VERIFIED
- File exists: `~/workspace/repos/Senda/src/lib/auth/preview.ts` (32 lines).
- It contains a **hard-coded literal secret**: `export const
  PREVIEW_CLIENT_SECRET = "<literal value in source>"` (line ~20–21;
  **value deliberately not reproduced here**), alongside
  `PREVIEW_CLIENT_ID = "grok_preview"`. The header comment says these must
  equal the auth broker's `GROK_PREVIEW_CLIENT_SECRET` (broker stores only
  its SHA-256 hash), it is a dedicated low-privilege preview-only client
  (`*.grok-sandbox.com`), and rotation = "regenerating the broker env var
  and this constant together".
- It is consumed server-side: `src/lib/auth/server.ts` imports
  `PREVIEW_CLIENT_SECRET` (line 45) and uses it as the Grok client secret
  (line ~80).
- **Plain verdict on buildability**: a services listing CAN be built in the
  repo now (code above is ordinary UI work, tree is clean). What the gate
  blocks is **pushing/deploying it**: the literal sits in committed source,
  so any push of this tree to GitHub (`ItsNotAILABS/Senda`) or the forge
  publishes a live credential — the push must wait until the architect
  rotates the broker secret AND the constant is replaced (ideally by an
  env-injected value; the file's own comment describes the paired
  rotation). Until that rotation happens, a Senda services listing is
  build-local-only. (Whether forge `auro/senda` carries the same file at
  its HEAD is unverified from this audit — the local GitHub-origin tree
  does, at `20d8598`.)

---

## 4. SENDS ENGINE + COFFER — REGISTRY FACTS

### Sends engine
- Tree: `~/workspace/sends-engine/` (Python stdlib-only; package
  `sends_engine/`; `run.py`; systemd `sends-engine.service`, unit source
  copy in `~/workspace/system/`; forge repo `auro/sends-engine` per its
  PROGRESS.md).
- Door: **local only** — `http://127.0.0.1:8796`. No public hostname was
  found in its README/INTEGRATION/PROGRESS (public door: **unverified /
  none known**).
- Live curl evidence (2026-11-19, this audit):
  - `GET /health` → **200** `{"ok": true, "service": "sends-engine",
    "version": "1.0.0", "uptime_sec": 1226.6, "quotes_stored": 13,
    "gates": {"lifi": "key_required", "api_key": "open_local"},
    "providers": ["solana_native", "relay", "dln", "lifi"]}`
  - `GET /` → 404 `{error:{code:"not_found",…}}`; `GET /docs` → 404;
    `GET /openapi.json` → 404. **There is no HTTP docs/OpenAPI door.**
  - `GET /v1/sends/corridors` → 200, 5 corridors (US-MX first-class,
    US-CO, US-PH, US-IN, US-US) + house reference note.
  - `GET /v1/sends/providers` → 200, provider board + same gates.
  - `GET /v1/sends/quotes` → 200, persisted real quote records (e.g. a
    $107 US→MX→Base quote picking Relay, live FX rate from
    open.er-api.com, LI.FI listed unavailable `key_required`).
- Docs/SDK entry point (real): `~/workspace/sends-engine/README.md` (API
  table + example) and `INTEGRATION.md` (the Sendapay-discipline contract:
  proposed scopes `sends:quote` / `sends:read`, 5 routes). **No SDK and no
  MCP exist** — integration is raw HTTP POST `/v1/sends/quotes`. The sends
  scopes/routes are a *proposed* Sendapay protocol extension, NOT yet in
  Sendapay's live scope table (confirmed: live /developers table in §1 has
  no `sends:*` scope).
- TRUE capability labels: `v1.0.0` · `quote-only — signs nothing, sends
  nothing, custodies nothing` · `mainnet rails quoted live (solana_native,
  Relay keyless, DLN when it answers)` · `LI.FI gated: key_required (needs
  the architect's LI.FI key)` · `door auth open_local (no API key set —
  localhost only)` · `idempotent, rate-limited, persisted quote records`.

### Coffer
- Tree: `~/workspace/pocketnova-wallets/` (`STATUS.md`, `CHECKPOINT.md`);
  Worker script name is still `pocketnova-wallets` (deliberate — renaming
  would orphan its Durable Object state; STATUS.md). npm package `coffer`.
- Door: `https://coffer.pocketnova.app` · Docs:
  `https://coffer.pocketnova.app/docs` · Console:
  `https://coffer.pocketnova.app/app` (every account holder's dashboard).
- Live evidence (live fetch, 2026-11-20 00:52 UTC):
  - `GET /health` → `{"ok":true,"service":"coffer"}`
  - `GET /v1/pricing` → `{"pricing":{"model":"per-1000-requests",
    "currency":"USDC","usdcPer1000Requests":0.25,
    "freeRequestsPerMonth":1000,"liveCharging":false,
    "network":"mainnet-beta"}, "wallet_types":[ …8 types… ],
    "signing_boundary":"v1: the API never signs transactions
    server-side…", "trade":{ swap via keyless Jupiter (Solana) / deBridge
    DLN (EVM), bridge via DLN, 9 chains listed, "platform_fee":"0 — …" }}`
  - `/docs` renders the full API reference (base URL, auth classes, every
    /v1 route, console description, offline audit verifier).
- API surface (STATUS.md + live docs agree): `/v1/pricing` (public),
  `POST /v1/keys` (operator-only mint), `/v1/usage`, wallets CRUD +
  `/balance` + `/export` (confirm-gated) + `/audit` (+export), HD families,
  vaults + items, `/v1/admin/overview` (operator). Keys are `sk_wal_…`,
  operator-issued only — **no public sign-up / no public key mint**.
- TRUE capability labels: `LIVE, pre-launch (no customers yet — STATUS.md)`
  · `network: mainnet-beta` (balances are live mainnet reads) ·
  **`liveCharging: false` — VERIFIED LIVE in /v1/pricing above** (metering
  counts/reports, nothing billed or blocked; $0.25/1,000 req after 1,000
  free/mo is the configured, not-yet-charging price) · `never signs
  server-side (v1); owner exports key and signs with own tools` ·
  `8 wallet types: operational, token, agent, watch (no secret), hd,
  evm, multisig (record only), burner (TTL)`.

---

## 5. VERDICT — per surface

| Surface | Registry can be surfaced NOW? | Mechanism | Single blocking gate |
|---|---|---|---|
| **Sendapay /developers** | **YES** | Add a `SERVICES` array + one mapped section inside `developersPage()` in `~/workspace/pay-beta/app/src/pages.mjs` (~lines 212–263, beside the data-driven scope table); rebuild via `app/build.mjs`, deploy via the standing curl deploy driver. No route, store, or scope change needed. | **None.** (Optional design choice only: beta-only listing vs. protocol-level listing in auro/sendapay for re-pin inheritance.) |
| **Senda developer mode** | **NO — not deployable; buildable locally only** | New `src/routes/developers.tsx` + nav entry in `src/components/app-shell.tsx` (or a "Services" book in `docs-desk.tsx`'s `BOOKS` array) in `~/workspace/repos/Senda`. | **The architect's secret rotation**: `src/lib/auth/preview.ts` holds a hard-coded live `PREVIEW_CLIENT_SECRET` literal (existence verified; value not printed). Pushing/deploying the tree publishes that credential, so the Senda door waits on rotating the broker secret + replacing the constant. |
| **The services themselves (as registry entries)** | **YES, with honest labels** | Registry entries can truthfully be written today from §2/§4 facts: Coffer (public door + docs + console, liveCharging:false, mainnet), Sendapay (public door + /developers, v1.14.0, Beta, no platform fee, Circle = USDC/EURC issuer only), sends engine (**localhost-only door, no public URL, no SDK/docs route** — a registry must say "house-internal door http://127.0.0.1:8796, docs = repo README/INTEGRATION.md" or omit a public door, never invent one). | For the sends engine only: **no public door exists** — surfacing it to outside builders needs a public hostname/door decision (and its door auth is currently `open_local`). LI.FI quoting inside it additionally waits on the architect's LI.FI key (`key_required`). |

### Corrections this audit makes to the brief's framing
1. "Circle USDC rails" is **not** a Circle integration: it is Circle-issued
   USDC/EURC settlement on Solana with Circle-published mints. Registry copy
   must not claim Circle API, CCTP, or Circle-operated rails.
2. Sendapay /developers is **not** a thin JS app — it is server-rendered
   from the beta Worker, and its scope table is already data-driven, which
   is exactly the pattern a services listing should follow.
3. Senda has **no** developer mode to "plug into" — the surface must be
   created, and its deploy is the one hard-gated item in this audit.

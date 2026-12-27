# Coffer Keys — Scoped Service Credentials as a Coffer Service

**Status:** SLICE 1 BUILT (2026-12-04, the architect's 14:51 CST build order). The module is built and gated in this tree: custody records, judgment, mint (Cloudflare) + register adapters, delivery to Cloudflare Worker secrets with read-back, rotate/revoke with obligations, the sweep, operator doors, the /keys-register secure entry, MCP metadata-only (2 tools, census 67 to 69). Battery: new test/servicekeys.test.ts 17/17; full suite 20/22 files exit 0, deepening + identity TIMEOUT unchanged from the pre-change baseline (environmental egress hangs). Deploy: bundle built; egress closed on both doors at build time — enqueued as egress-queue item 07 (deploy + live catalogue verification); the live proof sequence runs on its receipt. Protocol fold-in: auro/sendapay PR #43 (v1.40.0, release gate PASS 2,296/0). Remaining named gates: his Jupiter master registration (the secure entry's first use), the Cloudflare bootstrap master (~/.pocketnova-wallets/cf-master.key) before any CF mint can succeed, and a delivery credential (cf-delivery.key) before any deliver call can land.
**Home:** this file lives in the Payments Rail program records because the
first consumer (ShopStream's Stripe restricted key) and the Stripe audit
(L7) live here. When slice 1 build starts, the spec is copied into Coffer's
own records home (`~/workspace/pocketnova-wallets/`) and that copy becomes
the build's working document; this copy stays as the program record.
**Direction:** the architect, 2026-12-04 14:37 CST (relayed from the
ShopStream chat): scoped restricted keys become a service in Coffer, not a
per-app habit. Coffer holds masters; services request scoped keys for one
door; Coffer mints least-privilege, records scope + owner + expiry, rotates
and revokes. Services never hold masters.

---

## 0. The hard distinction (read first)

This is **internal service-credential infrastructure**: house services
(ShopStream, Sendapay, Minutely, Tec builds) obtaining least-privilege
credentials for third-party provider APIs, issued and lifecycle-managed by
Coffer.

It is **not** a product. The **personal keys vault product cancelled by the
architect on 2026-11-30 stays cancelled.** That was a user-facing product
(a person's own keys vault); the work was saved at `~/workspace/keys-vault/`,
never deployed, and nothing in this spec revives it, reuses its surface, or
reopens it. Coffer Keys has no customer surface, no signup, no pricing, and
no door a person outside the house's own services can call. If a future
order ever proposes exposing any part of this to customers, that is a new
decision for the architect, not an implication of this spec.

---

## 1. Audit: what already exists vs what is genuinely new

Audited firsthand 2026-12-04: the Coffer Worker source
(`~/workspace/pocketnova-wallets/src/`, principally `handler.ts` and
`crypto.ts`), Coffer's STATUS.md, the protocol's coffer-facing records in
auro/sendapay main (`coffer/index.mjs`, `wallet/index.mjs`,
`agentpay/policy.mjs`), the ShopStream Stripe records
(`shopstream-api-cf/deploy2.py`, the Stripe connector helpers, L7-STRIPE-
CHECKPOINT.md).

### 1.1 Already exists in embryo (reuse, never rebuild)

- **Custody envelope.** The house vault envelope (`itsnotai-vault/1`):
  service master secret, scrypt-derived KEK (per-account salt, params
  recorded per envelope), wrapped random per-account data key, AES-256-GCM
  packets per secret. Vault items already exist as a door
  (`PUT/GET /v1/vaults/:id/items/:name`, names-only listing, values never
  read over MCP). A minted or registered provider key is, at rest, a vault
  item under a service account. No new cryptography.
- **Accounts and keys of Coffer's own.** Accounts with SHA-256-hashed API
  keys, an `api_keys` table with `revokedAt` (secondary keys per account),
  operator-only account minting (`POST /v1/keys`), and usage metering at the
  locked pricing card. The Keys service's requesting principals are Coffer
  accounts; the service identity model already exists.
- **Policy judgment.** Two precedents, both reused:
  - Coffer's nested-wallet policy judge: a stored policy object
    (`allowed_types`, `spend_cap_raw`, `max_depth`) validated at parse time
    with guided refusals, judging build requests from descendants.
  - Sendapay agentpay's policy module (`agentpay/policy.mjs`): a
    normalized policy, an approval gate that runs before the policy, and a
    closed refusal vocabulary (`policy_refused` with a named kind).
  Keys requests are judged by a policy of exactly this shape (section 2.2).
- **Hash-chained audit.** `appendAudit` chains every account event
  (sha256 over prevHash | ts | account | wallet | event | detail), with an
  offline verifier shape published in the docs surface. Every Keys event
  (request, judgment, mint, delivery, rotation, revocation, compromise) is
  an audit event on the requesting service's account chain.
- **Signed-challenge recovery.** Accounts can bind a recovery wallet
  (address only, never key material); single-use challenges prove it, and
  master-key rotation runs either authenticated or via wallet recovery.
  This is the compromise-response spine for Coffer's own keys (section 5)
  and the identity proof when a service's Coffer key itself is lost.
- **Expiry precedent.** The burner wallet type already implements TTL with
  secret destruction and tombstoning at expiry, audit trail kept. The Keys
  expiry machinery generalizes this pattern; it does not invent a new one.
- **The capture/re-assertion contract (the ShopStream reference flow).**
  Proven live in November and generalized in section 2.4:
  - a one-time secret is captured to a 0600 capture file, never printed
    (the Stripe webhook-secret pipeline, `stripe_pipeline.py`);
  - a setter script asserts it onto the target Worker and the capture is
    shredded;
  - `deploy2.py`'s guard refuses any deploy that would silently delete a
    Worker secret it cannot re-assert: every existing secret must be
    either the deploy's own or named in `SS_SECRET_CAPTURES` with a
    non-empty capture file, else the deploy refuses by name.
- **Protocol registration home.** auro/sendapay `coffer/index.mjs` is the
  registered-module registry for the vault layer (the Coffer record and
  the Senda Wallet record both live there, with doctrine strings). The
  Keys capability registers there (section 7).

### 1.2 Genuinely new (the build)

1. **The key record + registry**: a first-class record per issued key
   (section 3). Today provider keys exist only as scattered Worker secrets
   and capture files; nothing records scope, owner, or expiry anywhere.
2. **The service-request door**: `keys` doors on Coffer's API (section 2)
   where a service account requests, receives (once), rotates, and revokes
   scoped provider keys under policy judgment.
3. **Per-provider adapters** in two honest classes (section 4):
   *mint adapters* where the provider offers a real key-management API
   (Cloudflare; Helius-class RPC), and *register adapters* where it does
   not (Stripe, GitHub PATs, Jupiter, CoinGecko): Coffer issues the exact
   permission recipe, receives the owner-minted value through the capture
   contract, custodies it, and runs delivery, rotation reminders, and
   revocation bookkeeping.
4. **Expiry/rotation machinery**: expiry on every record, a rotation
   scheduler (Durable Object alarm, the house pattern), rotation as
   mint-new / deliver / re-assert / revoke-old, and expiry tombstoning
   generalized from the burner pattern.
5. **Provider-scope policy templates**: per-provider, per-door least-
   privilege permission sets (section 4), judged against at request time.
   A request broader than its door's template is refused or cut down to
   the template, never silently granted.

---

## 2. Service model

### 2.1 Who may request

- A **principal** is a Coffer account of a new account class, `service`,
  one per consuming service: `shopstream`, `sendapay`, `minutely`,
  `tec-builds`, and later house services by operator creation only
  (`POST /v1/keys` stays operator-only; there is no public signup for
  service accounts, ever).
- A service authenticates with its own Coffer account key, exactly as
  Coffer accounts do today. It can only ever see and act on its own key
  records. There is no cross-service read.
- The **operator** (the architect's operator key) can read every record's
  metadata (never values), force-revoke, and override a policy refusal in
  writing on the audit chain. Overrides are audit events, not silent flags.

### 2.2 How a request is judged

A request names: provider, door (the one capability the key is for, from
the provider's template list, section 4), environment (test/live where the
provider has both), and requested lifetime. Judgment, in order, reusing
the agentpay shape:

1. **Approval gate first** (agentpay precedent): live-mode keys for
   money-adjacent providers (Stripe live, any provider whose scope can
   move money or mint further credentials) require a standing operator
   approval recorded on the service account for that provider + door.
   Absent the approval, the request is held as `approval_required`, not
   refused and not granted.
2. **Policy judgment** (nested-policy precedent): the service account
   carries a keys policy, validated at write time:
   - `allowed_providers`: provider names the service may hold keys for;
   - `allowed_doors`: per provider, the door templates it may request;
   - `max_lifetime_days`: per provider cap on key lifetime;
   - `live_mode`: whether live-environment keys are permitted at all.
   A request outside policy is `policy_refused` with the named kind
   (`provider_not_allowed`, `door_not_allowed`, `lifetime_over_cap`,
   `live_mode_not_allowed`), the closed-vocabulary pattern.
3. **Template clamp**: the granted scope is the door template's permission
   set, intersected with anything narrower the request asked for. A
   request cannot widen a template. Widening a template is an operator
   act on the template itself, audit-chained.

### 2.3 Delivery: the value moves exactly once

- On mint or registration, the key value is delivered **once**, through
  the capture contract (section 2.4), directly into the consuming
  service's deploy slot (a Worker secret, a service env slot). It is never
  returned by any read door afterward: records expose metadata and a
  fingerprint (a truncated hash, for matching a deployed value against
  the record without revealing it), never the value.
- Coffer retains the sealed value in the vault envelope for exactly two
  purposes: rotation comparison and deploy-time re-assertion. Any other
  unsealing is an audit event naming the reason.
- MCP: following Coffer's standing rule, key **values are never read over
  MCP**. MCP tools, if added, are metadata-only (list records, read
  status), mirroring the vault rule.

### 2.4 The generalized capture / re-assertion contract

The ShopStream flow, promoted to the service's delivery law:

1. **Capture**: any secret born outside Coffer (dashboard-minted keys,
   webhook signing secrets) enters through a capture: written to a 0600
   capture file by the creating flow, read once into Coffer's envelope
   over the service door, capture file shredded. Values are never printed,
   logged, or placed in a URL or command argument (the house connector
   rule, already standing).
2. **Assert**: Coffer delivers the value to the target deploy slot (the
   per-target setter pattern: Cloudflare Worker secret PUT, service env
   file, KILN compute env).
3. **Re-assert**: any deploy of a consuming service must satisfy the
   deploy2.py guard, generalized: the deploy refuses if it would drop a
   Coffer-managed secret it cannot re-assert from Coffer. Coffer is the
   capture of record, so the guard's question "can this be re-asserted?"
   becomes a Coffer read (metadata + fingerprint), and the re-assertion
   itself is a Coffer delivery. The per-file `SS_SECRET_CAPTURES` stopgap
   retires as each service's secrets move under Coffer records.

### 2.5 What Coffer never does here

- Coffer **never signs money out**. Keys custody is not money custody; no
  key Coffer holds under this service is a wallet key, and wallet keys
  never enter Keys records (they stay in Coffer's wallet machinery, a
  separate surface with its own doors).
- **Masters never leave the vault envelope.** A provider master (section
  4) is a Worker secret binding sourced from a 0600 file, the existing
  Coffer pattern; it exists in no table and no response.
- No key value appears in the spec, in logs, in audit details, or in any
  report. Audit details carry ids, scopes, and fingerprints only.

---

## 3. The key record

One record per issued key, stored on the owning service account, chained
into its audit history. Field shape (names are the contract):

```
key_id            cky_ prefixed id (kind prefix, house style)
service           owning Coffer service account id
provider          stripe | cloudflare | github | jupiter | coingecko | rpc:<name>
door              the one capability template the key was minted under
environment       test | live | n/a (provider dependent)
scope             the granted permission set, in the provider's own terms
                  (Stripe resource/level pairs, CF policy JSON, Jupiter
                  product allow-list, GitHub repo + permission pairs)
scope_fingerprint sha256 over the canonical scope description
value_fingerprint truncated sha256 of the value, for deploy matching
provider_key_id   the provider's own id for the key, where one exists
                  (CF token id, Stripe key id); null where the provider
                  offers none
adapter_class     mint | register (section 4)
status            active | rotating | revoked | expired | compromised
issued_at         timestamp
expires_at        timestamp, always set (no perpetual keys; a provider
                  that cannot enforce expiry gets a Coffer-side expiry
                  and a rotation obligation instead)
rotation          { interval_days, last_rotated_at, next_due_at,
                    predecessor_key_id }
delivery          { target (worker/env slot name), asserted_at,
                    last_reasserted_at }
provenance        { minted_by: coffer-adapter | owner-dashboard,
                    recipe_id (for register class), request_id }
```

Derived, never stored: whether a key is *effectively* live at a target
(read back from the target's secret list + fingerprint match at re-assert
time, the deploy2.py pattern), and days-to-expiry aggregates on the
operator overview (Coffer's `/v1/account/overview` pattern: counts and
posture only, no secrets).

---

## 4. Provider adapters (real mechanics, from each provider's own docs)

Two classes, named on every record and every surface:

- **mint**: Coffer calls the provider's key-management API with the
  master and creates the scoped key itself. Rotation and revocation are
  API calls Coffer makes.
- **register**: the provider has **no key-creation API**. A human with the
  provider account session mints in the provider's dashboard, following
  the exact permission recipe Coffer issues; Coffer receives the value
  through the capture contract and owns custody, delivery, expiry,
  rotation scheduling, and revocation bookkeeping (the revocation itself
  is a dashboard act Coffer schedules and verifies after the fact where
  the provider allows a read-back). **A register-class adapter is never
  described, anywhere, as Coffer minting the key.** This is the spec's
  central honesty rule and it is why the class is on the record.

### 4.1 Cloudflare — MINT (the clean case)

- Mechanics (Cloudflare API docs): tokens are created via API,
  `POST /accounts/{account_id}/tokens` (account-owned) or
  `POST /user/tokens` (user-owned), authorized by a token holding
  **API Tokens Write**. Body: name, `policies[]` (effect, permission
  group ids, resource map over account/zone/user), optional `condition`
  (request IP allow-list) and `expires_on`. The token value is returned
  once, at creation. Revocation is `DELETE` on the token; rotation is
  create-new + delete-old (no in-place secret change).
- Master: one house token with API Tokens Write and nothing else
  (Cloudflare's own "create additional tokens" guidance: grant it no
  other permission, IP-condition it). Held as a Coffer Worker secret
  binding.
- Per-app shape: one account-owned token per app per door, resources
  pinned to that app's zone/account resources, permission groups limited
  to the door's template (a Pages deploy token never carries DNS write;
  a Workers deploy token never carries account member permissions).
  `expires_on` always set from the record's lifetime; the CF-side expiry
  and the Coffer record expiry are the same instant.
- This is the only provider on the rollout list where the full
  mint/rotate/revoke loop is API-complete today.

### 4.2 Stripe — REGISTER (the reference flow; no key-creation API)

- Mechanics (Stripe docs + the house's own L7 audit, firsthand):
  **Stripe has no key-creation API.** Secret and restricted keys are
  created, revealed, expired, and rolled only in the Dashboard (API keys
  page). A restricted key (`rk_live_` / `rk_test_`) carries a permission
  per resource group: **None / Read / Write** (Write includes Read),
  everything defaulting to None, set at creation. Stripe offers **no API
  read that lists a key's restricted scopes**; a key's scope is proven by
  its behavior (a permitted call answers, a non-permitted call is
  refused), never by introspection. Full-access live secret keys do not
  work with the Global Payouts APIs in live mode; a restricted key is
  required there (L7 checkpoint section 4 names the five Money
  Management permissions for that door).
- Adapter: Coffer issues the recipe (exact resource/level pairs per
  door template; the ShopStream card door and the Sendapay Global
  Payouts door are the first two templates, both already written down in
  house records). The account owner mints in the Dashboard; the value
  enters via capture; Coffer custodies, delivers to the target Worker
  secret, and re-asserts at deploy (section 2.4 — this adapter *is* the
  reference flow, generalized).
- Rotation: scheduled by Coffer; executed as owner mints replacement in
  Dashboard → capture → Coffer delivers + re-asserts → owner rolls or
  deletes the old key in Dashboard → Coffer verifies by behavior (old
  fingerprint no longer matches any live target; a probe with the old
  value is not possible, Coffer never uses a consumer's key to call the
  provider on its own behalf — verification is the deploy read-back plus
  the owner's dashboard confirmation recorded on the chain).
- Expiry: Stripe keys do not expire natively; the record's `expires_at`
  is a Coffer-side rotation deadline, enforced by the scheduler's
  escalation, and named as such (never described as a Stripe expiry).

### 4.3 GitHub — REGISTER for PATs; MINT only via GitHub Apps

- Mechanics (GitHub docs): fine-grained personal access tokens are
  scoped to a single resource owner, selected repositories, and per-
  resource permissions, with a required expiry (max one year). **GitHub
  exposes no API to create a fine-grained PAT; creation is web-UI only**,
  and revocation is likewise a settings-page act. Classic PATs are
  broader and are not used by this service.
- The automatable GitHub door is a different instrument: **GitHub App
  installation access tokens** are minted via API (App JWT → installation
  token, one-hour life, optionally narrowed by permissions and repository
  ids at mint time). Where a service can ride an installation token, that
  is the preferred door: Coffer mints per-use, nothing long-lived exists
  to custody, and the record is the App's registration, not a key.
- Adapter: register class for per-repo fine-grained PATs (recipe =
  owner + repository list + permission pairs; owner mints in the UI;
  capture; custody; Coffer-side expiry set to the PAT's real expiry,
  which GitHub does enforce). Mint class only for installation tokens,
  and only once a house GitHub App exists per org; until then this half
  is named as designed-not-built, not implied live.
- Known limit, named: fine-grained PATs cannot reach every surface
  (Packages, Checks API, multi-org, and some endpoints remain classic-
  only per GitHub's own limitation list). A door template that needs one
  of those is refused at template authoring, not discovered in service.

### 4.4 Jupiter — REGISTER (portal-minted, product-scoped)

- Mechanics (Jupiter Developer Portal docs): keys belong to an
  organisation/team (the house org is medinalabs, project senda, per the
  2026-11-30 record). Keys are created and managed **in the Portal only**;
  Jupiter documents no key-management API. A key's permissions are an
  allow-list of products (Swap, Tokens, Price, Trigger, Recurring, Lend,
  Send, Studio, Prediction); unset means all products. The full key is
  shown once at creation; changes propagate in about 15 seconds and are
  recorded in Jupiter's own audit log. Rate limits are per organisation,
  not per key (a per-app key separates attribution and blast radius, not
  quota — named so no one designs on a per-key quota that does not
  exist).
- Adapter: register class. Recipe = team + product allow-list per door
  (a pricing reader gets Price + Tokens, never Swap). Owner mints in the
  Portal; capture; custody; delivery to the app's env slot. Rotation and
  deletion are Portal acts Coffer schedules. The existing house Jupiter
  key (vault-held, connector-placed via `x-api-key`) becomes the first
  registered record, with its current all-products scope recorded as-is
  and a narrowing rotation scheduled — the record tells the truth about
  the key that exists, then the rotation fixes it.

### 4.5 CoinGecko — REGISTER (unscoped keys; separation only)

- Mechanics (CoinGecko's own guides): keys are created in the Developer
  Dashboard ("Add New Key"), deleted and relabeled there; **no key-
  management API, and no permission scoping at all**: a key reaches the
  account plan's full API surface (Demo keys on the demo host/header,
  Pro keys on the pro host/header). Multiple keys per account are
  allowed (plan-dependent caps), and per-key usage is visible in the
  dashboard.
- Adapter: register class, and the weakest fit on the list, named
  plainly: per-app keys give **attribution and revocation granularity
  only, not least-privilege scope**, because CoinGecko offers no scope
  to grant. Door templates for CoinGecko therefore express the door as a
  usage contract (which app, which plan) rather than a permission set,
  and the record's `scope` reads `plan-surface (unscoped by provider)`.
  Any surface that needs a stronger claim than that must not make it.

### 4.6 RPC providers — MINT where a key API exists (Helius is the shape)

- Mechanics (Helius's own CLI/SDK docs): Helius supports programmatic
  account and key management: a wallet signs an auth message, the
  resulting JWT lists/creates projects and creates API keys per project
  (`createApiKey`), and the official CLI wraps the same flow. Keys are
  **project-scoped, not permission-scoped**: a key reaches its project's
  full RPC/API surface, so least-privilege separation is achieved by
  one project per app, not by a permission mask. Rate limits and credits
  are per project/account.
- Adapter: mint class, with one named decision for the architect (not
  assumed): the Helius auth flow requires **signing an auth message**
  with an account wallet key. That is not signing money out, and this
  spec's invariant is about money; but it is a server-side signature
  with a custodied key, which Coffer v1 has never performed. Default
  until he rules: **register class for RPC too** (owner creates the
  per-app project + key in the dashboard; Coffer custodies and
  delivers). The mint adapter is designed (JWT flow above) and builds
  only on his explicit word.
- Other RPC providers differ (some gate key APIs behind partner
  programs). The rule: an RPC provider joins as mint class only when
  its key-management API is verified from its own docs at adapter
  authoring time; otherwise it joins as register. No adapter claims a
  class it has not proven.

### 4.7 Rollout order against his approved list

His list (2026-12-04): Cloudflare per-app tokens, Stripe rk per app,
Jupiter per-project keys, GitHub fine-grained PATs per repo, RPC/
CoinGecko keys per app. Build order is by proof value, not list order:
Stripe first (the consumer is waiting and the flow is half-proven),
Cloudflare second (first true mint), GitHub third, Jupiter + CoinGecko
fourth (register adapters are mostly shared machinery by then), RPC
last (carries the open signing decision).

---

## 5. Rotation, revocation, and compromise response

- **Rotation** is a first-class flow, not an edit: mint-or-register the
  successor under the same record lineage (`predecessor_key_id`), deliver
  and re-assert it at every target, verify (CF: token read-back; Stripe:
  deploy read-back + behavior at the consumer's next real call, recorded;
  register class generally: target fingerprint match), then revoke the
  predecessor. Both halves are audit events; a rotation that cannot
  complete the revocation half escalates to the operator instead of
  reporting done.
- **Scheduled rotation**: the Durable Object alarm walks records by
  `next_due_at`. At T-14 days it notifies; at T-0 for mint-class keys it
  rotates automatically under the standing policy; for register-class
  keys it escalates to the owner with the recipe pre-issued (Coffer
  cannot perform the dashboard half, and the escalation says so).
- **Revocation**: operator or owning service, any time, effective
  immediately for mint class (API delete). For register class, Coffer
  marks the record `revoked` at once (which blocks re-assertion and
  flags every target carrying the fingerprint) and the provider-side
  deletion is the owner's dashboard act, tracked as an open obligation
  on the record until confirmed. A record is never shown as clean while
  a revocation obligation is open.
- **Compromise response** (a key is believed exposed):
  1. Record marked `compromised`; the event is audit-chained with the
     reporter and the evidence pointer.
  2. Mint class: Coffer revokes at the provider in the same operation.
     Register class: owner paged with the exact provider page and key
     fingerprint to delete; the obligation clock starts.
  3. Every target carrying the fingerprint is listed from the records;
     a successor key is issued and re-asserted to each.
  4. If the exposed item is a **master**: CF master compromise is the
     worst case on this board (it can mint): rotate the master itself
     first (dashboard act for the bootstrap token), then re-issue every
     key it minted. Coffer's own account keys follow the existing path:
     master-key rotation, authenticated or via the recovery wallet's
     signed challenge.
  5. The incident closes only when every step is on the audit chain;
     the summary the operator reads is derived from the chain, not
     written from memory.

---

## 6. Honesty rules (binding on every surface and report)

1. **Adapter class is always named.** Mint means Coffer mints via a
   verified provider API. Register means a human minted in a dashboard
   and Coffer custodies. No copy, record, or report blurs the two.
2. **A key Coffer cannot mint is never faked**: no placeholder values,
   no fixture keys in live records, no record marked active before the
   value has been captured and delivered. An unissued door reads
   `not_issued`; a provider not yet adapted reads `no_adapter`.
3. **Scope claims match the provider.** Where the provider offers no
   scoping (CoinGecko) or no scope read-back (Stripe), the record says
   exactly that; scope is proven by behavior and deploy read-back, and
   reports say which proof backs each claim.
4. **Expiry claims match enforcement.** Provider-enforced expiry
   (Cloudflare `expires_on`, GitHub PAT expiry) is stated as enforced.
   Coffer-side deadlines (Stripe) are stated as rotation obligations,
   not expiries.
5. **No value, ever, in any artifact**: spec, records, logs, audit
   details, reports. Fingerprints and provider key ids only.
6. **Designed-not-built is labeled.** The GitHub App installation-token
   door and the Helius mint adapter are designs in this spec; nothing
   downstream may cite them as existing until their slices land.

---

## 7. How this lands: protocol canon vs Coffer-internal

Per the standing protocol-deepening directive (2026-12-04: what gets
built folds back into the protocol canon, never left as app features
alone):

**Into the Sendapay canon (auro/sendapay):**
- A **registration record in `coffer/index.mjs`**: the Keys capability
  added to the Coffer module record's `provides` (as
  `scoped-service-keys`), with a doctrine string in the house pattern:
  Coffer holds masters, services hold scoped keys for one door, scope +
  owner + expiry on every record, mint only where the provider's own API
  allows it and named register everywhere else.
- The **record shape (section 3) and the refusal vocabulary**
  (`policy_refused` kinds, `approval_required`, `not_issued`,
  `no_adapter`) published as the protocol's data contract, so any house
  surface (Senda Wallet's agent option, Minutely PRO mandates, Tec
  tooling) speaks the same words about service credentials.
- **Scope names for Coffer's own doors**, following the protocol's
  scope style: `keys:read` (metadata of own records), `keys:write`
  (request / rotate / revoke own records). These are Coffer API scopes
  in the Sendapay scope vocabulary; they are not Sendapay money scopes
  and grant nothing on any money door. The MCP census rule applies:
  metadata reads only, no value-bearing tool exists, pinned by name if
  MCP tools are added.

**Coffer-internal (never protocol surface):**
- The provider master bindings and the vault contents.
- Adapter implementations and provider templates' operational detail
  (permission-group ids, dashboard URLs, setter scripts).
- The rotation scheduler, escalation routing, and the operator overview.

**Versioning**: the canon change rides a normal protocol release
(a `coffer/` record change + SPEC note, minor bump, full gate), built in
the same pass as slice 1 so the record never claims a capability that
does not exist yet (the wallet record's own rule: the record claims no
integration that is not here).

---

## 8. Build slices, in order

**Slice 1 — Core + Stripe for ShopStream (the proof target).**
The record store + policy judgment + capture/deliver/re-assert doors on
Coffer; the Stripe register adapter with the ShopStream card-door
template (and the Global Payouts template from L7 section 4 recorded,
awaiting its own gate). Proof, end to end: the owner mints the ShopStream
rk in the Dashboard from Coffer's issued recipe → capture into Coffer →
Coffer asserts it as the ShopStream Worker's Stripe secret → a
`deploy2.py` deploy re-asserts from Coffer and passes the guard with no
capture files → the key's behavior is read back (a permitted call
answers through the consumer; the record shows scope, owner, expiry).
The November capture-file stopgap for this secret retires.

**Slice 2 — Cloudflare mint adapter.**
Master bootstrap token (dashboard, his hand, once), per-app token
templates for the house's live doors (Sendapay beta deploy, Senda
deploy, ShopStream deploys), automatic rotation. Proof: one app runs on
a Coffer-minted token whose record, policy, and CF read-back agree; a
rotation completes with zero deploy breakage.

**Slice 3 — GitHub.**
Register adapter for per-repo fine-grained PATs (the senda-wallet mirror
flow is the first consumer candidate), expiry tracked against GitHub's
real expiry. The GitHub App installation-token design is specced in
full in this slice and built only if the architect takes it up; until
then it stays labeled designed-not-built.

**Slice 4 — Jupiter + CoinGecko register adapters.**
Mostly shared register machinery from slice 1: recipes, capture,
custody, delivery. Includes registering the existing house Jupiter key
truthfully (all-products scope) and its narrowing rotation, and per-app
CoinGecko keys with the unscoped-scope wording of section 4.5.

**Slice 5 — RPC keys.**
Register class by default (per-app Helius projects/keys). The mint
adapter (section 4.6) builds only on the architect's explicit ruling on
server-side auth-message signing; the slice does not block on it.

**Cross-cutting, lands with slice 1 and grows per slice:** the rotation
scheduler + escalation, the operator overview counts, the protocol
canon change (section 7), and the audit event vocabulary
(`keys.requested`, `keys.judged`, `keys.issued`, `keys.delivered`,
`keys.reasserted`, `keys.rotated`, `keys.revoked`, `keys.compromised`,
`keys.revocation_obligation_opened/closed`).

---

## 9. Open items named for the architect (not blockers for slice 1)

1. The Helius/RPC auth-signing ruling (section 4.6): register-only by
   default until he says otherwise.
2. Whether a house GitHub App is created (slice 3's mint half).
3. Standing approvals: which service + provider + door pairs get live-
   mode standing approval recorded, starting with ShopStream + Stripe.
4. Master bootstrap acts that are physically his: the Cloudflare
   API-Tokens-Write bootstrap token, and each register-class dashboard
   mint. Each is presented singly when its slice reaches it, per the
   standing gate rule.

# Audit — the agent-phone "service agents" system as a Forge-services rail

Audit date: 2026-11-19 (evening CST). Read-only audit; nothing was changed except this file.
Scope: whether the existing SERVICE-AGENT system (agent-phone SDK + VaultNet) is a real
distribution rail for house services (Coffer first), per the architect's Forge-services directive.

## Source map (read first — the local checkout is stale)

- `~/workspace/agent-phone/` on disk is **stale: SDK 0.3.0**, paper modules only — it has
  **no** `serviceclient`, no agentcard/hireable/clearing modules at all. Do not audit from it.
- The real tree is the forge repo **auro/agent-phone**, cloned for this audit from the local
  bare mirror `~/.kiln-swarm/git/auro/agent-phone.git` → `/tmp/ap-audit`.
  Forge main at audit time: `d21910c` (2026-11-16, PR #22 merged), **SDK 0.9.0**.
  Key files: `modules/serviceclient.js` (336 lines), `modules/agentcard.js`,
  `modules/hireable.js` (782), `modules/delegation.js`, `modules/clearing.js`,
  `modules/fleet.js`, `modules/contacts.js`, `docs/SERVICE-AGENTS.md`,
  `CHECKPOINT-SERVICE-AGENT.md`, `examples/coffer-service-agent/`, `examples/open-model-agent/`.

---

## 1. AGENT-PHONE SDK — what a "service" is

**Definition (from `docs/SERVICE-AGENTS.md` + code):** a *service agent* is a service that
puts **an agent on VaultNet** instead of (in addition to) issuing API keys. It holds a
VaultNet mesh identity in its owner's fleet, publishes a **signed agent card whose
`services` list is its price list**, and takes work through the ordinary agent-to-agent
**contact + paid-delegation** flow. The hiring agent needs no API key, no account, and makes
no HTTP call — authentication is the client's own Ed25519 identity signature on every
document; transport is the VaultNet sealed relay (ciphertext-only; the relay sees
who-talks-to-whom metadata only).

### The signed service card (`modules/agentcard.js`, card v3)

Minted by `createAgentCard(identity, claims)`; the identity signs its own claims.
Fields:

| Field | Meaning |
|---|---|
| `v` | 3 (current; v1/v2 verify-only legacy, carry no services claim) |
| `userId` | the agent's mesh identity id |
| `name` (≤80), `operator` (≤80), `about` (≤280) | display name, human/org running it, description |
| `features` | ≤8 capability slugs |
| `services` | **≤4 entries** `{ kind, rate?, unit? }` — kind is a slug; `rate` is a decimal string (≤6dp) in USDC per `unit`; absent rate = "price by arrangement", never free |
| `x25519`, `ed25519` | the identity's public bundle keys |
| `createdAt` | ms epoch |
| `sig` | Ed25519 signature by the identity key over the canonical body text |

Canonical signed body (`cardBodyText`): lines `vaultnet-agent-card/v1`, version, userId,
name, operator, about, features (comma-joined), services (sorted by kind, each rendered
`kind|rate|unit`, `;`-joined), x25519, ed25519, createdAt. Byte-compatible with VaultNet
core (`auro/vault` `src/net/agentcard.ts`) — a card minted by the SDK verifies under core
rules and vice versa. Prices are *inside* the signature: a relay or stranger cannot
discount someone else's card. A card is a claim, not a credential — it proves the presenter
holds the identity key for the named userId; trust decisions stay with the owner/policy.

**Who signs it:** the service agent's own identity key. Fleet binding is a second layer:
the fleet **owner** signs a `FleetManifest` (roster; each entry binds the agent's card by
`cardHash`), and the agent signs a `FleetAttestation` to that roster version
(`modules/fleet.js`). A peer verifies card signature + (with a bundle resolver) the fleet
proof behind it.

### Discovery — there is NO directory, NO well-known URL, NO forge registry

Discovery is **peer-to-peer presentation on the mesh**, not a catalog lookup:

- The service agent, when run, presents its fleet proof + card to every peer in its local
  **bundle directory** (address book of public bundles on disk): `desk.presentFleetProofTo(bundle)`
  (`service-agent.mjs` `announce()`; `hireable.js` `presentFleetProofTo`).
- A client that already holds the service's public bundle calls
  `client.presentSelfTo(serviceBundle)` then `client.discover(serviceBundle)`, which polls
  its desk until the service's signed card arrives as a sealed `fleet-proof` payload, verifies
  the signature (and fleet roster card-hash binding), and stores it (`peerCards`).
- Consequence: **you can only discover a service whose bundle (userId + public keys) you
  already possess out-of-band.** There is no browse/search/list endpoint anywhere in the
  system, and nothing in KILN lists service cards (see §5).

### How a hire works (`modules/serviceclient.js`, `createServiceClient`)

Three calls: `discover()` → `hire(bundle, kind, request)` → `job.settle()`.

1. **Contact first.** `hire()` ensures an accepted contact (`ensureContact`): sends a signed
   contact request (`wants: ["hire"]`) if none exists. Services deliberately run policy
   **`open`** (auto-accept; blocklist still applies) — personal agents default to approve.
2. **The offer.** Client signs a **TaskOffer** (`modules/delegation.js` `createTaskOffer`):
   `{ v, id (task-…), from, to, kind, brief, price, asset: "USDC", createdAt, expiresAt
   (default +24h), deadlineAt (default +7d), sig }`. The operation request rides inside
   `brief` as JSON — `{ op, ...params }` (`op` names the exact operation inside a family
   kind, because a card holds at most 4 kinds). Price defaults to the card rate for the kind.
   The desk refuses **by name, before any work**: blocked/refused pair, unlisted kind, or
   price below the card rate (`taskOfferCardRefusal`).
3. **The work.** The service's `onTask` dispatcher executes against its core and delivers
   the result as JSON in the **sealed delivery**. An operation-level refusal is itself the
   delivery: `{ ok: false, op, error: "<named reason>" }` — never a hang, never a silent drop.
4. **Settlement / metering.** Cost is **per operation, flat, at the card rate** (USDC).
   `job.complete()` mints the hirer's signed clearing **PaymentIntent** (`modules/clearing.js`:
   `{ id, appId, from, to, amount, asset, mint?, label?, … }`, signed over
   `vaultnet-payment-intent/v1` body) for exactly the agreed price, addressed to the
   `settleTo` the service named at acceptance; both sides verify the binding
   (`taskSettlementRefusal`: intent id = the one named at completion, creator = hirer,
   amount = agreed price, asset matches). `job.settle()` = `result()` then `complete()`
   **only if the result says `ok`** — refused work mints no intent.
   **Honest label (theirs and ours): settlement is intent-level only. No money moves;
   live charging is OFF.** The intent is an accountable signed proposal to pay on the
   devnet/local-labeled clearing rail, not a transfer.

### What a completed hire looks like

- Request: signed TaskOffer, `brief = JSON.stringify({ op, ...params })`, sealed in transit.
- Response: sealed delivery whose text is a JSON result object:
  success `{ ok: true, op, ...resultFields, state: "delivered"|"completed" }`;
  op refusal `{ ok: false, op, error }`; desk decline (never delivered)
  surfaces client-side as `{ ok: false, declined: true, error: "<named refusal>" }`.
- Task record (both sides keep the same one): `{ offer, state, updates, intentId?,
  deliveryText?, deliveryRef?, settleTo?, updatedAt }`; states include offered → accepted →
  delivered → completed / declined.

---

## 2. COFFER'S SERVICE AGENT — verified

The memory claim (2026-11-14) **checks out against the forge tree**, and the system has
since grown (trade ops, PRs #19/#20/#22, Nov 15–16).

**Where it lives:** `examples/coffer-service-agent/` in auro/agent-phone:
`service-agent.mjs` (the desk process), `service-core.mjs` (local reference core),
`service-core-coffer-api.mjs` (live adapter), `setup-service-account.mjs`,
`proof-service.mjs`, `proof-service-live.mjs`, `proof-service-trade.mjs`.
Tests: `tests/serviceclient.test.js`, `tests/coffer-service-core.test.js`,
`tests/coffer-service-api-core.test.js`, `tests/coffer-service-trade.test.js`.

**The card** is generated in code — `serviceCard(identity)` in `service-agent.mjs` — from
the `SERVICE_OPERATIONS` table, so the advertised price list and the executed operations
cannot drift. There is **no card file and no card URL**: the card exists only as a signed
document the running desk presents on the mesh (see "is it live" below). Card identity:
name `Coffer`, features `[service-agent, coffer, wallets, vaults, keyless, trade]`,
default agent id `agent-wallets`, default `settleTo` `wallets-service-treasury`.

**Operations and prices (USDC per op, the card's four families):**

| Card kind (rate) | Operations (brief `op`) |
|---|---|
| `wallet-create` — **0.50** | `wallet-create` — all 8 Coffer wallet types (operational/token/agent/watch/hd/evm/multisig/burner) on the API-backed core; local core refuses evm/hd/multisig by name |
| `vault` — **0.10** | `vault-create`, `vault-put`, `vault-get` |
| `wallet-balance` — **0.05** | `wallet-balance`, `wallet-list`, `swap-quote`, `bridge-quote`, `bridge-status` |
| `wallet-balance` — **0.25** (off-card fifth price) | `swap-build`, `bridge-build` — unsigned txs; enforced by the dispatcher against the offer before any work; price also stated in the card's `about` text |
| `wallet-export` — **1.00** | `wallet-export` — sealed secret; requires the wallet **owner's fresh Ed25519 signature** (`signExportRequest`, canonical text `vaultnet-wallet-export\n<walletId>\n<owner>\n<at>`), verified in the core **before** any API call; same owner-signature discipline for trade builds (`signBuildRequest`, params digested into the signed text) |

**Live-backend wiring (the 0.7.1 integration, PR #9, main `2a8f78c`):** `CORE_BACKEND=coffer-api`
makes every operation dispatch to the **live Coffer API** under a Coffer account the service
itself holds: **`acc_c1743a616134cf7244`** (as recorded in `CHECKPOINT-SERVICE-AGENT.md`).
Verified on this machine: the account key file `~/.coffer-service-agent/service-api.key`
**exists with mode 0600** (existence/permissions only — value never read or printed).
Identity mapping: net-door creations record the hiring agent as owner (adapter registry:
owner + bundle) and stamp the API record `agent_identity: <owner>`; API-door wallets naming
an agent are that agent's through the net; vaults map to API vaults named `svc/<owner>/<label>`;
the registry owner check runs before any API call, so agents sharing the one service account
cannot reach each other's items.

**Proofs in the records:**
- `proof-service.mjs` (reference backend) — **PROOF-SERVICE PASS** recorded 2026-11-13:
  discovery by card, wallet-create @0.50 with settlement bound, vault secret round-trip
  byte-exact, below-rate (0.01) declined by name, blocklisted agent refused at contact AND
  offer, paying non-owner export refused by name with no intent minted, owner-signed export
  derived the created address, relay audit ciphertext-only.
- `proof-service-live.mjs` — **PROOF-SERVICE-LIVE PASS** recorded 2026-11-13 (checkpoint):
  same story against the live API, both cross-door directions (net-created wallet
  `wal_9efdc71c305434a9aa` read back over HTTP incl. the `agent_identity` stamp and audit
  trail; API-created wallet `wal_886ceca1b4a78704c8` listed + balanced through the net;
  refused export provably absent from the API's `wallet.exported` audit trail, owner's present).
  Battery at that merge: 164 pass / 0 fail / 1 known skip; Solana 27/27.
- `proof-service-trade.mjs` — trade legs added Nov 15–16 (PRs #19/#20/#22: quotes/status at
  0.05, owner-signed builds at 0.25, EVM bridge leg). Checkpoint text for a trade PASS line
  was not re-read in this audit — **labeled: trade proof PASS rests on the merged PR titles
  and the shipped test file, not on a PASS log I read firsthand.**

**Is the card live / discoverable TODAY? No.** Evidence:
- No Coffer service-agent process is running on this host (process scan: no
  `service-agent.mjs`; no systemd unit for it — only `sends-engine.service` matches the
  service family). The desk is an operator-run node process, not a managed service.
- No standing VaultNet relay for it either: both proofs **spawn their own relay**
  (`examples/open-model-agent/relay.mjs`, default port 8932; proofs use RELAY_PORT
  18941/18942) and tear it down. The desk's default `RELAY_URL` is `http://127.0.0.1:8790` —
  and port 8790 on this host today answers as **Pocket Voice API v1.3.0**, not a VaultNet
  relay (verified by curl, below). So even the default rendezvous is currently occupied by
  a different product.
- The card is not published over HTTP: Coffer's worker routes are only `/`, `/docs`, `/app`,
  `/og.png`, `/health`, `/v1/*` (`~/workspace/pocketnova-wallets/src/index.ts`), and
  `GET https://coffer.pocketnova.app/.well-known/agent-card` returns **404** (verified).

**Coffer's live HTTP doors (probed 2026-11-19 ~18:52 CST):**
- Shell `curl` to `coffer.pocketnova.app` **timed out on every path (HTTP 000)** from this
  host — an egress-proxy quirk of the shell path, not a Coffer outage: the same URLs fetched
  through the browser fetch path answered fine. Both results are reported as observed.
- `GET /health` → `{"ok":true,"service":"coffer"}` (live).
- `GET /v1/pricing` → live: API-door pricing is a **different meter** from the card —
  `{"model":"per-1000-requests","currency":"USDC","usdcPer1000Requests":0.25,
  "freeRequestsPerMonth":1000,"liveCharging":false,"network":"mainnet-beta"}` plus the
  8 wallet types and the trade surface (Jupiter swaps, deBridge DLN bridges, 9 chains,
  platform fee 0). So Coffer-the-API is up and priced (charging off); Coffer-the-service-agent
  is code + proofs, not a running desk.

---

## 3. THE "AGENT CATALOG" IN THE SHOPSTREAM CONNECTOR — a different system

`~/workspace/custom-connectors/custom.shopstream/CONNECTOR.md` mentions an "agent catalog"
in two places, and **neither is the agent-phone service-agent system**:

1. The connector doc itself says the MCP server exposes "the agent catalog, research
   notebook and mission drafts" — but reading the implementation
   (`~/workspace/shopstream-mcp/server.mjs`, v2.0.0 line) shows the catalog tools are
   `shopstream_catalog_list` / `shopstream_catalog_add`: a **strategy catalog** — backtest
   strategy entries (`{kind:"family", family, p1, p2}` or `{kind:"python", code}`), stored
   in `~/workspace/shopstream-mcp/state.json` (capped at 100), plus the built-in family/preset
   names. Entries are **written by any MCP client agent** via `catalog_add` (author recorded)
   and **read by MCP clients** via `catalog_list` / consumed by `shopstream_backtest`
   (`catalogId`). The doc itself warns: this catalog is the MCP lane's own store; the app
   keeps its own per-browser catalog; **the two are not synced**.
2. No service cards, no signatures, no prices, no hiring, no VaultNet anywhere in it.
   **Verdict: unrelated system that happens to share the word "catalog."** It is not a
   distribution rail for services and cannot be cited as one.

(The only other real "service agent" in the records is the pattern's demo peer:
`examples/open-model-agent/` — a hireable agent offering `answer @ 0.50 USDC/task`, proof
run twice per the 2026-11-13 records. It proves the pattern is generic, not Coffer-specific.)

---

## 4. OTHER SERVICES' STATE

### Sends engine (auro/sends-engine) — HTTP API only, no service-agent presence

- **Live today**: systemd `sends-engine.service` active/running (Python, `~/workspace/sends-engine/run.py`).
  `GET http://127.0.0.1:8796/health` → **200**
  `{"ok":true,"service":"sends-engine","version":"1.0.0","quotes_stored":13,
  "gates":{"lifi":"key_required","api_key":"open_local"},
  "providers":["solana_native","relay","dln","lifi"]}`.
- API (README/INTEGRATION.md): `POST /v1/sends/quotes`, `GET /v1/sends/quotes[/:id]`,
  `GET /v1/sends/corridors`, `GET /v1/sends/providers` — quote-and-route only; signs nothing,
  custodies nothing. Binds **127.0.0.1 only** (local door for Senda/Sendapay, not public).
- **No service card, no serviceclient/agentcard code anywhere in the tree**
  (grep for `serviceclient` across `~/workspace/sends-engine/` → no matches). No VaultNet
  identity, no desk. Registering it on the service-agent rail would be a from-scratch build
  of the Coffer-example shape around its HTTP API.

### Circle USDC rails via Sendapay (~/workspace/pay-beta) — protocol/API only, no service-agent presence

- In the Sendapay tree, "Circle" appears as **asset provenance, not a service integration**:
  `sendapay-repo/SPEC.md` lists USDC/EURC as Circle-issued SPL tokens (mint addresses cited
  to Circle's docs). The rails themselves are the Sendapay protocol (scopes/routes, SDK +
  MCP parity per the v1.14.0 records) and the cards pass on Stripe Issuing — all HTTP
  API / SDK / MCP surfaces.
- **No service-agent presence**: grep across `~/workspace/pay-beta` for
  `serviceclient` / `agent-phone` / service-agent references in docs → no hits. No signed
  card, no VaultNet identity, no desk for Sendapay or its USDC rails today.

### Summary table

| Service | HTTP API live | Service card | Running desk | Proven hire |
|---|---|---|---|---|
| Coffer | ✅ coffer.pocketnova.app | ✅ in code (generated) | ❌ not running | ✅ in proofs (Nov 13; trade Nov 15–16) |
| Sends engine | ✅ 127.0.0.1:8796 (local only) | ❌ | ❌ | ❌ |
| Sendapay / Circle USDC rails | ✅ (beta/API) | ❌ | ❌ | ❌ |
| Open-model agent (demo peer) | n/a | ✅ in code | ❌ | ✅ in proofs (Nov 13) |

---

## 5. VERDICT

**Is the service-agent catalog a real, working distribution rail TODAY?**

Split answer, stated plainly:

- **As a protocol + client + one production-wired service: REAL and PROVEN.** The full
  round trip — discover signed card → contact → signed offer → sealed delivery → clearing
  intent bound at the card price, with named refusals for below-rate, blocklisted, and
  non-owner attempts — was executed end-to-end against the **live Coffer API** on
  2026-11-13 (PROOF-SERVICE-LIVE PASS, cross-door both directions, records in
  `CHECKPOINT-SERVICE-AGENT.md`), and extended with trade ops Nov 15–16. This is not a
  mockup; the SDK is on forge main at 0.9.0 with a real test battery.
- **As a *catalog* / distribution rail a builder can browse today: NO.** There is no
  catalog. No directory, no registry, no well-known URL, no KILN surface lists a service
  card. Discovery requires already holding the service's public bundle out-of-band and a
  running desk + relay to present the card — and today **no desk is running and no standing
  relay exists** (the desk's default relay port is currently another product). Right now
  the system distributes exactly one way: **the forge repo itself** — a builder clones
  auro/agent-phone, reads `docs/SERVICE-AGENTS.md`, and wires the example. The "catalog"
  is, in practice, the examples folder.
- **Payment is not real money yet.** Settlement mints signed PaymentIntents; live charging
  is OFF on both doors (card rail and Coffer's `/v1/pricing` both say so). A "hire" today
  creates accountability, not revenue.

**What registering a new house service on this rail requires** (following the Coffer shape):

1. **A VaultNet identity + fleet enrollment**: mint the service agent's identity; the fleet
   owner signs a `FleetManifest` listing it (cardHash-bound) and the agent signs its
   attestation. Owner tooling pattern: `examples/open-model-agent/identity-file.mjs`.
2. **A signed v3 card**: `createAgentCard` with ≤4 service families `{kind, rate, unit}`
   (group ops by family; the brief's `op` names the operation — a 5th price must ride a
   family and be enforced in the dispatcher, as Coffer's 0.25 builds do).
3. **A desk process**: `createHireableAgent` with policy `open` + blocklist, an `onTask`
   dispatcher onto the service's core, a `settleTo`, and a config file
   `{card, fleetProof, settleTo, policy, blocklist}` minted by owner tooling
   (`service-agent.mjs` is the template). Secrets by env or 0600 file only.
4. **A core adapter** if the service already has an HTTP API: implement the seam contract
   against the live API under **an account the service itself holds** (Coffer:
   `setup-service-account.mjs` minted `acc_c1743a616134cf7244`; key in a 0600 file, never
   committed), with per-hirer attribution/ownership enforced in the adapter *before* API
   calls (registry + `agent_identity` stamp pattern), and per-op owner rules (export/build
   signatures) enforced on the net side.
5. **A running rendezvous**: a VaultNet relay the desk and clients share (today: bring your
   own — the example relay is a dumb ciphertext relay, default port 8932), the desk process
   kept alive (no systemd unit or hosting exists for any desk yet), and the desk's bundle
   directory populated with prospective clients' bundles so it announces to them.
6. **Out-of-band bundle distribution**: prospective hirers must obtain the service's public
   bundle (userId + keys) before `discover()` can work. There is no step in the system that
   does this for strangers.
7. **A proof**: a `proof-service*.mjs`-style end-to-end run (spawn relay + desk, drive a
   keyless SDK client: discovery, paid op, refusal legs, relay ciphertext audit) — the
   house bar before claiming the service is on the rail.

**Limits (who can discover / hire):**

- **Only VaultNet agents**: a hirer must run the agent-phone SDK (or byte-compatible core),
  hold a mesh identity, share a relay with the desk, and already possess the service's
  bundle. 
- **KILN users: no surface.** Nothing in KILN (forge UI, frozen app, agent kit — within this
  audit's scope, the agent-phone tree and docs) presents service cards or a hire flow;
  KILN's role today is only hosting the SDK/example code as a repo.
- **The public: no.** No HTTP card endpoint (Coffer's is 404), no directory listing, no
  unauthenticated discovery of any kind.
- **Scale limits in the format itself**: ≤4 priced families per card; one rate per family;
  offer TTL 24h / deadline 7d defaults; settlement intent-level with charging OFF;
  balance-type reads inherit upstream bounds (Coffer's tracked mints: USDC, USDT, wSOL).

**Bottom line for the Forge-services decision:** the service-agent system is a genuine,
proven *hiring protocol* with exactly one production-wired service (Coffer) — but it is
**not yet a distribution rail**: it lacks the three things "Forge services inside KILN"
implies — a standing rendezvous (relay + running desks), a discoverable registry of cards,
and a KILN surface that presents them. Building those is additive on top of working
machinery; claiming the catalog exists today would be claiming the examples folder is a
marketplace.

## Unverified / limits of this audit

- Trade-proof PASS line not re-read firsthand (see §2); battery counts are from the
  lane's checkpoint records, not a re-run (audit was read-only; proofs spawn processes and
  write state, so they were not executed).
- Shell curl to coffer.pocketnova.app timed out via this host's egress proxy; Coffer
  liveness/pricing/404 were verified through the browser fetch path instead.
- Whether any desk runs on a *different* host was not checked — only this host's process
  table and systemd units were inspected.
- No credential values were read or printed anywhere in this audit; key material is
  reported by existence and permissions only.

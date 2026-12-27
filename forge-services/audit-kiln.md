# Audit — KILN forge: what "Forge services" means in the CURRENT build

- **Date:** 2026-11-19 (America/Chicago)
- **Scope:** Read-only. The KILN forge itself only: the frozen app, the swarm daemon API (`127.0.0.1:18787`), and the app server (`127.0.0.1:8931`). Nothing was changed except this file.
- **Method:** Located the tree via the systemd unit, read `scripts/serve-original.mjs` in full, grepped the frozen `public/` assets, and queried the daemon with the operator token read from `~/.kiln-swarm/api.token` (used only as a `Bearer` header in curl; never printed, logged, or copied anywhere).
- **Headline:** **There is no "Forge services" thing in this build — no `/v1/services` route family, no `/services` page, no `service` kind in any catalog, and the word "service" essentially does not occur in the app data.** What exists is a set of adjacent rails (Apps/Add-ons catalog, Marketplace, Packages, Sites, Compute apps, agent accounts) that a services distribution would have to be built from or beside. Ranked verdict in §4.

---

## 1. THE FROZEN APP

### 1.1 Location and shape

- **Tree:** `~/workspace/repos/kiln-workspace/`
  - Proven by the unit: `/etc/systemd/system/kiln-original.service` — `WorkingDirectory=/home/hatch/workspace/repos/kiln-workspace`, `ExecStart=/usr/bin/node scripts/serve-original.mjs`, `Environment=KILN_PORT=8931`. Service was `active (running)` at audit time.
- **Frozen build:** `public/` (assets incl. `public/assets/studio-tabs.js`, 59,532 B) + `public/freeze/LOCK.json` + `scripts/serve-original.mjs` (1,777 lines).
  - `LOCK.json` (`spec: kiln-lock/v1`, `pool: kiln-original`, `sourceBranch: sealed-agi`) protects only **13 files**: `public/index.html`, `public/assets/studio-tabs.js`, `kiln-chat.css`, `chat-ui.js`, `kernel-Y7F91935.js`, `studio-fjyqp5G-.js`, `kiln-client.js`, `kiln-boot.js`, `index-kiln-client.js`, `scripts/agent-turn.mjs`, `scripts/serve-original.mjs`, `scripts/kiln-lock.mjs`, `startup.sh`. Everything else in `public/assets/` — including all the `kiln-*.js` sidecar modules in §1.4 — is **outside** the freeze lock and is where post-freeze surfaces actually live.
- **Entry:** `public/index.html` loads only three module scripts: `/assets/kiln-forge.js?k=35`, `/assets/kiln-client.js?k=35`, `/assets/kiln-docker-nav.js?k=36` (plus modulepreloads for `studio-tabs.js` / `studio-fjyqp5G-.js` / `kernel-Y7F91935.js`).

### 1.2 Nav / URL shape (from `public/assets/AppShell-H-m5HQPd.js` and `routes-BLZbLf8-.js`)

Top-level routes present in the frozen router:

```
/  /studio  /explore  /repos  /marketplace  /models  /assistants  /apps
/cloud  /gpu  /chain  /architecture  /papers  /pricing  /orgs  /orgs/new
/new  /gists  /bounties  /cli  /mcp  /account  /wallet  /notifications
/search  /start  /login  /packages (footer "Platform" link; see §1.3)
+ /$owner, /$owner/$repo (+ repo tabs: pulls, issues, releases, packages, …)
+ sidecar-resolved pseudo-routes via /$owner: /agents, /workspaces, /repos (§1.4)
+ standalone pages outside the SPA: /forge.html, /docker/ (public/docker/index.html)
```

Command-palette grouping in `AppShell-H-m5HQPd.js` (verbatim labels):

- `Create`: Studio, New repository, New gist
- `Platform`: Models, Coding assistants, Encrypted cloud, **Apps & add-ons (`/apps`)**, Organizations, **Marketplace (`/marketplace`)**, Pricing, Explore, Repos, Chain
- `Account`: Profile, Vault (`/wallet`), Inbox
- `Docs` / `Tools`: Architecture, Papers, MCP

**There is no Services entry in any nav, palette, or footer list.**

### 1.3 Surface-by-surface: anything resembling a services registry/catalog/marketplace

Grep terms used across `public/assets/*.js`, `public/assets-forge/*`, `public/*.html`: `service`, `services`, `catalog`, `marketplace`, `directory`, `integrations`.

**Result for "service(s)": effectively zero.** In the 256,916-byte app store (`assets/store-sx46DNi5.js`) the count is **0**. Across all assets the only hits are:

- `computer-*.js` / `machine-seal.js` — a capsule's port table: `{ port: 443, service: "capsule" }`, `{ port: 7331, service: "mcp" }`, `{ port: 3000, service: "node" }`, `{ port: 7840, service: "webgpu" }`, `{ port: 8000, service: "python" }`, `{ port: 8443, service: "sealed-cloud" }` — port labels inside a repo's computer view, not a catalog.
- `client-*.js` — the HTTP status constant `SERVICE_UNAVAILABLE: 503`.
- `studio-tabs.js` — **0** hits for "service".

The catalog-shaped surfaces that DO exist:

#### a) Apps & Add-ons — `/apps` — the closest catalog shape

- Files: `public/assets/apps-CNNvJtvb.js` (the catalog, 8,119 B) + `public/assets/apps-CTinbOgt.js` (the page, 3,809 B) + template/install logic in `public/assets/addons-o5NDeLjB.js`.
- Page copy (verbatim): heading *"Apps that sit on the tree."*, blurb *"GitHub Apps, but they actually run. Install Grok Reviewer, Sealbot, Cipher Scan, Webhooks, Pages, MCP, VS Code, Linear, Fault — they open pulls, leave checks, boot previews, and post to your inbox."*
- **Data: static, hardcoded in the bundle — NOT data-driven from any API.** `apps-CNNvJtvb.js` exports a literal array `KILN_APPS` (~30 entries). Shape per entry (verbatim first entry):

  ```js
  {id:`actions`, name:`Kiln Actions`, publisher:`kiln-labs`,
   blurb:`Run .github/workflows on the repository computer. Push, pull_request, workflow_dispatch.`,
   category:`ci`, permissions:[`actions:write`,`contents:read`], installKln:0,
   events:[`push`,`pull_open`,`install`]}
  ```

  Other ids: `pages`, `webgpu`, `grok-reviewer`, `copilot`, `mcp-bridge`, `dependabot`, `secret-scan`, `paymaster`, `codespace`, `foundry`, `medina-index`, `packages`, `webhooks`, `analytics`, `lighthouse`, `slack`, `sentry`, `linear`, `vscode`, `docker`, `figma`, `cursor`, `continue`, `claude-code`, `github-copilot`, `aider`, `cline`, `windsurf`, `zed`, …
- Categories (page filter chips): All, Actions, AI, Editors, Developer, Security, Ops, Collab, WebGPU, Chain. **No "services" / money / payments category.**
- **Install semantics: local-store only.** The page calls `e.installApp(repoId, appId)` on the zustand store in `store-sx46DNi5.js`, which checks the local KLN balance, writes an `app_install` record to the local L1/chain state, and appends to `installedApps[]` in the browser store. No daemon call, no provisioning, no endpoint/API key is ever issued. These are repo add-ons that "run" inside the app's own simulated computer/check machinery, not hosted API services a builder calls.

#### b) Marketplace — `/marketplace`

- File: `public/assets/marketplace-ZjEnaBK1.js` (10,590 B). Heading (verbatim): *"Branch it. Remix it. Buy it."* — *"Real repositories, real models, real agents. KLN settles the license on-chain."*
- **Data: the browser store, not an API.** Listings come from the store selector in `store-sx46DNi5.js` (seeded listings baked into the bundle + `userListings[]` created locally). Listing kinds are **code / model / agent** (the add-on template kinds in `addons-o5NDeLjB.js` are `web`, `agent`, `protocol`, `model`, `empty` — again, no service kind). A listing is a repo offered for branch/remix/license-buy; there is no endpoint URL, no API schema, no provisioning step.

#### c) Models — `/models`, Assistants — `/assistants`

- `models-BywBH3wg.js` and `assistants-BgpmXK0-.js` / `assistants-Z16yRzS2.js` are the same pattern: **hardcoded literal arrays in the bundle** (assistants: `{id:`cursor`, name:`Cursor`, vendor:`anysphere`, kind:`editor`, protocol:`MCP HTTP`, install:`Drop .cursor/mcp.json`, appId:`cursor`, installKln:0}`, plus Claude Code, Copilot, Aider, Cline, Windsurf, Kiln Studio…). "Connect" stores a model connection (incl. API key) **in the browser only** — page code: *"key stays in this browser"*.

#### d) Packages — two different things with the same name

1. **Per-repo Packages tab** (`public/assets/packages-CXc1_BwV.js`, 2,118 B; re-exported by `packages-BoFx1Umh.js`): *"Publish this sealed tree as a package. Same git. Same AES-256-GCM leaves."* Its Publish form writes only to the browser store (`userPackages: [{id: name+"@"+ver, repoId, name, version, createdAt}]`). It does **not** call the daemon's real package registry (§2.3).
2. **Standalone Forge page** `public/forge.html` + `public/assets-forge/forge.js` / `forge.css`: a separate non-SPA page titled "KILN — Forge" with three tabs — **Pull Requests / Releases / Packages** — for one `owner/repo`. This one **is data-driven**: it fetches through this origin's proxy, `fetch("/api/forge" + path)` → daemon `/v1/repos/:owner/:repo/pulls|releases` and `/v1/packages/…`, with a user-pasted bearer token kept in `sessionStorage` only ("nothing is injected by the server"). It is not linked from the SPA nav found in AppShell.

#### e) Everything else named like a directory

- `/explore`, `/search` — public **repos/accounts** discovery, fed live by `/api/kiln/public/search` and `/api/kiln/public/accounts/…` (§3). Repos only.
- `/orgs`, `/papers`, `/gists`, `/bounties`, `/cloud`, `/gpu`, `/chain`, `/mcp` — each is a repo/account/paper/computer surface; none lists callable services.

### 1.4 The actual extension mechanism: sidecar modules (this is where a services listing would plug in)

The frozen router cannot gain routes. Every post-freeze surface was added the same way, documented in the sidecars' own header comments:

- `public/assets/kiln-agents.js` (27,782 B) — header (verbatim, abridged): *"Agents — the /agents surface… The frozen router admits no new route, so /agents resolves through /$owner with owner "agents"; the _owner chunk's module-scope wrapper hands that one owner value to this surface (the /repos precedent)… Contents (all real daemon doors, through this origin's /api/forge proxy…)"* — lists delegated agents, sponsored agent accounts, invites from `GET /v1/accounts/me/agents`, `/agent-accounts`, `/agent-invites`.
- `public/assets/kiln-workspaces.js` (31,870 B) — same pattern for `/workspaces`, fed by `GET /v1/workspaces[/:id]` via `/api/forge`.
- `public/assets/kiln-repos.js` (36,021 B) — same pattern for `/repos` (Mine / All Repos / Explorer, fed by the public-account surface).
- `public/assets/kiln-templates.js` (14,749 B) — a panel composed **under** the frozen `/new` Create page, fed by `GET /api/forge/v1/templates`.
- `public/assets/kiln-papers.js`, `kiln-inbox.js`, `kiln-vault.js`, `kiln-repo-meta.js` — same family.
- `public/assets/kiln-docker-nav.js` (2,134 B) — the minimal version: inserts **one** "Docker" anchor into the existing nav pointing at the operator console `/docker/`; the console itself is served by `serve-original.mjs` (§3) and gated on the operator token.
- Wiring point: `public/assets/_owner-B3Oc7_zJ.js` imports `{ KilnReposHub } from "./kiln-repos.js"`, `{ KilnAgentsSurface } from "./kiln-agents.js"`, `{ KilnWorkspacesSurface } from "./kiln-workspaces.js"` and dispatches on the owner segment.

**Natural home for a "Forge services" catalog (per the house rule — Studio is the creation suite; forge administration lives on its own pages):**

1. **A new sidecar surface at `/services`**, resolved through `/$owner` exactly like `/agents` and `/workspaces`, implemented as a new `public/assets/kiln-services.js` + one dispatch branch in the `_owner` wrapper + one nav/palette entry in the Platform group (the `kiln-docker-nav.js` one-anchor precedent shows even the nav entry can be sidecar-injected). This is a forge-administration/discovery page, not a Studio section.
2. Alternatively/additionally, a **section inside `/apps` (Apps & add-ons)** — the existing catalog page in the Platform group — but note `/apps` today is a frozen-bundle page with a hardcoded array; adding entries there means editing a frozen chunk, whereas the sidecar route needs no frozen-component edit. *(Assessment, based on the file evidence above.)*

---

## 2. THE DAEMON API — `http://127.0.0.1:18787`

### 2.1 Health and capabilities (live at audit time)

- `GET /health` → `{"ok":true,"version":1,"service":"kiln-swarm"}`
- `GET /v1/capabilities` → `version: 1`, `openapi: /v1/openapi.json`, and **14 abilities** (id — endpoint count — MCP tools):

  | ability | endpoints | note |
  |---|---|---|
  | `workspaces` | 10 | group repos + sites, nestable; email-invite members |
  | `project-details` | 2 | per-repo facts + Pages source designation |
  | `sites` | 4 | frontend+backend repo pairings; **operator-only, no MCP tools** |
  | `accounts` | 26 | accounts, sessions, agent tokens, **agent accounts + agent invites**, wallet/OAuth sign-in |
  | `mail` | 2 | template-registry outbox; operator-only |
  | `forge` | 29 | GitHub-shaped repo surface (branches/contents/pulls/protection/tags/releases) |
  | `papers` | 4 | concept records + versions |
  | `packages` | 5 | versioned file registry; MCP: `kiln_forge_packages_list/get/version_get/publish/download` |
  | `gists` | 5 | |
  | `issues` | 6 | per-repo |
  | `billing` | 5 | plan catalog (free/team/enterprise) + Stripe checkout/portal/webhook |
  | `compute` | 12 | serverless invoke/map + supervised app hosting |
  | `templates` | 4 | per-account repo-creation templates |
  | `promote` | 1 | KILN repo → GitHub |

  **No ability is named services, catalog, marketplace, directory, or integrations.**

### 2.2 OpenAPI — every route family

`GET /v1/openapi.json` → OpenAPI 3.1.0, "KILN Swarm API" v1.0.0, 159,675 bytes, **83 paths**. Its own description (verbatim): *"…accounts + scoped agent identities, the GitHub-shaped forge (branches, contents-as-commits, pull requests, tags, releases, repo create/delete), packages, nested workspaces, sites, compute (serverless functions + app hosting), and GitHub promotion."*

Grouped (path count per family):

- `accounts` — 23 paths: signup/login, wallet challenge/verify, OAuth start/callback/complete/handoff, `me`, `me/agents` (delegated agent tokens), `me/agent-accounts`, `me/agent-invites`, `me/wallets` + challenge, `me/wallet-backup`, `me/email`, `me/billing` + checkout/portal
- `repos` — 23 paths: create/delete, branches, commits, compare, contents, tree, details, issues + comments, pulls + comments/reviews/merge, protection, releases, tags
- `compute` — 9 paths: `apps` (+ `/{id}`, `/{id}/logs`, `/{id}/preview`), `invoke`, `invocations/{id}`, `map` (+ `/{id}`), `capacity`
- `workspaces` — 4, `packages` — 4, `papers` — 3 (+ `papers-by-slug` — 1), `sites` — 2, `templates` — 2, `gists` — 2, `billing` — 2 (`plans`, `webhook`), `invites` — 2, `mail` — 2 (`outbox`, `send`), `agent-invites/{token}/redeem` — 1, `promote` — 1, `capabilities` — 1, `openapi.json` — 1

**Direct answers:**

- **Is there ANY services/agents/catalog route family? No.** Full-text counts over the whole spec: `service` ×1 (the Sites schema: *"`owner/repo` of the site's API/service repo"* — i.e. a site's backend repo), `catalog` ×6 (all of them the **billing plan catalog** behind `/v1/billing/plans` / the Pricing page), `directory` ×4 (all git-tree directory reads / Pages source directory), `marketplace` ×0, `integration` ×0, `coffer` ×0, `senda` ×0, `sendapay` ×0. "Agents" exist only inside `accounts` (tokens, agent accounts, invites) — there is no `/v1/agents` family.
- There is also a non-`/v1` operator plane (per the spec's own note: `/jobs`, `/nodes`, `/receipts/verify`, `/git` smart-HTTP + memory routes, documented in the daemon's `lib/httpapi.mjs` header) — none of it is a services registry either; `/git` is the repo listing the app server mirrors (§3).

### 2.3 What `/v1/packages` is exactly

A **versioned file-artifact registry** (npm/PyPI-shaped), from the spec:

- `GET /v1/packages` — *"List packages (operator: any owner or ?owner= filter; account/agent principals: only their own namespace)"*
- `GET /v1/packages/{owner}/{name}` — *"One package with its versions"*; schema `Package { owner, name, versions: string[], description?: string|null, repo?: string|null, updatedAt }` — note `description` and `repo` are the **only** metadata fields; no endpoint URL, no API schema, no health/auth/provisioning fields.
- `GET /v1/packages/{owner}/{name}/{version}` — one version with its files.
- `GET|PUT /v1/packages/{owner}/{name}/{version}/{filename}` — download raw bytes (`x-kiln-sha256` header) / *"Publish a file (raw request body) under an immutable version: re-publishing identical bytes is idempotent (200); different bytes under the same version+file answer 409. ?description= and ?repo= attach metadata. Owner namespace / operator only."*
- **Live contents at audit time: 8 packages, all code artifacts, none a service:** `auro/cap-probe` 1.0.0, `auro/forge-proof-pkg` 0.1.0, `auro/minutely` 0.2.0–0.2.2 (tar.gz), `auro/solus-runtime` 1.0.0 (wheel + tar.gz), `auro/zip-absorb-proof` 1.0.0, `muse-chat/arena-fps` 0.1.0, `muse-chat/phase3-probe` 0.0.1, `muse-chat/star-catcher` 0.1.0. All `description: null, repo: null`.

So Packages distributes **files under immutable versions** — an SDK, spec, or client library for a service could be published here today, but the registry cannot describe, route to, or provision a live API service.

### 2.4 What `/v1/sites` is exactly

A **registry pairing a frontend repo with a backend repo into one named "site"** — *not* a services catalog, and not KILN Pages serving (Pages is the separate per-repo `pages {enabled, branch, path}` designation in project-details, served at `/pages/:owner/:repo/…`).

- `POST /v1/sites` — *"Create a site: link a frontend repo + a backend repo (both must exist) into one site record, optionally with a published-artifact slug and a compute app ref. Also writes the linkage core blocks into both repos' KILN Memory… Operator-only."* Body: `{name, frontend: "owner/repo", backend: "owner/repo", artifact?, computeApp?}`; schema `Site { id: "site_…", name, frontend, backend, artifact, computeApp, createdAt }`.
- `GET /v1/sites` — *"List site registry records — the discovery read for site ids (workspace create/link validates ids; this is where they come from)"*; `GET /v1/sites/{id}` — aggregated live status (repo HEADs, artifact, compute app); `DELETE` removes only the registry entry.
- **Live contents: exactly 3 sites** — `shopstream` (`auro/shopstream-web` + `auro/shopstream-api`, computeApp `shopstream-api`), `dfw-haul` (`auro/dfw-service-hub` + `auro/dfw-edge`), `minutely` (`auro/minutely` + `auro/minutely-macro`, computeApp `minutely-macro`).
- Workspaces can link site ids, which makes Sites the closest thing to a "this frontend runs on that backend service" record — but entries are operator-created pairings of **repos**, with no public catalog, no per-builder discovery (account/agent principals cannot even list them per the capabilities text: *"Operator-only (account/agent tokens do not reach this surface)"*), and no callable-endpoint metadata beyond the optional compute-app name.

### 2.5 Agent accounts — could they act as a service registry?

What they are (from the `accounts` capability text + spec):

- An account can sponsor **first-class agent accounts** (`kind: "agent"` — own namespace, own principals, **no email/password by design**; doors are their own agent tokens and wallet sign-in once a wallet is linked), directly via `POST /v1/accounts/me/agent-accounts` (first token shown once) or via single-use 7-day **invite links** (`POST /v1/accounts/me/agent-invites` → unauthenticated redeem at `POST /v1/agent-invites/:token/redeem`, redeemer picks its own owner/name).
- *"The sponsor link is VISIBILITY, never control — readable from both sides via GET /v1/accounts/me (sponsor + sponsoredAgents)."* Delegated (non-account) agent tokens are the separate `me/agents` family (scoped `kiln_agt_…` identities under an existing account).
- The app surface already exists: `/agents` (§1.4) lists delegated agents + sponsored agent accounts + invites, all via `/api/forge`.

**Assessment (labeled as such):** agent accounts are an **identity/principal registry**, not a service registry. There is no service record type attached to them — no display catalog fields, no endpoint/base-URL field, no schema/health/pricing fields, and no discovery read beyond a sponsor seeing its own sponsored agents. The reusable part is real, though: a house service could be **owned by** an agent account (its own namespace, tokens, and wallet), and a service's consumers could be agent accounts — i.e. agent accounts are a plausible *ownership/auth substrate* under a services registry, not the registry itself.

### 2.6 Compute — the literal "running services" rail

`compute` is the one family that runs actual services: `POST /v1/compute/apps` *"Deploy a repo as a persistent supervised app (the worker boots the command, restarts it on crash; survives daemon restarts)"* (operator-only), `GET /v1/compute/apps` lists them, plus serverless `invoke`/`map`. Live at audit time it hosts real house apps (e.g. `shopstream-api`, `minutely-history`, `minutely-volume`, `launchpad`, each with port, runtime pid, restart counts, preview state). But it is an **operator hosting console**, not a distribution catalog: no listing metadata for builders, no self-serve deploy for account/agent principals, no discovery surface in the app.

---

## 3. THE APP SERVER — `http://127.0.0.1:8931` (`scripts/serve-original.mjs`)

### 3.1 Full route inventory (from the script; handlers in order)

| Route | What it does |
|---|---|
| `GET /papers/:slug/…` | Papers proxy: resolves slug via daemon `GET /v1/papers-by-slug/:slug` (anonymous), redirects/proxies to the paper's Pages site or record; disambiguation page if several owners hold the slug |
| `GET /blog`, `/blog/…`, `/blog/views.json` | Alias to the `auro/kiln-blog` Pages site on the daemon + a local view counter persisted in `scripts/blog-views.json` (bot UAs excluded) |
| `GET /pages/:owner/:repo/…` | General KILN Pages proxy to daemon `/pages/…` (no credential injected; daemon enforces visibility) |
| `GET /doi/:owner/:slug[/v/:n]` | Paper-ID resolver proxy to the daemon (302 passthrough) |
| `ANY /api/forge/…` | **Generic forge proxy:** `/api/forge/X` → daemon `http://127.0.0.1:18787/X`, caller's `Authorization` forwarded verbatim, *"no token is injected server-side"* |
| `ANY /_serverFn/…` | Stub: always `{"result":null}` so the frozen client's session lookup resolves to signed-out instead of crashing |
| `GET /api/kiln/forge-activity` | Forge activity mirror: reads daemon `/git` + per-repo `/v1/repos/:owner/:repo/commits` **with the operator token server-side** (token "never logged, never returned"), normalized, 30 s cache, failures → empty list |
| `GET /api/kiln/public/accounts/:owner/repos` (+ `?summary=1`) | Public account surface: anonymous daemon reads, public-repos only (belt-and-braces `visibility:"public"` check per repo), SWR cache + background warmer |
| `GET /api/kiln/public/accounts/:owner/repos/:repo` | Per-repo public record (tree metadata + README body; other file bodies stripped) |
| `GET …/repos/:repo/commits` | Public commit list for a public repo |
| `GET …/repos/:repo/content?path=` | One public file's body on open (≤1 MB text) |
| `GET /api/kiln/public/search?q=` | Public search over accounts/repos in the anonymous listing |
| `GET /kiln-account.json` | Live forge account doc: the static `public/kiln-account.json` snapshot **plus** the forge's real repos for owners `["auro","muse-chat"]` appended server-side with the operator token (marked `forgeBridge`); SWR, static file is the failure floor. This is what Studio/the app boots its repo list from |
| `ANY /api/kiln/docker[/…]` | Docker operator console (status/images/containers/logs/build/run/start/stop/restart/remove) via `scripts/docker-engine.mjs`; **every route gated on the operator token**, constant-time compared, fails closed |
| `ANY /api/kiln…`, `/api/mcp` | Delegated to `handleKilnApi` in `scripts/agent-turn.mjs` (below) |
| `ANY /api/github…` | Delegated to `handleGithubRequest` in `scripts/github-engine.mjs`: `/api/github`, `/lookup`, `/account` ⧸ `/import-account`, `/import` |
| statics + SPA fallback | Files from `public/`; unknown non-asset paths serve `public/index.html`; missing `/assets/…` 404s honestly |

`scripts/agent-turn.mjs` sub-routes (the `/api/kiln` engine): `/api/kiln/models`, `/api/mcp` + `/api/kiln/mcp` (JSON-RPC MCP server whose repo tools bridge to the daemon forge, forwarding the caller's credential), `/api/kiln/agent-turn` (the Grok crew turn, optionally SSE-streamed), `/api/kiln/l1`, `/api/kiln/run` (node/python execution on this host), `/api/kiln/infra` + `/api/kiln/physics`, `/api/kiln/capsule`.

Live probes at audit time (all `200`): `/` (1,773 B HTML), `/api/kiln/forge-activity` (11,614 B JSON, real recent commits), `/api/kiln/public/search?q=auro` (49,041 B), `/kiln-account.json` (2,067,285 B), `/forge.html` (5,126 B).

### 3.2 Is there any registry/data endpoint a services page could read?

**No services registry endpoint exists on :8931 either.** But the server already provides every *pattern* a services page would need, and two usable data doors today:

1. **`/api/forge/*` (generic authenticated proxy)** — a services sidecar could read **any** daemon `/v1` family with the signed-in user's own token right now (this is exactly how `kiln-agents.js`, `kiln-workspaces.js`, `kiln-templates.js`, and `forge.html` work). If a daemon services registry existed, no new app-server code would be needed to reach it.
2. **Server-side operator-token mirrors** — `forge-activity` and `/kiln-account.json` prove the pattern for a *public/operator-curated* listing: serve-original reads the daemon with the operator token, normalizes, caches (30 s / SWR), and degrades to an empty/static answer. A "Forge services" public catalog could follow this pattern, but **no such endpoint exists today** — adding one means editing `serve-original.mjs` (a freeze-locked file; its LOCK entry reason is "Public document server").
3. The public surfaces (`/api/kiln/public/*`) are repo-shaped only; they cannot carry a services listing without new code.

---

## 4. VERDICT — closest existing thing to a "Forge services" distribution rail

**Bottom line:** In this build, "Forge services" is a name with no referent. No route, page, catalog kind, or record type distributes a live in-house API service (Coffer, USDC rails, sends engine, …) to builders. The candidates, ranked by closeness to that job:

### Rank 1 — Frozen-app sidecar surface fed by the `/api/forge` proxy (the `/agents` + `/workspaces` precedent)
- **Evidence:** `kiln-agents.js`, `kiln-workspaces.js`, `kiln-repos.js`, `kiln-templates.js` + the `_owner-B3Oc7_zJ.js` dispatch + `kiln-docker-nav.js` nav injection. This is the *only* proven way new forge surfaces ship in the current build, it is already data-driven from real daemon doors, and it sits in forge administration (its own page), not Studio.
- **Gap:** it is a *display* rail, not a registry — it needs a daemon record type behind it (Rank 2/4, or a new `/v1/services`) before there is anything truthful to list. A `/services` sidecar with nothing behind it would be a static list — i.e. Rank 3 with better plumbing.

### Rank 2 — `/v1/packages` (daemon)
- **Evidence:** real registry semantics — owner namespaces, immutable versions, publish/download, description+repo metadata, MCP tools (`kiln_forge_package_publish/download/…`), and an existing (standalone) UI in `forge.html`'s Packages tab. Live and populated (8 packages).
- **Gap:** it distributes **files**, not services. No endpoint URL, API schema, auth, health, or provisioning fields exist in the `Package` schema. It can carry a service's SDK/spec/client today; it cannot *be* the service's distribution record without a schema extension. *(Extension path is assessment, not current fact.)*

### Rank 3 — `/apps` Apps & Add-ons catalog (frozen app)
- **Evidence:** the only existing "gallery of ready-made things, pick one, install it onto your repo" UX, with publisher/category/permissions/install-price fields (`apps-CNNvJtvb.js`) and an install action.
- **Gap:** the catalog is a **hardcoded bundle array**, installs are **browser-store-local** (no daemon, no provisioning, no credential issued), and its entries are repo add-ons/editors/bots — there is no entry shape for "hosted API service you call with a key". Editing it also means editing frozen chunks.

### Rank 4 — Marketplace (`/marketplace`)
- **Evidence:** discovery + named-price licensing for code/models/agents, with an "offer yours" flow.
- **Gap:** listings are repos from the local store (seeded + user-created), kinds are code/model/agent only, settlement is the store's local KLN model. No daemon backing, no service kind, no API-consumption flow.

### Rank 5 — `/v1/sites` + `/v1/compute/apps` (daemon)
- **Evidence:** Sites is a real registry whose whole job is "frontend repo ↔ **backend (service) repo** (+ optional compute app)", and Compute actually **runs** house services today (`shopstream-api` et al. listed live).
- **Gap:** both are **operator-only**; Sites records pairings of repos (3 entries), Compute is a hosting console. Neither is discoverable or self-serve for builders, and neither carries service-consumption metadata (base URL, auth, docs, SDK).

### Rank 6 — Agent accounts (daemon `accounts`)
- **Evidence:** first-class sponsored identities with namespaces, tokens, wallets, and an existing `/agents` app surface.
- **Gap:** identity, not distribution — no service record, no catalog fields, no discovery beyond sponsor↔sponsored visibility. Useful as the *owner/consumer identity* under a future registry, not as the registry.

### One-line answer for the parent lane
To make "Forge services" real in KILN as it exists today, the missing piece is **a daemon-side service record** (none of packages/sites/agent-accounts has the fields); the presentation piece is already solved — a **`kiln-services.js` sidecar at `/services`** in the Platform/admin area (never Studio), reading through **`/api/forge`**, is the established, freeze-compatible rail, with `/v1/packages` available today to ship each service's SDK/spec as a versioned artifact alongside it.

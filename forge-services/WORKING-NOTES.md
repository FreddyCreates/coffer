# Forge services + Coffer production pass — working notes (coordinator)

## Coffer production audit (from source, 2026-11-19 evening, read-only)

Strengths (verified in src/handler.ts, src/index.ts, src/trade.ts):
- Versioned /v1 API on one Durable Object (SQLite); state survives deploys.
- Public discovery doc: GET /v1/pricing returns pricing, all 8 wallet types
  with custody truth, the signing boundary, and the trade offer (chains,
  0 platform fee). liveCharging=false (his gate).
- Auth: Bearer API keys stored as SHA-256 hashes; key minting operator-only;
  account isolation on every route; export is owner-only + confirm word +
  audit-logged; envelope encryption for all sealed secrets.
- Errors: one shape {error, code?}; generic 500 (no internals); honest 503
  'upstream unavailable — retry' when keyless RPC rationing exhausts;
  TradeRefusal passes upstream reasons at their own status.
- Rate limits: per-IP 600/min; read 300/min/key; write 60/min/key;
  export 5/min/key; object caps per account (100 wallets, 50 vaults, ...).
- Usage metering per account/month; family purse seam with idempotent draws.
- Audit: hash-chained per-wallet trail; GET /v1/wallets/:id/audit; audit
  export with offline verifier (v2).
- RPC: endpoint LISTS with fallback (RPC_ENDPOINTS for plain reads,
  SCAN_ENDPOINTS x4 for token scans); degraded reads labeled with coverage.
- Trade: Jupiter swap quote/build + DLN bridge quote/build/status per
  wallet, unsigned builds only — the API never signs (v1 boundary).

Gaps (production-grade, from evidence):
1. NO idempotency keys on creates (POST /v1/wallets, /v1/vaults, batch):
   a client retry double-creates. Only the purse seam is idempotent.
2. NO Retry-After / rate-limit headers on 429s or any response.
3. NO request IDs on responses (support correlation).
4. /health is liveness-only ({ok, service}) — no readiness/config signal.
5. Validation errors are a generic 'invalid request' with no field detail
   (deliberate security posture; document, don't loosen).
6. SERVICE ATTACHMENT not first-class (see below).

## Service attachment (architect's design note, 2026-11-19 18:55 CST)

His model: wallets attach to SERVICES, not to programs. Current state:
the only attachment in the schema is `agentIdentity` — "an attribution
stamp accepted on EVERY type" (handler.ts ~L907), required for type=agent,
emitted as `agent_identity` in wallet JSON. No service entity, no
list-services, no wallets-by-service query; console barely names it.

Build plan (stable shapes — the admin app's operator view will read these
from Coffer as the source of truth):
- Wallet JSON gains `service` (the attachment id; same value as the
  long-standing agent_identity stamp; create accepts `service` as an
  alias that writes the stamp). No schema migration, no breaking change.
- GET /v1/services — caller's services: [{service, wallets, by_type}]
- GET /v1/services/:id/wallets — wallets attached to that service.
- GET /v1/wallets?service=<id> filter (if list handler allows cleanly).
- Operator: GET /v1/admin/services — cross-account aggregates
  [{service, wallets, accounts, by_type}]; operator-key gated like
  /v1/admin/overview.
- Console (src/app.html, surgical): Wallets room groups/filters by
  service; service chip strip with counts; wallet detail shows service.
- Docs (src/docs.html): service-attachment section + the new endpoints.
- Battery: extend api.test.ts for all of the above; counts stated.
- Final service-id semantics: align with the service-agent card identity
  once audit B reports (card id vs identity string) — check before coding.

## Flagship flow proof design (his story, 18:51 CST)

Third-party agent (agent-phone service-agent path, its own service
account — NOT the house operator) -> creates wallet via Coffer -> starts
EMPTY (balance read 0) -> address returned for its network (mainnet-beta)
-> funded from an external wallet -> balance shows in Coffer API + the
console -> agent uses it: a balance/token read + one real operation the
type supports (swap/bridge BUILD via Coffer trade, unsigned; or owner
export). Prove agent type + one more (token or operational).
FUNDING CONSTRAINT: Coffer reads MAINNET only (RPC_URL consts are
mainnet endpoints; NETWORK='mainnet-beta'). Devnet funds cannot appear
in a Coffer balance read. The funding leg therefore needs a small
mainnet transfer from a house wallet whose key is on disk, OR it is
reported as the one blocked leg with evidence. Inventory house mainnet
wallets + keys before promising. Amount minimal; signature reported.

## Coordination

- Registration crew (parent's) works at API level only; CHECKPOINT.md
  mtime was still 2026-11-16 at 18:56 CST — re-check before any deploy.
- Coffer deploy recipe: npm run bundle (esbuild) + python3 deploy.py;
  Worker script name stays `pocketnova-wallets`; smoke after deploy.
- Build-lock for the battery if the host is loaded.

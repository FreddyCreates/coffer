// Cloudflare Worker entry for Coffer.
//
//   GET  /            -> landing page
//   GET  /docs        -> developer docs
//   GET  /app         -> customer console (same-origin skin over /v1;
//                        the visitor's API key stays in their browser)
//   GET  /og.png      -> 1200x630 share card
//   GET  /health      -> liveness
//   GET  /.well-known/coffer.json -> public discovery (pricing, types,
//                        signup door, agent door, signing boundary)
//   GET  /.well-known/agent-services.json + /.well-known/agent-card
//                     -> public service-agent catalog + Coffer card
//                        (Lane C standing-desk discovery)
//   GET  /.well-known/mcp.json + /openapi.json + /.well-known/search
//                     -> the generated API documents (Monday-demo
//                        pass, 2026-12-19): the MCP card from the
//                        tool table, the OpenAPI doc from the route
//                        table, the search descriptor
//   /v1/*             -> the wallet + vault API (Durable Object, SQLite);
//                        POST /v1/signup is the public self-serve door
//
// All API state lives in ONE Durable Object ("global") so audit-chain
// appends and rate buckets stay trivially consistent — the relay's
// pattern. Auth, admission, and flood guards live in handler.ts.
import { handleApi, initSchema, sweepExpiredBurners, sweepOneShotBurns, sweepServiceKeys, sweepDepositsRoundRobin, sweepRecoveryBindings, sweepWalletStateRoundRobin, sweepEscrowExpiries, sweepAutoSweeps, processTriggerRetries, cofferDiscovery, pricingPayload, mcpServerCard, LIMITS, RELAY_URL, type ApiRequest, type HandlerContext, type SqlExec } from './handler.js';
import { openApiDocument, searchDescriptor } from './openapi.js';
import LANDING from './landing.html';
import DOCS from './docs.html';
import CTT from './ctt.html';
import CTT_WHITEPAPER from './ctt-whitepaper.txt';
import CTT_TOKEN_JSON from './ctt-token.json';
import KEYS_REGISTER from './keys-register.html';
import LLMS_TXT from './llms.txt';
import COFFER_CLI from './coffer-cli.txt';
import COFFER_KIT from './coffer-kit.txt';
import APP from './app.html';
import WIDGET from './widget.html';
import WIDGET_PROVIDER from './widget-provider.txt';
import DASHBOARD from './dashboard.html';
import OG_PNG from './og.png';
import IMG_HERO_VAULT_WIDE from './img/hero-vault-wide.png';
import IMG_PLATE_PAY from './img/plate-pay.png';
import IMG_PLATE_RAILS from './img/plate-rails.png';
import IMG_PLATE_DEEP from './img/plate-deep.png';
import IMG_PLATE_ESCROW from './img/plate-escrow.png';
import IMG_COIN_OPERATIONAL from './img/coin-operational.png';
import IMG_COIN_TOKEN from './img/coin-token.png';
import IMG_COIN_AGENT from './img/coin-agent.png';
import IMG_COIN_WATCH from './img/coin-watch.png';
import IMG_COIN_HD from './img/coin-hd.png';
import IMG_COIN_EVM from './img/coin-evm.png';
import IMG_COIN_MULTISIG from './img/coin-multisig.png';
import IMG_COIN_NESTED from './img/coin-nested.png';
import IMG_COIN_PRODUCTION from './img/coin-production.png';
import IMG_COIN_BURNER from './img/coin-burner.png';
import IMG_COIN_PRIVATE from './img/coin-private.png';
import IMG_COIN_FEE_SPONSOR from './img/coin-fee-sponsor.png';
import IMG_COIN_PAY from './img/coin-pay.png';
import IMG_COIN_MANDATE from './img/coin-mandate.png';
import IMG_CTT_LOGO from './img/ctt-logo.png';
import IMG_CTT_STICKER_FIXED from './img/ctt-sticker-fixed.png';
import IMG_CTT_STICKER_TEST from './img/ctt-sticker-test.png';
import IMG_CTT_STICKER_RAILS from './img/ctt-sticker-rails.png';
import IMG_CTT_WORDMARK from './img/ctt-wordmark.png';
import IMG_SOLSEND_LOGO from './img/solsend-logo.png';
import IMG_SOLSEND_LOGO_512 from './img/solsend-logo-512.png';
import IMG_SOLSEND_STICKER_FIXED from './img/solsend-sticker-fixed.png';
import IMG_SOLSEND_STICKER_RAILS from './img/solsend-sticker-rails.png';
import IMG_SOLSEND_STICKER_REVOKED from './img/solsend-sticker-revoked.png';
import IMG_SOLSEND_WORDMARK from './img/solsend-wordmark.png';
import IMG_SOLPQ_LOGO from './img/solpq-logo.png';
import IMG_SOLPQ_LOGO_512 from './img/solpq-logo-512.png';
import IMG_SOLPQ_STICKER_FIXED from './img/solpq-sticker-fixed.png';
import IMG_SOLPQ_STICKER_PQ from './img/solpq-sticker-pq.png';
import IMG_SOLPQ_STICKER_REVOKED from './img/solpq-sticker-revoked.png';
import IMG_SOLPQ_WORDMARK from './img/solpq-wordmark.png';
import IMG_ARIES_LOGO from './img/aries-logo.png';
import IMG_ARIES_LOGO_512 from './img/aries-logo-512.png';
import IMG_ARIES_STICKER_FIXED from './img/aries-sticker-fixed.png';
import IMG_ARIES_STICKER_CONFIDENTIAL from './img/aries-sticker-confidential.png';
import IMG_ARIES_STICKER_REVOKED from './img/aries-sticker-revoked.png';
import IMG_ARIES_WORDMARK from './img/aries-wordmark.png';
import AGENT_SERVICES from './agent-services.json';
import AGENT_CARD from './agent-card.json';
import { flowsManifest } from './flows.js';

interface Env {
  WALLETS: DurableObjectNamespace;
  WALLETS_MASTER_KEY?: string;
  WALLETS_OPERATOR_KEY?: string;
  /** Family-purse shared secret (same value as the relay's
   *  PURSE_LINK_SECRET). Optional at the door level: without it the
   *  purse seam is simply unconfigured — link routes refuse with a
   *  retryable 503 and no account can be linked, so the draw gate
   *  can never arm. Unlinked traffic is unaffected either way. */
  COFFER_PURSE_SECRET?: string;
  /** House chain-relay RPC URLs (secret bindings; the URL carries
   *  the relay's auth token in its path). Optional at the door
   *  level — and, since READS-IN-COFFER (2026-12-08), only a
   *  last-resort extra for the read layer: Coffer's own public
   *  endpoint rotation is the read path, with or without these. */
  COFFER_RPC_DEVNET_URL?: string;
  COFFER_RPC_MAINNET_URL?: string;
  /** Solscan API key for the second-witness cross-checks
   *  (Solscan integration, 2026-12-09). Optional at the door
   *  level: without it the witness reports not_configured by
   *  name and no cross-check is claimed — the explorer deep
   *  links and signature-complete receipts need no key. Staged
   *  from ~/.pocketnova-wallets/solscan.key at deploy time when
   *  that file exists; never invented by the deploy. */
  COFFER_SOLSCAN_API_KEY?: string;
  COFFER_MATH_ENGINE_URL?: string;
  /** House account id (plain binding, house admin screen
   *  2026-12-23): the account_id of the house account, staged by
   *  deploy.py from ~/.pocketnova-wallets/house-account.json (the
   *  id field only — the account key never leaves that file). The
   *  house registry (GET /v1/admin/house-wallets) treats this
   *  account as house, labeled 'staged', until the operator marks
   *  the row itself via POST /v1/admin/house. Optional: without it
   *  only in-data marks count. Not a secret — the id already
   *  appears in audit records — but it is served only by the
   *  operator registry. */
  COFFER_HOUSE_ACCOUNT_ID?: string;
  /** Dedicated devnet RPC endpoint URL (Monday-demo pass,
   *  2026-12-19). Optional at the door level: staged by deploy.py
   *  from ~/.pocketnova-wallets/devnet-rpc.key (0600, operator-
   *  staged) when that file exists; when staged it HEADS the
   *  devnet read rotation ahead of the public endpoints, still
   *  health-scored like any pool member. Absent → the public
   *  rotation alone carries devnet reads. The URL is a secret
   *  (it may carry a provider API key) — never a response value,
   *  never logged beyond its host. */
  COFFER_RPC_DEVNET_DEDICATED_URL?: string;
  /** Deployed Coffer Winternitz vault program id (deep wallets,
   *  2026-12-19). Optional at the door level: without it the
   *  deep vault doors refuse 503 DEEP_VAULT_NOT_DEPLOYED — a
   *  deployment is a state, never a claim. The program source
   *  ships in this repo under program/ (a port of
   *  blueshift-gg/solana-winternitz-vault to solana-winternitz
   *  0.4.0). */
  COFFER_WOTS_VAULT_PROGRAM_ID?: string;
  /** Fiat on-ramp URL template (plain binding; {address} and
   *  {network} placeholders). Absent = the fiat door answers
   *  503 ONRAMP_NOT_CONFIGURED, labeled in plain sight. */
  COFFER_ONRAMP_URL_TEMPLATE?: string;
  /** Coffer Compute door (URL + key). Optional at the door level:
   *  without them live compute refuses by name
   *  (COMPUTE_DOOR_NOT_CONFIGURED) and sandbox compute is unaffected. */
  COFFER_COMPUTE_DOOR_URL?: string;
  COFFER_COMPUTE_DOOR_KEY?: string;
  /** Agent service key for the in-Coffer agent's claim door
   *  (Lane E). Optional at the door level: without it the agent
   *  doors answer 503 'agent door not configured' and no task can
   *  be claimed — the inbox stays readable by owners, undrainable
   *  by anyone else. */
  WALLETS_AGENT_KEY?: string;
  /** Our OpenRouter key for the model gateway (Lane H). Optional
   *  at the door level: without it the gateway door answers a
   *  named 503 'model gateway not configured' and forwards
   *  nothing — never an open relay. */
  WALLETS_OPENROUTER_KEY?: string;
  /** Coffer Keys Cloudflare bindings (2026-12-04): the mint
   *  adapter's bootstrap master (API Tokens Write and nothing
   *  else) and the delivery token (Workers Scripts Write) used to
   *  assert values into bound destination Workers. Both optional
   *  at the door level, read-only in deploy.py from 0600 files the
   *  operator stages: absent file → binding omitted → the doors
   *  refuse by name (not_issued / DELIVERY_NOT_CONFIGURED) instead
   *  of faking a mint or a delivery. */
  COFFER_CF_MASTER_TOKEN?: string;
  COFFER_CF_DELIVERY_TOKEN?: string;
  /** Agent-pay (x402) door bindings. All optional at the door
   *  level: until facilitator + payTo + price + asset + network
   *  are all staged, the door reports not_live at
   *  GET /v1/agent-pay/terms and refuses by name
   *  (AGENTPAY_NOT_CONFIGURED) — nothing is charged. The
   *  facilitator auth value is the full Authorization header
   *  value for the facilitator (e.g. a Coinbase CDP bearer JWT
   *  minted by the secure setup, or the Sendapay facilitator's
   *  credential): a secret, never returned by any door. The
   *  price is the owner's per-request price for outside agents,
   *  in raw base units; the daily cap is per account per UTC
   *  day (absent = the built-in default of 100, labeled as a
   *  default in the terms). */
  COFFER_AGENTPAY_FACILITATOR_URL?: string;
  COFFER_AGENTPAY_FACILITATOR_AUTH?: string;
  COFFER_AGENTPAY_FACILITATOR_LABEL?: string;
  COFFER_AGENTPAY_PAYTO?: string;
  COFFER_AGENTPAY_PRICE_RAW?: string;
  COFFER_AGENTPAY_ASSET?: string;
  COFFER_AGENTPAY_NETWORK?: string;
  COFFER_AGENTPAY_DAILY_CAP?: string;
}

interface DurableObjectState {
  storage: { sql: SqlExec };
}

interface DurableObjectNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

const BASELINE_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The wallet widget surface (/widget) is the ONE page built to be
 *  framed — by this origin and by the Coffer extension shells. Its
 *  CSP keeps everything else as tight as PAGE_CSP (inline code,
 *  same-origin API only) and opens frame-ancestors to exactly the
 *  two framers the widget pattern needs. */
const WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self' chrome-extension: moz-extension:";

/** The landing page's showcase art, by route (see the /img/ door in
 *  the fetch handler). Keys are exact pathnames; anything else under
 *  /img/ falls through to the normal not-found path. */
const LANDING_IMG: Record<string, Uint8Array> = {
  '/img/hero-vault-wide.png': IMG_HERO_VAULT_WIDE,
  '/img/plate-pay.png': IMG_PLATE_PAY,
  '/img/plate-rails.png': IMG_PLATE_RAILS,
  '/img/plate-deep.png': IMG_PLATE_DEEP,
  '/img/plate-escrow.png': IMG_PLATE_ESCROW,
  '/img/coin-operational.png': IMG_COIN_OPERATIONAL,
  '/img/coin-token.png': IMG_COIN_TOKEN,
  '/img/coin-agent.png': IMG_COIN_AGENT,
  '/img/coin-watch.png': IMG_COIN_WATCH,
  '/img/coin-hd.png': IMG_COIN_HD,
  '/img/coin-evm.png': IMG_COIN_EVM,
  '/img/coin-multisig.png': IMG_COIN_MULTISIG,
  '/img/coin-nested.png': IMG_COIN_NESTED,
  '/img/coin-production.png': IMG_COIN_PRODUCTION,
  '/img/coin-burner.png': IMG_COIN_BURNER,
  '/img/coin-private.png': IMG_COIN_PRIVATE,
  '/img/coin-fee-sponsor.png': IMG_COIN_FEE_SPONSOR,
  '/img/coin-pay.png': IMG_COIN_PAY,
  '/img/coin-mandate.png': IMG_COIN_MANDATE,
  '/img/ctt-logo.png': IMG_CTT_LOGO,
  '/img/ctt-sticker-fixed.png': IMG_CTT_STICKER_FIXED,
  '/img/ctt-sticker-test.png': IMG_CTT_STICKER_TEST,
  '/img/ctt-sticker-rails.png': IMG_CTT_STICKER_RAILS,
  '/img/ctt-wordmark.png': IMG_CTT_WORDMARK,
  '/img/solsend-logo.png': IMG_SOLSEND_LOGO,
  '/img/solsend-logo-512.png': IMG_SOLSEND_LOGO_512,
  '/img/solsend-sticker-fixed.png': IMG_SOLSEND_STICKER_FIXED,
  '/img/solsend-sticker-rails.png': IMG_SOLSEND_STICKER_RAILS,
  '/img/solsend-sticker-revoked.png': IMG_SOLSEND_STICKER_REVOKED,
  '/img/solsend-wordmark.png': IMG_SOLSEND_WORDMARK,
  '/img/solpq-logo.png': IMG_SOLPQ_LOGO,
  '/img/solpq-logo-512.png': IMG_SOLPQ_LOGO_512,
  '/img/solpq-sticker-fixed.png': IMG_SOLPQ_STICKER_FIXED,
  '/img/solpq-sticker-pq.png': IMG_SOLPQ_STICKER_PQ,
  '/img/solpq-sticker-revoked.png': IMG_SOLPQ_STICKER_REVOKED,
  '/img/solpq-wordmark.png': IMG_SOLPQ_WORDMARK,
  '/img/aries-logo.png': IMG_ARIES_LOGO,
  '/img/aries-logo-512.png': IMG_ARIES_LOGO_512,
  '/img/aries-sticker-fixed.png': IMG_ARIES_STICKER_FIXED,
  '/img/aries-sticker-confidential.png': IMG_ARIES_STICKER_CONFIDENTIAL,
  '/img/aries-sticker-revoked.png': IMG_ARIES_STICKER_REVOKED,
  '/img/aries-wordmark.png': IMG_ARIES_WORDMARK,
};

function jsonResponse(status: number, value: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...BASELINE_HEADERS, ...extra },
  });
}

/** Every API response carries a request id (support correlation).
 *  CORS (agent-readiness pass, 2026-11-26): the public read doors
 *  (/health, GET /v1/pricing, the .well-known files, /llms.txt, the
 *  CLI/kit downloads) are CORS-open, and so is the whole /v1 API —
 *  authentication there is a Bearer key, never an ambient cookie, so
 *  a cross-origin allowance grants nothing the key itself does not:
 *  a browser-based agent can call the API exactly like a plain-HTTP
 *  one. No credentialed CORS is ever granted (no
 *  access-control-allow-credentials, origin is always '*'). */
function withApiHeaders(res: Response, cors: boolean): Response {
  const headers = new Headers(res.headers);
  headers.set('x-request-id', crypto.randomUUID());
  if (cors) headers.set('access-control-allow-origin', '*');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function pageResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP, ...BASELINE_HEADERS },
  });
}

function widgetResponse(html: string): Response {
  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': WIDGET_CSP, ...BASELINE_HEADERS },
  });
}

export class WalletsStore {
  private readonly ctx: HandlerContext;
  private readonly schemaError: string | null;

  constructor(state: DurableObjectState, env: Env) {
    // Schema init must never brick the door unnamed (2026-12-26): a
    // throw here used to leave ctx unassigned, so every /v1/* fetch
    // died as a bare runtime 500 with no body — production's signup
    // door sat dead and undiagnosable from outside. Capture the
    // failure, build the context anyway, and let fetch answer a
    // named 503 that carries the exact error until a fixed deploy
    // lands.
    let schemaError: string | null = null;
    try {
      initSchema(state.storage.sql);
    } catch (e) {
      schemaError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      console.error('coffer schema init failed:', e instanceof Error ? (e.stack ?? schemaError) : String(e));
    }
    this.schemaError = schemaError;
    this.ctx = {
      sql: state.storage.sql,
      masterSecret: env.WALLETS_MASTER_KEY ?? '',
      operatorKey: env.WALLETS_OPERATOR_KEY ?? '',
      // The global fetch MUST stay bound to the global scope: passing the
      // bare `fetch` reference and calling it as ctx.fetchFn(...) throws
      // "Illegal invocation" in Workers (Node's fetch ignores `this`,
      // which is why the test battery cannot see this). The arrow wrapper
      // calls fetch as a global, every time.
      fetchFn: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init),
      dekCache: new Map(),
      purseSecret: env.COFFER_PURSE_SECRET ?? '',
      relayUrl: RELAY_URL,
      rpcDevnetUrl: env.COFFER_RPC_DEVNET_URL ?? '',
      rpcMainnetUrl: env.COFFER_RPC_MAINNET_URL ?? '',
      rpcDevnetDedicatedUrl: env.COFFER_RPC_DEVNET_DEDICATED_URL ?? '',
      solscanApiKey: env.COFFER_SOLSCAN_API_KEY ?? '',
      mathEngineUrl: env.COFFER_MATH_ENGINE_URL ?? '',
      houseAccountId: env.COFFER_HOUSE_ACCOUNT_ID ?? '',
      winternitzProgramId: env.COFFER_WOTS_VAULT_PROGRAM_ID ?? '',
      onrampUrlTemplate: env.COFFER_ONRAMP_URL_TEMPLATE ?? null,
      agentKey: env.WALLETS_AGENT_KEY ?? '',
      openRouterKey: env.WALLETS_OPENROUTER_KEY ?? '',
      computeDoorUrl: env.COFFER_COMPUTE_DOOR_URL ?? '',
      computeDoorKey: env.COFFER_COMPUTE_DOOR_KEY ?? '',
      cfMasterToken: env.COFFER_CF_MASTER_TOKEN ?? '',
      cfDeliveryToken: env.COFFER_CF_DELIVERY_TOKEN ?? '',
      agentPayFacilitatorUrl: env.COFFER_AGENTPAY_FACILITATOR_URL ?? '',
      agentPayFacilitatorAuth: env.COFFER_AGENTPAY_FACILITATOR_AUTH ?? '',
      agentPayFacilitatorLabel: env.COFFER_AGENTPAY_FACILITATOR_LABEL ?? '',
      agentPayTo: env.COFFER_AGENTPAY_PAYTO ?? '',
      agentPayPriceRaw: env.COFFER_AGENTPAY_PRICE_RAW ?? '',
      agentPayAsset: env.COFFER_AGENTPAY_ASSET ?? '',
      agentPayNetwork: env.COFFER_AGENTPAY_NETWORK ?? '',
      agentPayDailyCap: (() => {
        const n = Number(env.COFFER_AGENTPAY_DAILY_CAP);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
      })(),
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (this.schemaError) {
      return jsonResponse(503, {
        error: 'coffer storage failed to initialize — no door can serve until the schema failure is repaired',
        code: 'SCHEMA_INIT_FAILED',
        detail: this.schemaError,
        hint: 'This is a named production fault, not a client error. The detail field carries the exact storage error.',
      });
    }
    // Internal sweep entry — reachable ONLY from this Worker's own
    // scheduled handler below: the default fetch forwards nothing
    // but /v1/* to the Durable Object, so no outside request can
    // ever land here. Runs the same burner-expiry sweep handleApi
    // runs lazily, on the cron's schedule.
    if (url.pathname === '/__sweep') {
      // Each sweep is isolated: the pre-isolation shape ran them
      // in sequence in this one fetch, so a throw in any of them
      // (a provider call in the keys sweep, an RPC stall in the
      // deposit pass) silently starved every sweep behind it for
      // that minute — and if the failure was persistent, every
      // minute. A failed sweep now reports itself in `errors`
      // and the others still run.
      const run = async <T,>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> => {
        try { return { ok: true, value: await fn() }; }
        catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
      };
      const swept = await run(() => sweepExpiredBurners(this.ctx, Date.now()));
      // Private-transfer slate (2026-12-24): the one-shot sweep —
      // burner-v2 expiries, money-burner expiries, and
      // burn_pending retries for both, on the v1 cadence.
      const oneShotBurned = await run(() => sweepOneShotBurns(this.ctx, Date.now()));
      // Coffer Keys scheduled half: expiry/rotation WITH provider
      // actions (Cloudflare revocation, automatic mint rotation) —
      // the lazy in-request sweep deliberately does bookkeeping
      // only, so reads never hang on a provider call.
      const keysSwept = await run(() => sweepServiceKeys(this.ctx, Date.now(), true));
      // Deposit detection (production-wallets Phase 4): the
      // round-robin pass over the least-recently-checked wallets.
      const depositsDetected = await run(() => sweepDepositsRoundRobin(this.ctx, Date.now()));
      // Never-lose-a-wallet: the standing recovery pass — engine
      // bindings for any account still bare, recovery stamps
      // reconciled onto any wallet record missing them.
      const recoveryBound = await run(() => sweepRecoveryBindings(this.ctx, Date.now()));
      // State sync (2026-12-09): the standing refresh of every
      // Solana wallet's maintained chain state — balances,
      // classification, slot — that the read doors answer from.
      // Per-wallet failures are recorded on the wallets' own
      // state rows by the sync itself; the leg reports its count.
      const stateSynced = await run(() => sweepWalletStateRoundRobin(this.ctx, Date.now()));
      // Utility expansion (2026-12-19): escrow expiries settle and
      // sweep rules execute AFTER the state sync above, so both
      // read the freshest kept state this cycle produced.
      const escrowSettled = await run(() => sweepEscrowExpiries(this.ctx, Date.now()));
      const autoSwept = await run(() => sweepAutoSweeps(this.ctx, Date.now()));
      // Agent triggers (2026-12-24): the scheduled retry pass —
      // due signed-delivery retries get their next attempt here.
      // CRON-ONLY since the 2026-12-24 prologue fix: handleApi
      // no longer runs a lazy retry pass (network work does not
      // ride product requests); the guarantee is the durable
      // delivery record plus this pass.
      const triggerRetries = await run(() => processTriggerRetries(this.ctx, Date.now(), 25));
      return jsonResponse(200, {
        ok: swept.ok && oneShotBurned.ok && keysSwept.ok && depositsDetected.ok && recoveryBound.ok && stateSynced.ok && escrowSettled.ok && autoSwept.ok && triggerRetries.ok,
        swept: swept.ok ? swept.value : null,
        one_shot_burned: oneShotBurned.ok ? oneShotBurned.value : null,
        keys_swept: keysSwept.ok ? keysSwept.value : null,
        deposits_detected: depositsDetected.ok ? depositsDetected.value : null,
        recovery_bound: recoveryBound.ok ? recoveryBound.value : null,
        state_synced: stateSynced.ok ? stateSynced.value : null,
        escrow_settled: escrowSettled.ok ? escrowSettled.value : null,
        auto_swept: autoSwept.ok ? autoSwept.value : null,
        trigger_retries: triggerRetries.ok ? triggerRetries.value : null,
        errors: {
          ...(swept.ok ? {} : { burners: swept.error }),
          ...(oneShotBurned.ok ? {} : { one_shot: oneShotBurned.error }),
          ...(keysSwept.ok ? {} : { keys: keysSwept.error }),
          ...(depositsDetected.ok ? {} : { deposits: depositsDetected.error }),
          ...(recoveryBound.ok ? {} : { recovery: recoveryBound.error }),
          ...(stateSynced.ok ? {} : { state: stateSynced.error }),
          ...(escrowSettled.ok ? {} : { escrow: escrowSettled.error }),
          ...(autoSwept.ok ? {} : { auto_sweep: autoSwept.error }),
          ...(triggerRetries.ok ? {} : { trigger_retries: triggerRetries.error }),
        },
      });
    }
    const segments = url.pathname.split('/').filter((s) => s !== '').slice(1).map((s) => {
      try { return decodeURIComponent(s); } catch { return s; }
    });
    let body: unknown = null;
    if (request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH' || request.method === 'DELETE') {
      const text = await request.text();
      if (new TextEncoder().encode(text).length > LIMITS.maxBodyBytes) {
        return jsonResponse(413, { error: 'request too large', code: 'BODY_TOO_LARGE', hint: `Request bodies are capped at ${LIMITS.maxBodyBytes} bytes. Split the call or shrink the payload.` });
      }
      if (text.trim() !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          return jsonResponse(400, { error: 'request body is not valid JSON', code: 'INVALID_JSON', hint: 'Send a JSON body with content-type: application/json — form-encoded and raw-text bodies are not parsed. See /docs for this route\'s body shape.' });
        }
      }
    }
    const auth = request.headers.get('authorization') ?? '';
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams) query[k] = v;
    const req: ApiRequest = {
      method: request.method,
      segments,
      body,
      bearer: auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : null,
      ip: request.headers.get('cf-connecting-ip') ?? 'unknown',
      query,
      idempotencyKey: request.headers.get('idempotency-key'),
      paymentHeader: request.headers.get('x-payment'),
    };
    const res = await handleApi(this.ctx, req);
    // Raw binary answers (card PNGs): serve the bytes as-is; `value`
    // stays the JSON summary for callers that speak JSON (MCP).
    if (res.rawBody) {
      return new Response(res.rawBody as BodyInit, {
        status: res.status,
        headers: { 'content-type': res.contentType ?? 'application/octet-stream', ...BASELINE_HEADERS, ...(res.headers ?? {}) },
      });
    }
    return jsonResponse(res.status, res.value, res.headers ?? {});
  }
}

interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  /** Cron path (trigger attached by deploy.py): burner wallets are
   *  ephemeral by contract, so the sweep that tombstones them at
   *  expiry runs on schedule, not only when traffic happens by. */
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const stub = env.WALLETS.get(env.WALLETS.idFromName('global'));
    ctx.waitUntil(stub.fetch(new Request('https://coffer.internal/__sweep')));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' || url.pathname === '') return pageResponse(LANDING);
    if (url.pathname === '/docs') return pageResponse(DOCS);
    // The CTT page + white paper (2026-12-23): Coffer Test Token is
    // live on mainnet (mint 59SabnD3…AuW6R, fixed supply, authorities
    // revoked) — its public record lives here, with the white paper
    // served as plain text in the llms.txt pattern.
    if (url.pathname === '/ctt' || url.pathname === '/ctt/') return pageResponse(CTT);
    if (url.pathname === '/ctt/whitepaper.txt') {
      return new Response(CTT_WHITEPAPER, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    // CTT's canonical off-chain identity (2026-12-23): the mint
    // carries no on-chain metadata and none can ever be created
    // (mint authority revoked at creation), so this JSON — the
    // Metaplex off-chain shape, served from the token's own home —
    // is its identity of record for registries, lists and agents.
    if (url.pathname === '/ctt/token.json') {
      return new Response(JSON.stringify(CTT_TOKEN_JSON), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    // Agent-readiness doors (2026-11-26): the plain-text machine index
    // and the downloadable agent tooling — one file each, no install.
    if (url.pathname === '/llms.txt') {
      return new Response(LLMS_TXT, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/cli/coffer.mjs') {
      return new Response(COFFER_CLI, { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/kit/coffer.mjs') {
      return new Response(COFFER_KIT, { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    // The console ships under the same PAGE_CSP as the other pages:
    // its code is inline and same-origin, and connect-src 'self' is
    // exactly the API it drives — no CSP extension was needed.
    if (url.pathname === '/app' || url.pathname === '/app/') return pageResponse(APP);
    // The wallet widget (production-wallets Phase 6): the canonical
    // provider script any site embeds, and the approval surface it
    // opens. The provider is public JavaScript — CORS-open, short
    // cache, versioned with the app. The surface ships under
    // WIDGET_CSP (frame-ancestors: own origin + extension origins).
    if (url.pathname === '/widget/coffer-provider.js') {
      return new Response(WIDGET_PROVIDER, { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/widget' || url.pathname === '/widget/') return widgetResponse(WIDGET);
    // The Coffer Keys registration page (2026-12-04): the secure
    // entry's form. It holds nothing — the pasted key lives in the
    // form until submit, is sent once to POST /v1/keys/register,
    // and the field is wiped whatever the answer. Same PAGE_CSP as
    // the console; connect-src 'self' is exactly the door it calls.
    if (url.pathname === '/keys-register' || url.pathname === '/keys-register/') return pageResponse(KEYS_REGISTER);
    if (url.pathname === '/dashboard' || url.pathname === '/dashboard/') return pageResponse(DASHBOARD);
    if (url.pathname === '/og.png' || url.pathname === '/og-banner.png') {
      return new Response(OG_PNG as BodyInit, {
        status: 200,
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', ...BASELINE_HEADERS },
      });
    }
    // Landing showcase art (2026-12-12): the engraved gold-on-ink
    // medallion set + hero plate the landing page displays, served
    // same-origin in the /og.png pattern (bundled binary, public
    // cache). One consistent art set: every wallet type a coin in
    // the vault.
    if (url.pathname.startsWith('/img/')) {
      const bytes = LANDING_IMG[url.pathname];
      if (bytes) {
        return new Response(bytes as BodyInit, {
          status: 200,
          headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', ...BASELINE_HEADERS },
        });
      }
    }
    // Public service-agent catalog + the Coffer service-agent card
    // (Lane C): static signed discovery documents, generated from the
    // standing desk identity. CORS-open, short cache, no secrets.
    if (url.pathname === '/.well-known/agent-services.json') {
      return new Response(JSON.stringify(AGENT_SERVICES), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/.well-known/agent-card') {
      return new Response(JSON.stringify(AGENT_CARD), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    // The logistics flows manifest (2026-11-26): static discovery
    // built from the same flows.ts registry the engine runs, so the
    // manifest an agent reads is the manifest that executes.
    if (url.pathname === '/.well-known/coffer-flows.json') {
      return new Response(JSON.stringify(flowsManifest()), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    // The generated API documents (Monday-demo pass, 2026-12-19 —
    // the note's missing-doors item): the MCP server card,
    // generated from the MCP_TOOLS table the MCP door serves; the
    // OpenAPI document, generated from the REST route table the
    // battery pins against the dispatch source; and the search
    // descriptor, naming Coffer's real account-scoped search
    // doors (previously this path fell through to the DO's JSON
    // 404 — the note's "timeout + empty" does not match this
    // build's edge; the door now exists and answers immediately).
    // All three are pure functions of module tables — no DO hop,
    // no chain read — so they answer at the edge, fast, CORS-open
    // like the other discovery doors.
    if (url.pathname === '/.well-known/mcp.json') {
      return new Response(JSON.stringify(mcpServerCard()), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/openapi.json') {
      return new Response(JSON.stringify(openApiDocument()), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/.well-known/search') {
      // With ?q= the descriptor becomes the search itself
      // (discoverability pass, 2026-12-24): launches are
      // public records, so the query forwards to the DO's
      // public launch search (GET /v1/search) — name, symbol,
      // or mint, no key. Without ?q= the static descriptor
      // answers at the edge as before.
      const q = url.searchParams.get('q');
      if (q !== null && request.method === 'GET') {
        const inner = new URL(url.toString());
        inner.pathname = '/v1/search';
        const stub = env.WALLETS.get(env.WALLETS.idFromName('global'));
        const res = await stub.fetch(new Request(inner.toString(), { method: 'GET', headers: request.headers }));
        return withApiHeaders(res, true);
      }
      return new Response(JSON.stringify(searchDescriptor()), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*', ...BASELINE_HEADERS } });
    }
    if (url.pathname === '/health') return withApiHeaders(jsonResponse(200, { ok: true, service: 'coffer' }), true);
    // Public discovery: the machine-readable self-description
    // (service, pricing, wallet types, the public signup door, the
    // agent door, the signing boundary). Built from the handler's
    // one cofferDiscovery() object so it cannot drift from config.
    // CORS-open like /health and /v1/pricing — it carries no secrets.
    // The conventional agent door (2026-11-27, agent-first-class
    // pass): many agents look for /agent.json first (the KILN
    // convention). It serves the agent-facing slice of the same
    // cofferDiscovery() object — signup, the account return path,
    // the kit — so the door an agent finds cannot drift from the
    // truth the API keeps. CORS-open like the other discovery doors.
    if (url.pathname === '/agent.json') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, OPTIONS',
            'access-control-max-age': '86400',
            ...BASELINE_HEADERS,
          },
        });
      }
      const d = cofferDiscovery();
      return withApiHeaders(jsonResponse(200, {
        name: 'Coffer',
        description: d.tagline,
        url: 'https://coffer.pocketnova.app',
        discovery: 'https://coffer.pocketnova.app/.well-known/coffer.json',
        docs: 'https://coffer.pocketnova.app/docs',
        llms_txt: 'https://coffer.pocketnova.app/llms.txt',
        signup: d.signup,
        account: d.account,
        services_catalog: d.services_catalog,
        cards: d.cards,
        agent_kit: d.agent_kit,
        widget: d.widget,
        payments: d.payments,
        pricing: d.pricing,
        signing_boundary: 'Coffer signs inside Coffer, under each wallet\u2019s policy \u2014 keys never leave Coffer and are never sent to another service. Unsigned builds remain available; export remains the owner\u2019s own-signing path.',
      }), true);
    }
    if (url.pathname === '/.well-known/coffer.json') {
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, OPTIONS',
            'access-control-max-age': '86400',
            ...BASELINE_HEADERS,
          },
        });
      }
      return withApiHeaders(jsonResponse(200, cofferDiscovery()), true);
    }
    // GET /v1/pricing answers AT THE EDGE (2026-12-22 pricing-hang
    // run-down): the payload is module constants only (the one
    // pricingPayload builder in handler.ts), so it never enters the
    // Durable Object — on the Dec-9 live build the DO's pre-dispatch
    // burner settle (live chain reads, 20s deadline per unsettled
    // burner) sat in front of this door and hung it while /health
    // answered. CORS-open like /health and the discovery doors; it
    // carries no secrets. handleApi serves the same builder for the
    // in-process callers (battery, sandbox harness).
    if (url.pathname === '/v1/pricing' && request.method === 'GET') {
      return withApiHeaders(jsonResponse(200, pricingPayload(env.WALLETS_OPENROUTER_KEY ?? '')), true);
    }
    if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) {
      if (!env.WALLETS_MASTER_KEY || !env.WALLETS_OPERATOR_KEY) {
        // The error-model guarantee reaches the edge too
        // (Monday-demo pass): every error body carries code+hint.
        return jsonResponse(500, { error: 'internal error', code: 'INTERNAL', hint: 'The service is misconfigured at the door (a required binding is absent). This is Coffer-side; no caller action fixes it.' });
      }
      // CORS preflight for the whole API (agent-readiness pass,
      // 2026-11-26): answered at the edge, never forwarded to the
      // Durable Object (which would auth-refuse it). Auth is a Bearer
      // key, so this grants nothing ambient.
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
            'access-control-allow-headers': 'authorization, content-type, idempotency-key',
            'access-control-max-age': '86400',
            ...BASELINE_HEADERS,
          },
        });
      }
      const stub = env.WALLETS.get(env.WALLETS.idFromName('global'));
      const res = await stub.fetch(request);
      return withApiHeaders(res, true);
    }
    return jsonResponse(404, { error: 'not found', code: 'NOT_FOUND', hint: 'This path is not a Coffer route. Start at GET /v1/pricing or /.well-known/coffer.json; the full reference is at /docs and the machine index at /llms.txt.' });
  },
};

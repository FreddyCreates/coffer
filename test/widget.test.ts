// The wallet widget (production-wallets Phase 6): connection
// grants are the only state the widget creates — master-only,
// Solana secret wallets only, revocable, and every grant act
// (connect, use-after-revoke refusal, widget refusal, disconnect)
// lands on the hash-chained audit trail. The provider + surface
// are static canonical files: the provider registers through
// the Wallet Standard, exposes window.coffer, and never
// impersonates Phantom. message_base64 signs exact bytes (the
// Wallet Standard signMessage shape).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { verifyEd25519, base58Decode, b64 } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; id?: unknown } | Array<{ method: string; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  const resultFor = (method: string): unknown => {
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: 0 };
      case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      default: return null;
    }
  };
  const payload = Array.isArray(parsed)
    ? parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method) }))
    : { jsonrpc: '2.0', id: parsed?.id ?? 1, result: resultFor(String(parsed?.method ?? '')) };
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      const stmt = db.prepare(query);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(query);
      const rows = isRead || /\bRETURNING\b/i.test(query)
        ? stmt.all(...(params as never[]))
        : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  } as unknown as HandlerContext['sql'];
  initSchema(sql);
  const ctx: HandlerContext = {
    sql, masterSecret: 'widget-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === null ? null : (opts.bearer ?? OPERATOR),
    ip: '203.0.113.10', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

interface Setup { master: string; pair: string; wallet: { id: string; address: string } }

async function setup(ctx: HandlerContext): Promise<Setup> {
  const mint = await call(ctx, 'POST', 'keys', { body: { account: 'Widget Test' } });
  const master = (mint.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', { bearer: master, body: { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '100000' } } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const wallet = created.value as { id: string; address: string };
  const pairRes = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'agent', kind: 'secret', mode: 'live', scopes: ['read', 'sign'] } });
  assert.equal(pairRes.status, 201, JSON.stringify(pairRes.value));
  const pair = (pairRes.value as { api_key: string }).api_key;
  return { master, pair, wallet };
}

test('widget grants: connect is master-only, idempotent, listed, and chained', async () => {
  const { ctx } = makeCtx();
  const { master, pair, wallet } = await setup(ctx);

  const byPair = await call(ctx, 'POST', 'widget/grants', { bearer: pair, body: { origin: 'https://dapp.example', wallet_id: wallet.id } });
  assert.equal(byPair.status, 403, JSON.stringify(byPair.value));
  assert.equal((byPair.value as { code: string }).code, 'WIDGET_MASTER_ONLY');

  const badOrigin = await call(ctx, 'POST', 'widget/grants', { bearer: master, body: { origin: 'not a url', wallet_id: wallet.id } });
  assert.equal(badOrigin.status, 400);
  assert.equal((badOrigin.value as { code: string }).code, 'BAD_ORIGIN');

  const made = await call(ctx, 'POST', 'widget/grants', { bearer: master, body: { origin: 'https://dapp.example/some/path', wallet_id: wallet.id } });
  assert.equal(made.status, 201, JSON.stringify(made.value));
  const grant = (made.value as { grant: { id: string; origin: string; address: string; network: string; status: string } }).grant;
  assert.ok(grant.id.startsWith('wgr_'));
  assert.equal(grant.origin, 'https://dapp.example', 'origin is normalized to scheme + host');
  assert.equal(grant.address, wallet.address);
  assert.equal(grant.network, 'devnet');
  assert.equal(grant.status, 'active');

  const again = await call(ctx, 'POST', 'widget/grants', { bearer: master, body: { origin: 'https://dapp.example', wallet_id: wallet.id } });
  assert.equal(again.status, 200);
  assert.equal((again.value as { already_connected: boolean }).already_connected, true);
  assert.equal((again.value as { grant: { id: string } }).grant.id, grant.id);

  const list = await call(ctx, 'GET', 'widget/grants', { bearer: master });
  assert.equal((list.value as { total: number }).total, 1);

  const audit = await call(ctx, 'GET', `wallets/${wallet.id}/audit`, { bearer: master });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((e) => e.event);
  assert.ok(events.includes('wallet.widget_connected'), 'connect is chained');
});

test('widget grants: only signable Solana wallets connect; use/refuse/revoke ride the trail', async () => {
  const { ctx } = makeCtx();
  const { master, wallet } = await setup(ctx);

  const watch = await call(ctx, 'POST', 'wallets', { bearer: master, body: { type: 'watch', address: wallet.address } });
  assert.equal(watch.status, 201, JSON.stringify(watch.value));
  const watchGrant = await call(ctx, 'POST', 'widget/grants', { bearer: master, body: { origin: 'https://dapp.example', wallet_id: (watch.value as { id: string }).id } });
  assert.equal(watchGrant.status, 400);
  assert.equal((watchGrant.value as { code: string }).code, 'WIDGET_WALLET_NOT_SIGNABLE');

  const evm = await call(ctx, 'POST', 'wallets', { bearer: master, body: { type: 'evm' } });
  assert.equal(evm.status, 201, JSON.stringify(evm.value));
  const evmGrant = await call(ctx, 'POST', 'widget/grants', { bearer: master, body: { origin: 'https://dapp.example', wallet_id: (evm.value as { id: string }).id } });
  assert.equal(evmGrant.status, 400);
  assert.equal((evmGrant.value as { code: string }).code, 'WIDGET_SOLANA_ONLY');

  const made = await call(ctx, 'POST', 'widget/grants', { bearer: master, body: { origin: 'https://dapp.example', wallet_id: wallet.id } });
  const grantId = (made.value as { grant: { id: string } }).grant.id;

  const used = await call(ctx, 'POST', `widget/grants/${grantId}/use`, { bearer: master, body: {} });
  assert.equal(used.status, 200, JSON.stringify(used.value));
  assert.ok((used.value as { grant: { last_used_at: number } }).grant.last_used_at > 0);

  const refused = await call(ctx, 'POST', `widget/grants/${grantId}/refuse`, { bearer: master, body: { kind: 'signMessage' } });
  assert.equal(refused.status, 200, JSON.stringify(refused.value));

  const revoked = await call(ctx, 'DELETE', `widget/grants/${grantId}`, { bearer: master });
  assert.equal(revoked.status, 200);
  assert.equal((revoked.value as { status: string }).status, 'revoked');

  const useAfter = await call(ctx, 'POST', `widget/grants/${grantId}/use`, { bearer: master, body: {} });
  assert.equal(useAfter.status, 403);
  assert.equal((useAfter.value as { code: string }).code, 'WIDGET_GRANT_REVOKED');

  const audit = await call(ctx, 'GET', `wallets/${wallet.id}/audit`, { bearer: master });
  const trail = (audit.value as { trail: { event: string; detail: Record<string, unknown> }[] }).trail;
  const refusal = trail.find((e) => e.event === 'wallet.sign_refused');
  assert.ok(refusal, 'widget refusal is chained');
  assert.equal(refusal!.detail.rule, 'owner_refusal_widget');
  assert.ok(trail.some((e) => e.event === 'wallet.widget_disconnected'), 'disconnect is chained');
});

test('widget: sign-message accepts exact bytes (message_base64) and the signature verifies', async () => {
  const { ctx } = makeCtx();
  const { master, wallet } = await setup(ctx);
  const bytes = new Uint8Array([0, 1, 2, 250, ...new TextEncoder().encode('coffer widget')]);
  const signed = await call(ctx, 'POST', `wallets/${wallet.id}/sign-message`, { bearer: master, body: { message_base64: b64(bytes) } });
  assert.equal(signed.status, 200, JSON.stringify(signed.value));
  const v = signed.value as { signature: string; message_base64: string; encoding?: string };
  assert.equal(v.message_base64, b64(bytes), 'the exact bytes are echoed');
  assert.ok(verifyEd25519(base58Decode(wallet.address), bytes, base58Decode(v.signature)), 'signature verifies over the raw bytes');
});

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
  .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
const read = (name: string) => readFileSync(join(SRC, name), 'utf8');

test('widget: provider + surface are the canonical files, wired in the Worker, no Phantom impersonation', () => {
  const provider = read('widget-provider.txt');
  const surface = read('widget.html');
  const index = read('index.ts');
  const app = read('app.html');
  assert.ok(provider.includes('wallet-standard:register-wallet'), 'provider registers through the Wallet Standard');
  assert.ok(provider.includes('wallet-standard:app-ready'), 'provider answers app-ready');
  assert.ok(provider.includes('window.coffer = coffer'), 'provider exposes window.coffer');
  assert.ok(provider.includes('solana:signAndSendTransaction'), 'provider carries signAndSend');
  assert.ok(!/window\.solana\s*=/.test(provider), 'provider never touches window.solana');
  assert.ok(!provider.includes('isPhantom'), 'provider never claims to be Phantom');
  assert.ok(surface.includes('coffer.apiKey'), 'surface uses the same account-key storage as the console');
  assert.ok(surface.includes('/v1/widget/grants'), 'surface drives the grant doors');
  assert.ok(surface.includes('coffer-request') && surface.includes('coffer-response'), 'surface speaks the bridge protocol');
  assert.ok(index.includes("'/widget/coffer-provider.js'"), 'Worker serves the provider');
  assert.ok(index.includes("'/widget'") && index.includes('WIDGET_CSP'), 'Worker serves the surface under its own CSP');
  assert.ok(app.includes('/v1/widget/grants'), 'console lists grants in Connections');
});

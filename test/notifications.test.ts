// Deposit notifications (2026-12-06): a detected deposit must
// TELL the owner, not just land on the audit trail. This battery
// proves: the registered webhook fires per new deposit with the
// deposit payload; a dead or failing endpoint never blocks
// detection and its outcome is chained (deposit.notify_failed);
// no registration = no fire, detection unaffected; registration
// is validated and clearable; the owner feed
// (GET /v1/account/notifications) carries every deposit with
// its delivery state; and the production balance read reports
// the wallet's USDC token account alongside SOL — the $1
// rails-test deposit was USDC, so a SOL-only read would have
// missed the money entirely.
//
// Hybrid signing (2026-12-24, the architect's fold-in — one
// signing standard everywhere): deliveries carry a
// Coffer-Payload-SHA256 digest header + an ML-DSA-65 signature
// over "<t>.<delivery-id>.<digest>.<body>", verified here with
// @noble/post-quantum DIRECTLY against the account's published
// webhook_public_key. The pre-fold-in shape — the shared secret
// in a bare x-coffer-webhook-secret header — is pinned ABSENT
// on every delivery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';

const OPERATOR = 'test-operator-token';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SIG_SOL = 'solDep1111111111111111111111111111111111111111111111111111111111111111';
const SIG_TOK = 'tokDep2222222222222222222222222222222222222222222222222222222222222222';
const HOOK_URL = 'https://notify.example/coffer-deposits';
const HOOK_SECRET = 'shh-test-secret';

const state = {
  watched: '',
  webhookMode: 'ok' as 'ok' | 'fail500' | 'throw',
  webhookCalls: [] as Array<{ url: string; headers: Record<string, string>; body: string }>,
  usdcAta: false,
};

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 5_000_000 };
    case 'getTokenAccountsByOwner': {
      const programId = (params[1] as { programId?: string } | undefined)?.programId;
      if (state.usdcAta && programId === TOKEN_PROGRAM) {
        return { context: { slot: 1 }, value: [{
          pubkey: 'UsdcAta1111111111111111111111111111111111111',
          account: { data: { parsed: { info: { mint: USDC_SOL, tokenAmount: { amount: '25000000', decimals: 6, uiAmount: 25 } } } } },
        }] };
      }
      return { context: { slot: 1 }, value: [] };
    }
    case 'getSignaturesForAddress': {
      if (String(params[0]) !== state.watched) return [];
      return [
        { signature: SIG_TOK, err: null, blockTime: 1_700_000_100 },
        { signature: SIG_SOL, err: null, blockTime: 1_700_000_050 },
      ];
    }
    case 'getTransaction': {
      const sig = String(params[0]);
      if (sig === SIG_SOL) {
        return {
          meta: {
            preBalances: [10_000_000_000, 0],
            postBalances: [9_995_000_000, 5_000_000],
            preTokenBalances: [], postTokenBalances: [],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: state.watched }] } },
        };
      }
      if (sig === SIG_TOK) {
        return {
          meta: {
            preBalances: [1_000_000, 0],
            postBalances: [1_000_000, 0],
            preTokenBalances: [],
            postTokenBalances: [{ accountIndex: 1, mint: USDC_SOL, owner: state.watched, uiTokenAmount: { amount: '25000000', decimals: 6 } }],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: 'TokenAcct111111111111111111111111111111111111' }] } },
        };
      }
      return null;
    }
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
  const url = String(input);
  if (url === HOOK_URL) {
    state.webhookCalls.push({ url, headers: init?.headers ?? {}, body: typeof init?.body === 'string' ? init.body : '' });
    if (state.webhookMode === 'throw') throw new Error('connection refused');
    if (state.webhookMode === 'fail500') return jsonRes(500, { error: 'receiver down' });
    return jsonRes(200, { ok: true });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; params?: unknown[]; id?: unknown } | Array<{ method: string; params?: unknown[]; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcFor(r.method, r.params ?? []) })));
  }
  if (parsed && typeof parsed === 'object') {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcFor(String(parsed.method ?? ''), parsed.params ?? []) });
  }
  return jsonRes(200, {});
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
    sql, masterSecret: 'notify-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Notify Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function mintWallet(ctx: HandlerContext, key: string): Promise<{ id: string; address: string }> {
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  return created.value as { id: string; address: string };
}

function auditEvents(db: DatabaseSync, event: string): Array<{ detail: Record<string, unknown> }> {
  const rows = db.prepare(`SELECT detail FROM audit WHERE event = ? ORDER BY id`).all(event) as unknown as { detail: string }[];
  return rows.map((r) => ({ detail: JSON.parse(r.detail) as Record<string, unknown> }));
}

function verifyHybridDelivery(callRec: { headers: Record<string, string>; body: string }, publicKeyB64: string): void {
  const h = callRec.headers;
  assert.ok(!('x-coffer-webhook-secret' in h), 'the bare-secret header is GONE');
  const digest = createHash('sha256').update(callRec.body).digest('hex');
  assert.equal(h['coffer-payload-sha256'], digest, 'digest header matches the raw body');
  assert.equal(h['coffer-signature-alg'], 'ML-DSA-65');
  const sigHeader = h['coffer-signature'];
  assert.ok(sigHeader && sigHeader.startsWith('t='), 'signature header carries t=');
  const t = sigHeader.slice(2, sigHeader.indexOf(','));
  const v1 = sigHeader.slice(sigHeader.indexOf('v1=') + 3);
  assert.equal(h['coffer-timestamp'], t);
  const signed = `${t}.${h['coffer-delivery-id']}.${digest}.${callRec.body}`;
  const ok = ml_dsa65.verify(Buffer.from(v1, 'base64'), new TextEncoder().encode(signed), Buffer.from(publicKeyB64, 'base64'));
  assert.ok(ok, 'ML-DSA-65 signature verifies against the published account webhook key');
}

test('notifications: detection fires the registered webhook per deposit, hybrid-signed, outcome chained', async () => {
  state.webhookMode = 'ok'; state.webhookCalls = []; state.usdcAta = false;
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const reg = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL, secret: HOOK_SECRET } });
  assert.equal(reg.status, 200, JSON.stringify(reg.value));
  const regV = reg.value as { webhook: { registered: boolean; webhook_public_key: string; webhook_key_generation: number }; secret_note?: string };
  assert.equal(regV.webhook.registered, true);
  assert.equal(regV.webhook.webhook_key_generation, 1);
  assert.equal(Buffer.from(regV.webhook.webhook_public_key, 'base64').length, 1952, 'an ML-DSA-65 public key (FIPS 204 size)');
  assert.ok(regV.secret_note && regV.secret_note.includes('retired'), 'a secret sent at registration is named retired/ignored');
  assert.ok(!JSON.stringify(reg.value).includes(HOOK_SECRET), 'the secret is never echoed back');
  assert.ok(!JSON.stringify(auditEvents(db, 'account.notify_set')).includes(HOOK_SECRET), 'the secret never lands on the audit chain');
  const hookPublicKey = regV.webhook.webhook_public_key;

  const w = await mintWallet(ctx, key);
  state.watched = w.address;
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  const sv = sync.value as { detected: number; notifications?: { attempted: number; delivered: number; failed: number } };
  assert.equal(sv.detected, 2);
  assert.deepEqual(sv.notifications, { attempted: 2, delivered: 2, failed: 0 });

  assert.equal(state.webhookCalls.length, 2, 'one POST per new deposit');
  const bySig = new Map(state.webhookCalls.map((c) => {
    const payload = JSON.parse(c.body) as Record<string, unknown>;
    return [String(payload.signature), { c, payload }];
  }));
  const solCall = bySig.get(SIG_SOL);
  assert.ok(solCall, 'SOL deposit fired');
  assert.equal(solCall.payload.event, 'deposit.detected');
  assert.equal(solCall.payload.wallet_id, w.id);
  assert.equal(solCall.payload.asset, 'SOL');
  assert.equal(solCall.payload.amount, '5000000');
  assert.equal(solCall.payload.decimals, 9);
  assert.equal(typeof solCall.payload.detected_at, 'number');
  assert.equal(solCall.c.headers['coffer-delivery-id'], SIG_SOL, 'the delivery id is the deposit chain signature');
  verifyHybridDelivery(solCall.c, hookPublicKey);
  const tokCall = bySig.get(SIG_TOK);
  assert.ok(tokCall, 'USDC deposit fired');
  assert.equal(tokCall.payload.asset, USDC_SOL);
  assert.equal(tokCall.payload.mint, USDC_SOL);
  assert.equal(tokCall.payload.amount, '25000000');
  verifyHybridDelivery(tokCall.c, hookPublicKey);

  const notified = auditEvents(db, 'deposit.notified');
  assert.equal(notified.length, 2, 'both deliveries chained');
  assert.ok(notified.every((e) => e.detail.status === 200 && e.detail.endpoint_host === 'notify.example'));
  assert.ok(notified.every((e) => e.detail.signature_alg === 'ML-DSA-65'), 'deliveries chain their signing scheme');
  assert.equal(auditEvents(db, 'deposit.notify_failed').length, 0);

  // Second sync: nothing new, nothing refired.
  const sync2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((sync2.value as { detected: number }).detected, 0);
  assert.equal(state.webhookCalls.length, 2, 'no refire for already-detected deposits');

  const feed = await call(ctx, 'GET', 'account/notifications', { bearer: key });
  assert.equal(feed.status, 200, JSON.stringify(feed.value));
  const fv = feed.value as { webhook: { registered: boolean }; deposits: Array<{ signature: string; notification: { status: string } }> };
  assert.equal(fv.webhook.registered, true);
  assert.equal(fv.deposits.length, 2);
  assert.ok(fv.deposits.every((d) => d.notification.status === 'delivered'), 'feed carries the delivery state');
  assert.ok(!JSON.stringify(feed.value).includes(HOOK_SECRET), 'the feed never carries the secret');
});

test('notifications: a dead webhook never blocks detection — failure is chained, feed shows failed', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });

  state.webhookMode = 'throw'; state.webhookCalls = [];
  const w = await mintWallet(ctx, key);
  state.watched = w.address;
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, 'detection succeeds despite the dead endpoint');
  const sv = sync.value as { detected: number; notifications?: { attempted: number; delivered: number; failed: number } };
  assert.equal(sv.detected, 2, 'both deposits still detected and chained');
  assert.deepEqual(sv.notifications, { attempted: 2, delivered: 0, failed: 2 });
  assert.equal(state.webhookCalls.length, 4, 'bounded retry: exactly 2 attempts per deposit');
  const failed = auditEvents(db, 'deposit.notify_failed');
  assert.equal(failed.length, 2);
  assert.ok(failed.every((e) => typeof e.detail.error === 'string' && e.detail.attempts === 2), 'throw is chained with its error class');
  assert.equal(auditEvents(db, 'deposit.detected').length, 2);

  const feed = await call(ctx, 'GET', 'account/notifications', { bearer: key });
  const fv = feed.value as { deposits: Array<{ notification: { status: string } }> };
  assert.ok(fv.deposits.every((d) => d.notification.status === 'failed'), 'feed shows the failed delivery');

  // A 500-ing receiver: also bounded, also chained with its status.
  state.webhookMode = 'fail500'; state.webhookCalls = [];
  const w2 = await mintWallet(ctx, key);
  state.watched = w2.address;
  const sync2 = await call(ctx, 'POST', `wallets/${w2.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync2.status, 200);
  assert.deepEqual((sync2.value as { notifications?: unknown }).notifications, { attempted: 2, delivered: 0, failed: 2 });
  assert.equal(state.webhookCalls.length, 4, '5xx retried exactly once per deposit');
  const failed2 = auditEvents(db, 'deposit.notify_failed').filter((e) => e.detail.status === 500);
  assert.equal(failed2.length, 2, 'the 500 outcome is chained with its status');
});

test('notifications: no webhook registered — detection unaffected, nothing fired, feed says so', async () => {
  state.webhookMode = 'ok'; state.webhookCalls = [];
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);
  state.watched = w.address;
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  const sv = sync.value as { detected: number; notifications?: { attempted: number; delivered: number; failed: number } };
  assert.equal(sv.detected, 2);
  assert.deepEqual(sv.notifications, { attempted: 0, delivered: 0, failed: 0 });
  assert.equal(state.webhookCalls.length, 0, 'nothing fired without a registration');

  const self = await call(ctx, 'GET', 'account', { bearer: key });
  const selfV = self.value as { notifications: { webhook: string } };
  assert.equal(selfV.notifications.webhook, 'not registered');
  const feed = await call(ctx, 'GET', 'account/notifications', { bearer: key });
  const fv = feed.value as { webhook: { registered: boolean }; deposits: Array<{ notification: { status: string } }> };
  assert.equal(fv.webhook.registered, false);
  assert.equal(fv.deposits.length, 2);
  assert.ok(fv.deposits.every((d) => d.notification.status === 'no webhook registered'));
});

test('notifications: registration is validated, and clearing stops the fan-out', async () => {
  state.webhookMode = 'ok'; state.webhookCalls = [];
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const missing = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: {} });
  assert.equal(missing.status, 400);
  assert.equal((missing.value as { code: string }).code, 'MISSING_FIELD');
  const bad = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: 'not a url' } });
  assert.equal(bad.status, 400);
  assert.equal((bad.value as { code: string }).code, 'INVALID_FIELD');
  const ftp = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: 'ftp://notify.example/hook' } });
  assert.equal(ftp.status, 400, 'non-http(s) schemes are refused');

  const reg = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });
  assert.equal(reg.status, 200, JSON.stringify(reg.value));
  const regW = (reg.value as { webhook: { webhook_public_key: string; webhook_key_generation: number } }).webhook;
  assert.equal(Buffer.from(regW.webhook_public_key, 'base64').length, 1952, 'registration publishes the ML-DSA-65 public key');
  assert.equal(regW.webhook_key_generation, 1);
  const self = await call(ctx, 'GET', 'account', { bearer: key });
  assert.equal((self.value as { notifications: { webhook: string } }).notifications.webhook, 'registered');

  const cleared = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: null } });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.value));
  assert.equal((cleared.value as { webhook: { registered: boolean } }).webhook.registered, false);

  const w = await mintWallet(ctx, key);
  state.watched = w.address;
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((sync.value as { detected: number }).detected, 2);
  assert.equal(state.webhookCalls.length, 0, 'a cleared registration fires nothing');
});

test('balances: the production balance read reports the USDC token account, not SOL only', async () => {
  state.usdcAta = true; state.webhookCalls = [];
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await mintWallet(ctx, key);
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const bv = bal.value as { lamports: number; sol: number; tokens: Array<{ mint: string; amount: string; decimals: number; symbol?: string }>; coverage: { mode: string } };
  assert.equal(bv.lamports, 5_000_000, 'SOL leg present');
  const usdc = bv.tokens.find((t) => t.mint === USDC_SOL);
  assert.ok(usdc, 'the USDC token account is in the read — a SOL-only read would miss the $1 deposit asset entirely');
  assert.equal(usdc.amount, '25000000');
  assert.equal(usdc.decimals, 6);
  assert.equal(bv.coverage.mode, 'full-scan');
  state.usdcAta = false;
});

test('notifications: rotate-key mints a new keypair; new deliveries verify under it, the retired key stays published', async () => {
  state.webhookMode = 'ok'; state.webhookCalls = []; state.usdcAta = false;
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const reg = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });
  const gen1Key = (reg.value as { webhook: { webhook_public_key: string } }).webhook.webhook_public_key;

  const rot = await call(ctx, 'POST', 'account/notifications/rotate-key', { bearer: key, body: {} });
  assert.equal(rot.status, 200, JSON.stringify(rot.value));
  const rotV = rot.value as { webhook_public_key: string; webhook_key_generation: number; webhook_previous_public_key: string };
  assert.equal(rotV.webhook_key_generation, 2);
  assert.equal(rotV.webhook_previous_public_key, gen1Key, 'the retired key is published for the in-flight window');
  assert.notEqual(rotV.webhook_public_key, gen1Key);
  assert.equal(auditEvents(db, 'deposit_webhook.key_rotated').length, 1);

  const w = await mintWallet(ctx, key);
  state.watched = w.address;
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.equal(state.webhookCalls.length, 2);
  for (const c of state.webhookCalls) {
    assert.equal(c.headers['coffer-key-generation'], '2', 'deliveries name their signing generation');
    verifyHybridDelivery(c, rotV.webhook_public_key);
  }
  const feed = await call(ctx, 'GET', 'account/notifications', { bearer: key });
  const fv = feed.value as { webhook: { webhook_previous_public_key: string | null; webhook_key_generation: number } };
  assert.equal(fv.webhook.webhook_previous_public_key, gen1Key, 'the feed publishes the retired key inside its window');
  assert.equal(fv.webhook.webhook_key_generation, 2);
});

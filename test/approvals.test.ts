// The approvals engine (production-wallets Phase 5): a
// require_approval wallet splits proposing from deciding — a
// non-master sign call files a request (202, NOT signed), the
// master key approves (re-judged + executed, signature real) or
// refuses, requests expire, and GET /v1/audit/verify recomputes
// the caller's chain and names a tampered entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { verifyEd25519, base58Decode } from '../src/crypto.js';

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
      case 'sendTransaction': return 'sendBackSig1111111111111111111111111111111111111111111111111111111111';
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
    sql, masterSecret: 'approvals-test-master', operatorKey: OPERATOR,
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

async function setup(ctx: HandlerContext): Promise<{ master: string; pair: string; wallet: { id: string; address: string } }> {
  const mint = await call(ctx, 'POST', 'keys', { body: { account: 'Approvals Test' } });
  const master = (mint.value as { api_key: string }).api_key;
  const created = await call(ctx, 'POST', 'wallets', { bearer: master, body: { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '100000', require_approval: true } } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const wallet = created.value as { id: string; address: string };
  const pairRes = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'proposer', kind: 'secret', mode: 'live', scopes: ['sign', 'read'] } });
  assert.equal(pairRes.status, 201, JSON.stringify(pairRes.value));
  const pair = (pairRes.value as { api_key: string }).api_key;
  return { master, pair, wallet };
}

test('approvals: a proposed sign files a request (202, not signed); the master approves and it executes', async () => {
  const { ctx } = makeCtx();
  const { master, pair, wallet } = await setup(ctx);
  const proposed = await call(ctx, 'POST', `wallets/${wallet.id}/sign-message`, { bearer: pair, body: { message: 'approve me' } });
  assert.equal(proposed.status, 202, JSON.stringify(proposed.value));
  const reqId = (proposed.value as { request_id: string }).request_id;
  assert.ok(reqId.startsWith('sreq_'));

  // The proposer cannot decide its own spend.
  const selfApprove = await call(ctx, 'POST', `sign-requests/${reqId}/approve`, { bearer: pair, body: {} });
  assert.equal(selfApprove.status, 403, JSON.stringify(selfApprove.value));
  assert.equal((selfApprove.value as { code: string }).code, 'APPROVAL_MASTER_ONLY');

  // The queue shows it pending.
  const queue = await call(ctx, 'GET', 'sign-requests', { bearer: master, query: { status: 'pending' } });
  assert.equal((queue.value as { total: number }).total, 1);

  // The master approves: execution happens NOW and verifies.
  const decided = await call(ctx, 'POST', `sign-requests/${reqId}/approve`, { bearer: master, body: {} });
  assert.equal(decided.status, 200, JSON.stringify(decided.value));
  const dv = decided.value as { status: string; execution: { signature: string } };
  assert.equal(dv.status, 'approved');
  const sig = base58Decode(dv.execution.signature);
  assert.ok(verifyEd25519(base58Decode(wallet.address), new TextEncoder().encode('approve me'), sig), 'the approved signature verifies');

  // Deciding twice is a 409.
  const again = await call(ctx, 'POST', `sign-requests/${reqId}/approve`, { bearer: master, body: {} });
  assert.equal(again.status, 409);

  // The trail carries the full arc.
  const audit = await call(ctx, 'GET', `wallets/${wallet.id}/audit`, { bearer: master });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((e) => e.event);
  for (const e of ['wallet.sign_requested', 'wallet.sign_approved', 'wallet.message_signed']) {
    assert.ok(events.includes(e), `trail carries ${e}`);
  }
});

test('approvals: the master signs immediately; refusal and expiry close requests', async () => {
  const { ctx, db } = makeCtx();
  const { master, pair, wallet } = await setup(ctx);
  const direct = await call(ctx, 'POST', `wallets/${wallet.id}/sign-message`, { bearer: master, body: { message: 'owner direct' } });
  assert.equal(direct.status, 200, JSON.stringify(direct.value));

  const p1 = await call(ctx, 'POST', `wallets/${wallet.id}/sign-message`, { bearer: pair, body: { message: 'refuse me' } });
  const id1 = (p1.value as { request_id: string }).request_id;
  const refused = await call(ctx, 'POST', `sign-requests/${id1}/refuse`, { bearer: master, body: {} });
  assert.equal(refused.status, 200);
  assert.equal((refused.value as { status: string }).status, 'refused');

  const p2 = await call(ctx, 'POST', `wallets/${wallet.id}/sign-message`, { bearer: pair, body: { message: 'expire me' } });
  const id2 = (p2.value as { request_id: string }).request_id;
  db.prepare(`UPDATE sign_requests SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, id2);
  const expired = await call(ctx, 'POST', `sign-requests/${id2}/approve`, { bearer: master, body: {} });
  assert.equal(expired.status, 409, JSON.stringify(expired.value));
  const list = await call(ctx, 'GET', 'sign-requests', { bearer: master, query: { status: 'expired' } });
  assert.equal((list.value as { total: number }).total, 1);
});

test('approvals: a proposed build files with its body; approval re-judges and signs it', async () => {
  const { ctx } = makeCtx();
  const { master, pair, wallet } = await setup(ctx);
  const dest = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const proposed = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, { bearer: pair, body: { to: dest, amount: '5000', sign: true } });
  assert.equal(proposed.status, 202, JSON.stringify(proposed.value));
  const reqId = (proposed.value as { request_id: string }).request_id;
  const decided = await call(ctx, 'POST', `sign-requests/${reqId}/approve`, { bearer: master, body: {} });
  assert.equal(decided.status, 200, JSON.stringify(decided.value));
  const exec = (decided.value as { execution: { signed_transaction?: string } }).execution;
  assert.ok(exec.signed_transaction, 'the approved build is signed at decision time');
});

test('audit verify: the chain recomputes; a tampered entry is named', async () => {
  const { ctx, db } = makeCtx();
  const { master, wallet } = await setup(ctx);
  await call(ctx, 'POST', `wallets/${wallet.id}/sign-message`, { bearer: master, body: { message: 'chain me' } });
  const ok = await call(ctx, 'GET', 'audit/verify', { bearer: master });
  assert.equal(ok.status, 200, JSON.stringify(ok.value));
  const ov = ok.value as { valid: boolean; entries: number; head_hash: string };
  assert.equal(ov.valid, true);
  assert.ok(ov.entries >= 3);
  assert.match(ov.head_hash, /^[0-9a-f]{128}$/, 'the chain head is a SHA-512 hash (PQ pass: sha512hex + ML-DSA checkpoints)');
  db.prepare(`UPDATE audit SET detail = '{"tampered":true}' WHERE id = (SELECT MIN(id) FROM audit)`).run();
  const bad = await call(ctx, 'GET', 'audit/verify', { bearer: master });
  const bv = bad.value as { valid: boolean; first_broken_id?: number };
  assert.equal(bv.valid, false);
  assert.equal(typeof bv.first_broken_id, 'number');
});

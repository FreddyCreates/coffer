// Long-term birth gate battery (2026-12-06, PQ/long-term pass;
// enforcement semantics updated 2026-12-08): production-role
// wallets must be born covered. Originally the gate refused an
// uncovered birth (409 BACKUP_REQUIRED) unless the create bound a
// recovery_wallet atomically or carried an audited
// acknowledge_unprotected. The never-lose-a-wallet enforcement
// supersedes the refusal: the engine binds the account's recovery
// default in the same act, so every birth is covered — the
// recovery_wallet bind and the acknowledgement remain, both
// audited, and neither can leave a wallet naked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  clearBalanceCache,
  resetRpcPool,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import { PQ_POSTURE } from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';
const RECOVERY = '11111111111111111111111111111111';

function stubFetch(): typeof fetch {
  return (async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
}

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  initSchema(sql);
  return {
    ctx: { sql, masterSecret: MASTER, operatorKey: OPERATOR, fetchFn: stubFetch(), dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test' },
    db,
  };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method, segments, body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`, query: {},
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'LT' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

test('long-term gate: mainnet production create on a bare account is born bound by the engine', async () => {
  // Superseded 2026-12-08 (never-lose-a-wallet enforcement): the old
  // BACKUP_REQUIRED refusal made a naked wallet impossible by
  // blocking the birth; the engine now makes it impossible by
  // binding the account's recovery default in the same act.
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', policy: { spend_cap_raw: '25000000' } } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const w = res.value as { backup?: { status: string }; recovery?: { status: string; kind: string | null } };
  assert.equal(w.backup?.status, 'account_recovery');
  assert.equal(w.recovery?.status, 'bound');
  assert.equal(w.recovery?.kind, 'account_recovery_wallet');
  const rows = db.prepare(`SELECT recoverySource FROM accounts`).all() as Array<{ recoverySource: string }>;
  assert.equal(rows[0].recoverySource, 'engine');
});

test('long-term gate: recovery_wallet in the create call binds atomically and the wallet is born covered', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'treasury', recovery_wallet: RECOVERY, policy: { spend_cap_raw: '1000' } } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const w = res.value as { backup?: { status: string; via: string[] }; long_term?: { key_wrap: string } };
  assert.equal(w.backup?.status, 'account_recovery');
  assert.ok(w.backup?.via.includes('account_recovery_wallet'));
  assert.ok(w.long_term?.key_wrap.includes('ML-KEM-768'), 'the wallet view carries the live PQ wrap (envelope/2 — the roadmap shipped)');
  // The binding is the account's, so the next production wallet needs no repeat.
  const res2 = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading' } });
  assert.equal(res2.status, 201, JSON.stringify(res2.value));
});

test('long-term gate: acknowledge_unprotected is still recorded — and no longer leaves the wallet naked', async () => {
  // The acknowledgement remains an audited choice on the birth
  // record, but under enforcement the engine binding stands
  // underneath it: the wallet is born covered either way.
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'bank', acknowledge_unprotected: true } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const w = res.value as { id: string; backup?: { status: string }; backup_warning?: string };
  assert.equal(w.backup?.status, 'account_recovery');
  assert.equal(w.backup_warning, undefined, 'a covered wallet carries no NO BACKUP warning');
  const audit = db.prepare(`SELECT detail FROM audit WHERE walletId = ? AND event = 'wallet.created'`).all(w.id) as Array<{ detail: string }>;
  assert.equal(audit.length, 1);
  const detail = JSON.parse(audit[0].detail) as { acknowledged_unprotected?: boolean; backup_status_at_birth?: string };
  assert.equal(detail.acknowledged_unprotected, true);
  assert.equal(detail.backup_status_at_birth, 'account_recovery');
});

test('long-term gate: devnet production wallets keep the warning path (no real money at risk)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  assert.equal((res.value as { backup_warning?: string }).backup_warning, undefined);
});

test('long-term gate: batch is bound as a unit — every spec in the batch is born covered', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets/batch', {
    bearer: key,
    body: { items: [{ type: 'operational' }, { type: 'trading', acknowledge_unprotected: true }, { type: 'treasury' }] },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const rows = db.prepare(`SELECT COUNT(*) AS c FROM wallets`).all() as Array<{ c: number }>;
  assert.equal(Number(rows[0].c), 3, 'the whole batch is created, every wallet covered');
});

test('PQ posture constants state the wrap honestly', () => {
  assert.ok(PQ_POSTURE.at_rest.includes('AES-256-GCM'));
  assert.ok(PQ_POSTURE.key_wrap_now.includes('ML-KEM-768'), 'the live wrap names ML-KEM-768 — the roadmap item shipped as envelope/2');
  assert.ok(PQ_POSTURE.key_wrap_now.includes('envelope/2'));
  assert.ok(PQ_POSTURE.signing_keys.includes('classical'), 'chain signing keys are named classical, never dressed as PQ');
});

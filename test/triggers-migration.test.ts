// Trigger-table migration pin (ship lane, 2026-12-24): the
// trigger tables shipped once under the morning's HMAC build
// (ship-coffer a7da009) with secretFingerprint and NO keypair
// columns. The ML-DSA rework updated the CREATE TABLEs in place
// on a line where the tables had never shipped — against a
// production store born under a7da009, CREATE TABLE IF NOT
// EXISTS keeps the old shape and every reworked INSERT fails
// (proven live: POST /v1/triggers answered 500 INTERNAL on the
// first registration after the ML-DSA deploy). This battery
// builds the a7da009-shaped tables, seeds a legacy row, runs
// initSchema, and proves the migration carries the store
// forward: the keypair columns exist, a fresh ML-DSA trigger
// registers, and the legacy row still renders.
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

const OPERATOR = 'test-operator-token';

const stubFetch = (async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;

// The a7da009 (HMAC build) table shapes, verbatim.
const LEGACY_TRIGGERS = `CREATE TABLE webhook_triggers(
    id TEXT PRIMARY KEY, accountId TEXT NOT NULL, walletId TEXT,
    url TEXT NOT NULL, events TEXT NOT NULL, secretPacket TEXT,
    secretFingerprint TEXT, status TEXT NOT NULL DEFAULT 'active',
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
    lastDeliveryAt INTEGER, lastDeliveryStatus TEXT)`;
const LEGACY_DELIVERIES = `CREATE TABLE trigger_deliveries(
    id TEXT PRIMARY KEY, triggerId TEXT NOT NULL, accountId TEXT NOT NULL, walletId TEXT,
    event TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0, lastStatus INTEGER, lastError TEXT,
    nextAttemptAt INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deliveredAt INTEGER)`;

function makeLegacyCtx(): { ctx: HandlerContext; db: DatabaseSync } {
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
  // The store is born under the HMAC build first.
  sql.exec(LEGACY_TRIGGERS);
  sql.exec(LEGACY_DELIVERIES);
  sql.exec(
    `INSERT INTO webhook_triggers (id, accountId, walletId, url, events, secretPacket, secretFingerprint, status, createdAt, updatedAt)
     VALUES ('trg_legacy_hmac', 'acc_legacy', NULL, 'https://agent.example/old', '["deposit.detected"]', 'sealed-hmac-era-packet', 'sha256:legacy', 'active', 1, 1)`,
  );
  // The reworked build boots against that store.
  initSchema(sql);
  const ctx: HandlerContext = {
    sql, masterSecret: 'trigger-migration-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer ?? OPERATOR,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

test('migration: an HMAC-era trigger store gains the ML-DSA keypair columns and registers fresh triggers', async () => {
  const { ctx, db } = makeLegacyCtx();
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((r) => r.name);
  for (const c of ['publicKey', 'publicKeyFingerprint', 'prevSecretPacket', 'prevPublicKey', 'keyGeneration']) {
    assert.ok(cols('webhook_triggers').includes(c), `webhook_triggers.${c} added by the migration`);
  }
  assert.ok(cols('trigger_deliveries').includes('keyGeneration'), 'trigger_deliveries.keyGeneration added by the migration');

  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Migration Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;

  const created = await call(ctx, 'POST', 'triggers', { bearer: key, body: { url: 'https://agent.example/new', events: ['wallet.policy_set'] } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const trg = (created.value as { trigger: { public_key: string; key_generation: number; signing_algorithm: string } }).trigger;
  assert.equal(trg.signing_algorithm, 'ML-DSA-65');
  assert.equal(trg.key_generation, 1);
  assert.equal(Buffer.from(trg.public_key, 'base64').length, 1952, 'a full ML-DSA-65 public key on the fresh record');

  // The legacy row still renders on the account's list (its
  // account is a different one, so read it back through the
  // operator's cross-account surface is not a door — assert at
  // the store level that the row survived untouched).
  const rows = db.prepare(`SELECT id, secretFingerprint, publicKey FROM webhook_triggers WHERE id = 'trg_legacy_hmac'`).all() as Array<{ id: string; secretFingerprint: string; publicKey: string | null }>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].secretFingerprint, 'sha256:legacy', 'the legacy row is preserved, not rewritten');
  assert.equal(rows[0].publicKey, null, 'the legacy row carries no keypair (named, not invented)');
});

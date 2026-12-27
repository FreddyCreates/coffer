// Private-transfer slate (2026-12-24): burner-v2 (the one-shot
// burner), money-burner (one payment, one life), and the envelope
// vault (the private spend piece) — against the exact handler the
// Worker ships, on real node:sqlite storage. The burn flows run
// against a STATEFUL stubbed chain: a per-address lamport map the
// test funds, and a queue of send effects that move the map the
// way the real chain would, so the sweep-and-destroy discipline
// (a key is destroyed only over a proven-empty wallet) is proven,
// not asserted. The envelope battery uses the REAL vendored noble
// cryptography end-to-end: seal with the recipient's key, open
// with it, refuse with any other.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  sweepOneShotBurns,
  WALLET_TYPE_INFO,
  ENVELOPE_PRIVACY_STATEMENT,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'private-transfers-test-master';
const OPERATOR = 'private-transfers-test-operator';
const BLOCKHASH = '11111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const INCINERATOR = '1nc1nerator11111111111111111111111111111111';
const RETURN_ADDR = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const DEST_ADDR = 'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s';
const STRANGER_ADDR = 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7';
const DEP_SIG = 'depSig111111111111111111111111111111111111111111111111111111111111111';

const chain = {
  balances: new Map<string, number>(),
  sendEffects: [] as Array<() => void>,
  sendCount: 0,
  failBalanceReads: false,
  inbound: null as null | { amount: number },
  lastWatched: '',
};

function resetChain(): void {
  chain.balances.clear();
  chain.sendEffects = [];
  chain.sendCount = 0;
  chain.failBalanceReads = false;
  chain.inbound = null;
  chain.lastWatched = '';
}

function rpcResult(body: unknown): unknown {
  const resultFor = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case 'getBalance': {
        if (chain.failBalanceReads) return { __rpcError: 'balance read down (stubbed)' };
        return { context: { slot: 1 }, value: chain.balances.get(String(params[0])) ?? 0 };
      }
      case 'getTokenAccountsByOwner': {
        if (chain.failBalanceReads) return { __rpcError: 'token scan down (stubbed)' };
        return { context: { slot: 1 }, value: [] };
      }
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      case 'getAccountInfo': return { context: { slot: 1 }, value: null };
      case 'getSignaturesForAddress': {
        chain.lastWatched = String(params[0]);
        if (chain.inbound) return [{ signature: DEP_SIG, err: null, blockTime: 1_700_000_200 }];
        return [];
      }
      case 'getTransaction': {
        if (chain.inbound && String(params[0]) === DEP_SIG) {
          const amount = chain.inbound.amount;
          return {
            meta: { preBalances: [10_000_000_000, 0], postBalances: [10_000_000_000 - amount, amount], preTokenBalances: [], postTokenBalances: [] },
            transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: chain.lastWatched }] } },
          };
        }
        return null;
      }
      case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
      case 'getMinimumBalanceForRentExemption': return 2039280;
      case 'sendTransaction': {
        chain.sendCount += 1;
        const effect = chain.sendEffects.shift();
        if (effect) effect();
        return `sendSig${chain.sendCount}1111111111111111111111111111111111111111111111111`;
      }
      default: return null;
    }
  };
  const wrap = (r: { method: string; params?: unknown[]; id?: unknown }) => {
    const result = resultFor(r.method, r.params ?? []);
    if (result && typeof result === 'object' && '__rpcError' in (result as Record<string, unknown>)) {
      return { jsonrpc: '2.0', id: r.id ?? 1, error: { code: -32000, message: String((result as { __rpcError: string }).__rpcError) } };
    }
    return { jsonrpc: '2.0', id: r.id ?? 1, result };
  };
  if (Array.isArray(body)) return (body as Array<{ method: string; params?: unknown[]; id?: unknown }>).map(wrap);
  return wrap(body as { method: string; params?: unknown[]; id?: unknown });
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  void input;
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: unknown = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  return new Response(JSON.stringify(rpcResult(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
  resetChain();
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(statement);
      const rows = isRead || /\bRETURNING\b/i.test(statement)
        ? stmt.all(...(params as never[]))
        : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  };
  initSchema(sql);
  return {
    ctx: {
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: stubFetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    } as HandlerContext,
    db,
  };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const [pathPart, queryPart] = path.split('?');
  const segments = pathPart.split('/').filter((s) => s !== '');
  const query: Record<string, string> = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer ?? null,
    ip: `10.11.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Slate'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>) {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as Record<string, unknown> & { id: string; address: string };
}

function auditEvents(db: DatabaseSync, walletId: string): string[] {
  const rows = db.prepare(`SELECT event FROM audit WHERE walletId = ? ORDER BY id`).all(walletId) as { event: string }[];
  return rows.map((r) => r.event);
}

function secretPacket(db: DatabaseSync, walletId: string): string {
  const rows = db.prepare(`SELECT secretPacket FROM wallets WHERE id = ?`).all(walletId) as { secretPacket: string }[];
  return String(rows[0].secretPacket ?? '');
}

function walletRow(db: DatabaseSync, walletId: string): Record<string, unknown> {
  const rows = db.prepare(`SELECT * FROM wallets WHERE id = ?`).all(walletId) as Record<string, unknown>[];
  return rows[0];
}

function seedChainState(db: DatabaseSync, walletId: string, lamports: number): void {
  const acct = db.prepare(`SELECT accountId FROM wallets WHERE id = ?`).all(walletId)[0] as unknown as { accountId: string };
  db.prepare(`INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, updatedAt)
    VALUES(?, ?, 'devnet', ?, '[]', 'full', 'has_history', 1, ?, ?)`)
    .run(walletId, acct.accountId, lamports, Date.now(), Date.now());
}

function burnedDisposition(db: DatabaseSync, walletId: string): string | null {
  const rows = db.prepare(`SELECT detail FROM audit WHERE walletId = ? AND event = 'money_burner.burned'`).all(walletId) as { detail: string }[];
  if (!rows.length) return null;
  const d = JSON.parse(rows[0].detail) as { remainder?: string };
  return d.remainder ?? null;
}

function privateBalance(db: DatabaseSync, walletId: string, asset: string): string {
  const rows = db.prepare(`SELECT amountRaw FROM private_balances WHERE walletId = ? AND asset = ?`).all(walletId, asset) as { amountRaw: string }[];
  return rows.length ? String(rows[0].amountRaw) : '0';
}

async function fundedPrivate(ctx: HandlerContext, key: string, amountRaw: string): Promise<Record<string, unknown> & { id: string }> {
  const w = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const issued = await call(ctx, 'POST', `wallets/${w.id}/deposit-address`, { bearer: key, body: {} });
  assert.equal(issued.status, 201, JSON.stringify(issued.value));
  chain.inbound = { amount: Number(amountRaw) };
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  chain.inbound = null;
  return w as Record<string, unknown> & { id: string };
}

// ---------- catalogue ----------

test('slate catalogue: 27 types on the merged line — burner-v2, money-burner and envelope are in the source of truth', () => {
  const types = WALLET_TYPE_INFO.map((t) => t.type);
  assert.equal(types.length, 27); // 25 on the pay-engine line; +deep on the merged ship line; +receive on the receive-privacy pass (2026-12-24)
  for (const t of ['burner-v2', 'money-burner', 'envelope']) assert.ok(types.includes(t as never), t);
  const env = WALLET_TYPE_INFO.find((t) => t.type === 'envelope');
  assert.ok(env && env.summary.includes(ENVELOPE_PRIVACY_STATEMENT), 'the privacy statement ships in the type summary verbatim');
});

// ---------- burner-v2 ----------

test('burner-v2: birth requirements refuse by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const noTtl = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner-v2', network: 'devnet', return_address: RETURN_ADDR, policy: {} } });
  assert.equal(noTtl.status, 400);
  assert.equal((noTtl.value as { code?: string }).code, 'BURNER_V2_TTL_REQUIRED');
  const noReturn = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner-v2', network: 'devnet', ttl_seconds: 600, policy: {} } });
  assert.equal(noReturn.status, 400);
  assert.equal((noReturn.value as { code?: string }).code, 'BURNER_V2_RETURN_REQUIRED');
  const approval = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'burner-v2', network: 'devnet', ttl_seconds: 600, return_address: RETURN_ADDR, policy: { require_approval: true } } });
  assert.equal(approval.status, 400);
  assert.equal((approval.value as { code?: string }).code, 'BURNER_V2_APPROVAL_UNSUPPORTED');
});

test('burner-v2: the one spend executes — and the wallet burns in the same act', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'burner-v2', network: 'devnet', ttl_seconds: 3600, return_address: RETURN_ADDR, policy: { spend_cap_raw: '10000000000' } });
  assert.ok(secretPacket(db, w.id).length > 0, 'born holding a sealed secret');

  // Funded with 1 SOL on the stubbed chain. The spend sends
  // 400,000,000 out; the sweep then sends the remainder minus
  // the fee reserve home; after both sends the wallet reads at
  // exactly the reserve.
  chain.balances.set(w.address, 1_000_000_000);
  chain.sendEffects.push(() => chain.balances.set(w.address, 600_000_000));
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));

  const spend = await call(ctx, 'POST', `wallets/${w.id}/spend`, { bearer: key, body: { to: DEST_ADDR, amount: '400000000' } });
  assert.equal(spend.status, 200, JSON.stringify(spend.value));
  const sv = spend.value as { burned?: boolean; remainder_signatures?: string[] };
  assert.equal(sv.burned, true);
  assert.equal((sv.remainder_signatures ?? []).length, 1, 'the remainder swept home in the same act');

  // The secret is destroyed and the tombstone stands.
  assert.equal(secretPacket(db, w.id), '', 'secret packet wiped');
  assert.ok(walletRow(db, w.id).deletedAt, 'tombstone stamped');
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal((view.value as { status: string }).status, 'burned');

  const events = auditEvents(db, w.id);
  assert.ok(events.includes('burner_v2.burned'), 'the burn is chained');
  assert.ok(events.includes('wallet.transfer_built'), 'the spend is chained');

  // Nothing spends twice: the spend door and every generic door refuse.
  const again = await call(ctx, 'POST', `wallets/${w.id}/spend`, { bearer: key, body: { to: DEST_ADDR, amount: '1' } });
  assert.equal(again.status, 410, 'a burned wallet is gone');
});

test('burner-v2: generic doors refuse by name while armed; export refuses always', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'burner-v2', network: 'devnet', ttl_seconds: 3600, return_address: RETURN_ADDR, policy: { spend_cap_raw: '10000000000' } });

  const transfer = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: DEST_ADDR, amount: '1000', sign: true, submit: true } });
  assert.equal(transfer.status, 409);
  assert.equal((transfer.value as { code?: string }).code, 'BURNER_V2_ONE_SHOT');

  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 403);
  assert.equal((exp.value as { code?: string }).code, 'BURNER_V2_NO_EXPORT');

  const del = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 409);
  assert.equal((del.value as { code?: string }).code, 'BURNER_V2_BURN_ONLY');

  // Message signing stays open until the burn — it moves no value.
  const msg = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'this address is mine, once' } });
  assert.equal(msg.status, 200, JSON.stringify(msg.value));
});

test('burner-v2: expiry burns through the standing sweep — remainder home, secret destroyed', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'burner-v2', network: 'devnet', ttl_seconds: 60, return_address: RETURN_ADDR, policy: { spend_cap_raw: '10000000000' } });
  chain.balances.set(w.address, 300_000_000);
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);

  const burned = await sweepOneShotBurns(ctx, Date.now());
  assert.equal(burned, 1);
  assert.equal(secretPacket(db, w.id), '');
  const events = auditEvents(db, w.id);
  assert.ok(events.includes('burner_v2.burned'), 'expiry burn chained');
});

test('burner-v2: an unprovable remainder stands burn_pending — the key is NOT destroyed on a guess', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'burner-v2', network: 'devnet', ttl_seconds: 3600, return_address: RETURN_ADDR, policy: { spend_cap_raw: '10000000000' } });
  chain.balances.set(w.address, 1_000_000_000);
  chain.sendEffects.push(() => { chain.failBalanceReads = true; });

  const spend = await call(ctx, 'POST', `wallets/${w.id}/spend`, { bearer: key, body: { to: DEST_ADDR, amount: '400000000' } });
  assert.equal(spend.status, 200, JSON.stringify(spend.value));
  const sv = spend.value as { burned?: boolean; burn_pending?: boolean };
  assert.equal(sv.burned, false);
  assert.equal(sv.burn_pending, true);
  assert.ok(secretPacket(db, w.id).length > 0, 'the secret survives an unproven burn');
  assert.ok(auditEvents(db, w.id).includes('burner_v2.burn_pending'), 'the pending burn is chained');

  // The road recovers; the standing sweep finishes the burn.
  chain.failBalanceReads = false;
  chain.balances.set(w.address, 600_000_000);
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));
  const meta = JSON.parse(String(walletRow(db, w.id).meta)) as { one_shot: { burn_pending_at: number } };
  void meta;
  db.prepare(`UPDATE wallets SET meta = json_set(meta, '$.one_shot.burn_pending_at', ?) WHERE id = ?`).run(Date.now() - 11 * 60_000, w.id);
  const burned = await sweepOneShotBurns(ctx, Date.now());
  assert.equal(burned, 1);
  assert.equal(secretPacket(db, w.id), '');
  assert.ok(auditEvents(db, w.id).includes('burner_v2.burned'));
});

// ---------- money-burner ----------

test('money-burner: birth validation refuses by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const neither = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'money-burner', network: 'devnet', policy: {} } });
  assert.equal(neither.status, 400);
  assert.equal((neither.value as { code?: string }).code, 'MONEY_BURNER_DESTINATION_REQUIRED');
  const both = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, pay_to_wallet_id: 'wal_whatever', policy: {} } });
  assert.equal(both.status, 400);
  assert.equal((both.value as { code?: string }).code, 'MONEY_BURNER_DESTINATION_REQUIRED');
  const destroyToken = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, asset: USDC, remainder: 'destroy', policy: {} } });
  assert.equal(destroyToken.status, 400);
  assert.equal((destroyToken.value as { code?: string }).code, 'MONEY_BURNER_DESTROY_TOKEN');
  const noReturn = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, remainder: 'return', policy: {} } });
  assert.equal(noReturn.status, 400);
  assert.equal((noReturn.value as { code?: string }).code, 'MONEY_BURNER_RETURN_REQUIRED');
  const ttlNoReturn = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, remainder: 'destroy', ttl_seconds: 600, policy: {} } });
  assert.equal(ttlNoReturn.status, 400);
  assert.equal((ttlNoReturn.value as { code?: string }).code, 'MONEY_BURNER_RETURN_REQUIRED');
  const approval = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, return_address: RETURN_ADDR, policy: { require_approval: true } } });
  assert.equal(approval.status, 400);
  assert.equal((approval.value as { code?: string }).code, 'MONEY_BURNER_APPROVAL_UNSUPPORTED');
});

test('money-burner: fire pays the one destination, returns the remainder, and burns', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, amount_raw: '200000000',
    remainder: 'return', return_address: RETURN_ADDR, policy: { spend_cap_raw: '10000000000' },
  });
  seedChainState(db, w.id, 500_000_000);
  chain.balances.set(w.address, 500_000_000);
  chain.sendEffects.push(() => chain.balances.set(w.address, 300_000_000)); // payment out
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));       // remainder home

  const fire = await call(ctx, 'POST', `wallets/${w.id}/fire`, { bearer: key, body: {} });
  assert.equal(fire.status, 200, JSON.stringify(fire.value));
  const fv = fire.value as { fired?: boolean; burned?: boolean; payment?: { to: string; amount: string }; remainder_signatures?: string[] };
  assert.equal(fv.fired, true);
  assert.equal(fv.burned, true);
  assert.equal(fv.payment?.to, DEST_ADDR);
  assert.equal(fv.payment?.amount, '200000000');
  assert.equal((fv.remainder_signatures ?? []).length, 1);
  assert.equal(burnedDisposition(db, w.id), 'return');

  assert.equal(secretPacket(db, w.id), '');
  const events = auditEvents(db, w.id);
  assert.ok(events.includes('money_burner.fired'));
  assert.ok(events.includes('money_burner.burned'));

  const again = await call(ctx, 'POST', `wallets/${w.id}/fire`, { bearer: key, body: {} });
  assert.equal(again.status, 410, 'a fired-and-burned wallet is gone');
});

test('money-burner: destroy terms send the remainder to the incinerator', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, amount_raw: '100000000',
    remainder: 'destroy', policy: { spend_cap_raw: '10000000000' },
  });
  seedChainState(db, w.id, 250_000_000);
  chain.balances.set(w.address, 250_000_000);
  chain.sendEffects.push(() => chain.balances.set(w.address, 150_000_000));
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));
  const fire = await call(ctx, 'POST', `wallets/${w.id}/fire`, { bearer: key, body: {} });
  assert.equal(fire.status, 200, JSON.stringify(fire.value));
  const fv = fire.value as { burned?: boolean; remainder_signatures?: string[] };
  assert.equal(fv.burned, true);
  assert.equal(burnedDisposition(db, w.id), 'destroy');
  assert.equal((fv.remainder_signatures ?? []).length, 1);
  assert.ok(auditEvents(db, w.id).includes('money_burner.burned'));
  void INCINERATOR;
});

test('money-burner: while armed, every other door refuses by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, return_address: RETURN_ADDR,
    policy: { spend_cap_raw: '10000000000' },
  });
  const transfer = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: STRANGER_ADDR, amount: '1000', sign: true, submit: true } });
  assert.equal(transfer.status, 409);
  assert.equal((transfer.value as { code?: string }).code, 'MONEY_BURNER_ARMED');
  const msg = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'hello' } });
  assert.equal(msg.status, 409);
  assert.equal((msg.value as { code?: string }).code, 'MONEY_BURNER_ARMED');
  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 403);
  assert.equal((exp.value as { code?: string }).code, 'MONEY_BURNER_NO_EXPORT');
  const del = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 409);
  assert.equal((del.value as { code?: string }).code, 'MONEY_BURNER_BURN_ONLY');
});

test('money-burner: unread kept state refuses the fire — the amount is never guessed', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, return_address: RETURN_ADDR,
    policy: { spend_cap_raw: '10000000000' },
  });
  chain.failBalanceReads = true;
  const fire = await call(ctx, 'POST', `wallets/${w.id}/fire`, { bearer: key, body: {} });
  assert.equal(fire.status, 503);
  assert.equal((fire.value as { code?: string }).code, 'MONEY_BURNER_STATE_UNREAD');
});

test('money-burner: underfunded refuses naming the numbers; an unfired expiry returns everything and burns', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'money-burner', network: 'devnet', pay_to: DEST_ADDR, amount_raw: '900000000',
    remainder: 'return', return_address: RETURN_ADDR, ttl_seconds: 60,
    policy: { spend_cap_raw: '10000000000' },
  });
  seedChainState(db, w.id, 100_000_000);
  chain.balances.set(w.address, 100_000_000);
  const fire = await call(ctx, 'POST', `wallets/${w.id}/fire`, { bearer: key, body: {} });
  assert.equal(fire.status, 409);
  assert.equal((fire.value as { code?: string }).code, 'MONEY_BURNER_UNFUNDED');

  // Expire it: the sweep returns the whole balance and burns.
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));
  db.prepare(`UPDATE wallets SET expiresAt = ? WHERE id = ?`).run(Date.now() - 1000, w.id);
  const burned = await sweepOneShotBurns(ctx, Date.now());
  assert.equal(burned, 1);
  assert.equal(secretPacket(db, w.id), '');
  assert.ok(auditEvents(db, w.id).includes('money_burner.expired_burned'));
});

test('money-burner: fire to a private wallet credits its ledger in the same act', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const priv = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const w = await createWallet(ctx, key, {
    type: 'money-burner', network: 'devnet', pay_to_wallet_id: priv.id, amount_raw: '200000000',
    remainder: 'return', return_address: RETURN_ADDR, policy: { spend_cap_raw: '10000000000' },
  });
  seedChainState(db, w.id, 500_000_000);
  chain.balances.set(w.address, 500_000_000);
  chain.sendEffects.push(() => { chain.balances.set(w.address, 300_000_000); chain.inbound = { amount: 200_000_000 }; });
  chain.sendEffects.push(() => chain.balances.set(w.address, 5_000));

  const fire = await call(ctx, 'POST', `wallets/${w.id}/fire`, { bearer: key, body: {} });
  assert.equal(fire.status, 200, JSON.stringify(fire.value));
  const fv = fire.value as { payment?: { private_credit?: string } };
  assert.equal(fv.payment?.private_credit, 'credited');
  assert.equal(privateBalance(db, priv.id, 'SOL'), '200000000', 'the recipient ledger credited under the detection discipline');
  assert.ok(auditEvents(db, priv.id).includes('deposit.detected'), 'the credit chained on the recipient');
});

// ---------- envelope ----------

test('envelope: seal → open round-trips docs, note and value — with real cryptography', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const vault = await createWallet(ctx, key, { type: 'envelope', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });
  const source = await fundedPrivate(ctx, key, '500000000');
  const recipient = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: { spend_cap_raw: '100000000000' } });

  const docData = Buffer.from('the deed, in full', 'utf8').toString('base64');
  const seal = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: key,
    body: {
      to_wallet_id: recipient.id,
      docs: [{ name: 'deed.txt', mime: 'text/plain', data_base64: docData }],
      note: 'for your eyes only',
      value: { from_wallet_id: source.id, amount_raw: '125000000' },
    },
  });
  assert.equal(seal.status, 201, JSON.stringify(seal.value));
  const sv = seal.value as { envelope: { id: string; state: string } };
  assert.equal(sv.envelope.state, 'sealed');
  const eid = sv.envelope.id;

  // The record shows an envelope moved — never what was inside.
  const recordJson = JSON.stringify(seal.value);
  assert.ok(!recordJson.includes('deed'), 'no doc names on the record');
  assert.ok(!recordJson.includes('125000000'), 'no amount on the record');
  assert.ok(!recordJson.includes('for your eyes'), 'no note on the record');

  // The source ledger debited at seal; the recipient not yet.
  assert.equal(privateBalance(db, source.id, 'SOL'), '375000000');
  assert.equal(privateBalance(db, recipient.id, 'SOL'), '0');

  // Lists show movement, not contents.
  const list = await call(ctx, 'GET', `wallets/${recipient.id}/envelopes`, { bearer: key });
  assert.equal(list.status, 200);
  const items = (list.value as { envelopes: Array<{ id: string; direction: string; state: string }> }).envelopes;
  assert.equal(items.length, 1);
  assert.equal(items[0].direction, 'received');

  // Open with the recipient's key: contents round-trip, ledger credits.
  const open = await call(ctx, 'POST', `wallets/${recipient.id}/envelopes/${eid}/open`, { bearer: key, body: {} });
  assert.equal(open.status, 200, JSON.stringify(open.value));
  const ov = open.value as { contents: { docs: Array<{ name: string; data_base64: string }>; note?: string; value: { amount_raw: string; credited: boolean } | null } };
  assert.equal(ov.contents.docs.length, 1);
  assert.equal(ov.contents.docs[0].name, 'deed.txt');
  assert.equal(Buffer.from(ov.contents.docs[0].data_base64, 'base64').toString('utf8'), 'the deed, in full');
  assert.equal(ov.contents.note, 'for your eyes only');
  assert.equal(ov.contents.value?.amount_raw, '125000000');
  assert.equal(ov.contents.value?.credited, true);
  assert.equal(privateBalance(db, recipient.id, 'SOL'), '125000000');

  const events = auditEvents(db, vault.id);
  assert.ok(events.includes('envelope.sealed'));
  assert.ok(auditEvents(db, recipient.id).includes('envelope.opened'), 'the open chains on the recipient\u2019s trail');
  assert.ok(auditEvents(db, source.id).includes('envelope.value_sealed'));

  // A second open refuses: settled history.
  const again = await call(ctx, 'POST', `wallets/${recipient.id}/envelopes/${eid}/open`, { bearer: key, body: {} });
  assert.equal(again.status, 409);
  assert.equal((again.value as { code?: string }).code, 'ENVELOPE_NOT_SEALED');
});

test('envelope: a wrong key fails the open — chained, and nothing moves', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const vault = await createWallet(ctx, key, { type: 'envelope', network: 'devnet', policy: {} });
  const source = await fundedPrivate(ctx, key, '300000000');
  const recipient = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: {} });
  const bystander = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: {} });

  const seal = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: key,
    body: { to_wallet_id: recipient.id, note: 'sealed', value: { from_wallet_id: source.id, amount_raw: '50000000' } },
  });
  assert.equal(seal.status, 201, JSON.stringify(seal.value));
  const eid = (seal.value as { envelope: { id: string } }).envelope.id;

  // The bystander's wallet in the path is not the recipient: 404.
  const notYours = await call(ctx, 'POST', `wallets/${bystander.id}/envelopes/${eid}/open`, { bearer: key, body: {} });
  assert.equal(notYours.status, 404);

  // Forge the attempt at the storage layer: point a copy of the
  // envelope at the bystander and open it with the bystander's
  // keys — the AEAD open must fail (the cryptography refuses, not
  // a permission check).
  const rows = db.prepare(`SELECT * FROM envelopes WHERE id = ?`).all(eid) as Record<string, unknown>[];
  const row = rows[0];
  db.prepare(`INSERT INTO envelopes(id, accountId, vaultWalletId, fromWalletId, toAccountId, toWalletId, sealed, state, createdAt, openedAt, closedAt)
    VALUES('env_forgery', ?, ?, ?, ?, ?, ?, 'sealed', ?, NULL, NULL)`)
    .run(row.accountId, row.vaultWalletId, row.fromWalletId, row.toAccountId, bystander.id, row.sealed, Date.now());
  const forged = await call(ctx, 'POST', `wallets/${bystander.id}/envelopes/env_forgery/open`, { bearer: key, body: {} });
  assert.equal(forged.status, 403, JSON.stringify(forged.value));
  assert.equal((forged.value as { code?: string }).code, 'ENVELOPE_OPEN_FAILED');
  assert.ok(auditEvents(db, bystander.id).includes('envelope.open_refused'), 'the refused open is chained');
  assert.equal(privateBalance(db, bystander.id, 'SOL'), '0', 'nothing credited');
  assert.equal(privateBalance(db, source.id, 'SOL'), '250000000', 'the holding still stands (source stays debited)');

  // The real recipient still opens cleanly afterwards.
  const open = await call(ctx, 'POST', `wallets/${recipient.id}/envelopes/${eid}/open`, { bearer: key, body: {} });
  assert.equal(open.status, 200, JSON.stringify(open.value));
  assert.equal(privateBalance(db, recipient.id, 'SOL'), '50000000');
});

test('envelope: refuse and recall return the holding to the source ledger', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const vault = await createWallet(ctx, key, { type: 'envelope', network: 'devnet', policy: {} });
  const source = await fundedPrivate(ctx, key, '400000000');
  const recipient = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: {} });

  const seal1 = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: key, body: { to_wallet_id: recipient.id, value: { from_wallet_id: source.id, amount_raw: '100000000' } },
  });
  assert.equal(seal1.status, 201, JSON.stringify(seal1.value));
  const eid1 = (seal1.value as { envelope: { id: string } }).envelope.id;
  assert.equal(privateBalance(db, source.id, 'SOL'), '300000000');
  const refuse = await call(ctx, 'POST', `wallets/${recipient.id}/envelopes/${eid1}/refuse`, { bearer: key, body: {} });
  assert.equal(refuse.status, 200, JSON.stringify(refuse.value));
  assert.equal(privateBalance(db, source.id, 'SOL'), '400000000', 'refusal returned the holding');
  assert.ok(auditEvents(db, source.id).includes('envelope.value_returned'));

  const seal2 = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: key, body: { to_wallet_id: recipient.id, value: { from_wallet_id: source.id, amount_raw: '70000000' } },
  });
  assert.equal(seal2.status, 201, JSON.stringify(seal2.value));
  const eid2 = (seal2.value as { envelope: { id: string } }).envelope.id;
  const recall = await call(ctx, 'POST', `wallets/${vault.id}/envelopes/${eid2}/recall`, { bearer: key, body: {} });
  assert.equal(recall.status, 200, JSON.stringify(recall.value));
  assert.equal(privateBalance(db, source.id, 'SOL'), '400000000', 'recall returned the holding');
  assert.ok(auditEvents(db, vault.id).includes('envelope.recalled'));
});

test('envelope: a tampered holding trips the mismatch alarm — nothing credits, the envelope stays sealed', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const vault = await createWallet(ctx, key, { type: 'envelope', network: 'devnet', policy: {} });
  const source = await fundedPrivate(ctx, key, '200000000');
  const recipient = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: {} });

  const seal = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: key, body: { to_wallet_id: recipient.id, value: { from_wallet_id: source.id, amount_raw: '80000000' } },
  });
  assert.equal(seal.status, 201, JSON.stringify(seal.value));
  const eid = (seal.value as { envelope: { id: string } }).envelope.id;

  db.prepare(`UPDATE envelope_holdings SET amountRaw = '81000000' WHERE envelopeId = ?`).run(eid);
  const open = await call(ctx, 'POST', `wallets/${recipient.id}/envelopes/${eid}/open`, { bearer: key, body: {} });
  assert.equal(open.status, 409);
  assert.equal((open.value as { code?: string }).code, 'ENVELOPE_PAYLOAD_MISMATCH');
  assert.equal(privateBalance(db, recipient.id, 'SOL'), '0', 'nothing credited on a mismatch');
  const rec = await call(ctx, 'GET', `wallets/${recipient.id}/envelopes/${eid}`, { bearer: key });
  assert.equal((rec.value as { envelope: { state: string } }).envelope.state, 'sealed', 'the envelope stays sealed for investigation');
});

test('envelope: cross-account value moves private to private; keyless recipients refuse at seal', async () => {
  const { ctx, db } = makeCtx();
  const keyA = await mintAccount(ctx, 'Sender account');
  const keyB = await mintAccount(ctx, 'Recipient account');
  const vault = await createWallet(ctx, keyA, { type: 'envelope', network: 'devnet', policy: {} });
  const source = await fundedPrivate(ctx, keyA, '150000000');
  const recipient = await createWallet(ctx, keyB, { type: 'private', network: 'devnet', policy: {} });

  const seal = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: keyA, body: { to_wallet_id: recipient.id, note: 'across accounts', value: { from_wallet_id: source.id, amount_raw: '60000000' } },
  });
  assert.equal(seal.status, 201, JSON.stringify(seal.value));
  const eid = (seal.value as { envelope: { id: string } }).envelope.id;

  const open = await call(ctx, 'POST', `wallets/${recipient.id}/envelopes/${eid}/open`, { bearer: keyB, body: {} });
  assert.equal(open.status, 200, JSON.stringify(open.value));
  assert.equal(privateBalance(db, recipient.id, 'SOL'), '60000000');

  const watch = await createWallet(ctx, keyA, { type: 'watch', network: 'devnet', address: STRANGER_ADDR });
  const keyless = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: keyA, body: { to_wallet_id: watch.id, note: 'nowhere to seal to' },
  });
  assert.equal(keyless.status, 409);
  assert.equal((keyless.value as { code?: string }).code, 'ENVELOPE_RECIPIENT_KEYLESS');
});

test('envelope: the source policy judges the seal; the private spend doors name the envelope', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const vault = await createWallet(ctx, key, { type: 'envelope', network: 'devnet', policy: {} });
  const capped = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: { spend_cap_raw: '1000' } });
  const recipient = await createWallet(ctx, key, { type: 'private', network: 'devnet', policy: {} });

  const overCap = await call(ctx, 'POST', `wallets/${vault.id}/envelopes`, {
    bearer: key, body: { to_wallet_id: recipient.id, value: { from_wallet_id: capped.id, amount_raw: '5000' } },
  });
  assert.equal(overCap.status, 403);
  assert.equal((overCap.value as { code?: string }).code, 'WALLET_POLICY_CAP');

  // The private wallet's direct doors still refuse — and their
  // text now names the envelope as the live spend path.
  const direct = await call(ctx, 'POST', `wallets/${capped.id}/transfer/build`, { bearer: key, body: { to: STRANGER_ADDR, amount: '1', sign: true } });
  assert.equal(direct.status, 409);
  assert.equal((direct.value as { code?: string }).code, 'PRIVATE_SPEND_NOT_BUILT');
  assert.ok(String((direct.value as { error?: string }).error ?? '').includes('envelope'), 'the refusal names the envelope path');
});

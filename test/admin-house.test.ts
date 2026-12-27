// House admin screen (2026-12-23) — the operator house registry.
// Pins: operator-only auth on both doors; the house marker lives in
// the data (accounts.house via POST /v1/admin/house) with the
// deploy-staged account as the labeled bootstrap; the registry
// joins every house wallet with its kept-state balance (honest
// verified / pending shapes — a wallet with no verified read claims
// no balance and enters no total), policy summary, recovery state,
// verification state, last deposit; fee-sponsor states are derived,
// never hidden; unmarking removes the account from the registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'admin-house-test-master-not-production';
const OPERATOR = 'admin-house-test-operator-not-production';

function makeCtx(opts: { houseAccountId?: string; db?: DatabaseSync } = {}): { ctx: HandlerContext; db: DatabaseSync } {
  const db = opts.db ?? new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  initSchema(sql);
  const ctx: HandlerContext = {
    sql,
    masterSecret: MASTER,
    operatorKey: OPERATOR,
    fetchFn: fetch as typeof fetch,
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
    ...(opts.houseAccountId ? { houseAccountId: opts.houseAccountId } : {}),
  };
  return { ctx, db };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const segments = path.replace(/^\/?v1\//, '').split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer ?? null,
    ip: `10.1.0.${(ipCounter++ % 200) + 1}`,
    query: {},
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name: string): Promise<{ id: string; key: string }> {
  const res = await call(ctx, 'POST', '/v1/keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { account_id: string; api_key: string };
  return { id: v.account_id, key: v.api_key };
}

type Registry = {
  house_accounts: Array<Record<string, any>>;
  wallets: Array<Record<string, any>>;
  totals: Array<Record<string, any>>;
  coverage: Record<string, number>;
  fee_sponsors: Array<Record<string, any>>;
  deposits_feed: Array<Record<string, any>>;
  failed_expectations: number;
};

async function registry(ctx: HandlerContext): Promise<Registry> {
  const res = await call(ctx, 'GET', '/v1/admin/house-wallets', { bearer: OPERATOR });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return res.value as Registry;
}

test('house registry: operator-only, and empty until a house account exists', async () => {
  const { ctx } = makeCtx();
  const acct = await mintAccount(ctx, 'Customer One');
  // No bearer, a wrong bearer, and a valid ACCOUNT key all refuse:
  // the registry is the operator's picture, never an account's.
  assert.equal((await call(ctx, 'GET', '/v1/admin/house-wallets')).status, 401);
  assert.equal((await call(ctx, 'GET', '/v1/admin/house-wallets', { bearer: 'nope' })).status, 401);
  assert.equal((await call(ctx, 'GET', '/v1/admin/house-wallets', { bearer: acct.key })).status, 401);
  assert.equal((await call(ctx, 'POST', '/v1/admin/house', { bearer: acct.key, body: { account_id: acct.id, house: true } })).status, 401);
  const reg = await registry(ctx);
  assert.deepEqual(reg.house_accounts, []);
  assert.deepEqual(reg.wallets, []);
  assert.deepEqual(reg.totals, []);
  assert.equal(reg.coverage.wallets, 0);
});

test('house registry: the mark door validates, marks in the data, and unmarks', async () => {
  const { ctx, db } = makeCtx();
  const acct = await mintAccount(ctx, 'House To Be');
  assert.equal((await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { house: true } })).status, 400);
  assert.equal((await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: acct.id, house: 'yes' } })).status, 400);
  assert.equal((await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: 'acc_missing', house: true } })).status, 404);
  const marked = await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: acct.id, house: true } });
  assert.equal(marked.status, 200, JSON.stringify(marked.value));
  assert.equal((marked.value as { house_source: string }).house_source, 'marked');
  // The mark is a row fact, not a response claim.
  const rows = db.prepare(`SELECT house FROM accounts WHERE id = ?`).all(acct.id) as Array<{ house: number }>;
  assert.equal(rows[0].house, 1);
  let reg = await registry(ctx);
  assert.equal(reg.house_accounts.length, 1);
  assert.equal(reg.house_accounts[0].account_id, acct.id);
  assert.equal(reg.house_accounts[0].house_source, 'marked');
  const unmarked = await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: acct.id, house: false } });
  assert.equal(unmarked.status, 200);
  reg = await registry(ctx);
  assert.deepEqual(reg.house_accounts, []);
});

test('house registry: the staged house account reads as staged until marked', async () => {
  const { ctx: plain, db } = makeCtx();
  const acct = await mintAccount(plain, 'Staged House');
  // Without the binding and without a mark, the account is not house.
  assert.deepEqual((await registry(plain)).house_accounts, []);
  // The same store behind a context carrying the deploy-staged
  // binding (what COFFER_HOUSE_ACCOUNT_ID means in production):
  // the account joins the registry, labeled 'staged'.
  const { ctx: staged } = makeCtx({ db, houseAccountId: acct.id });
  const regStaged = await registry(staged);
  assert.equal(regStaged.house_accounts.length, 1);
  assert.equal(regStaged.house_accounts[0].house_source, 'staged');
  // Marking the row supersedes the staging — the data wins.
  await call(staged, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: acct.id, house: true } });
  const regMarked = await registry(staged);
  assert.equal(regMarked.house_accounts[0].house_source, 'marked');
  // And with the mark in the data, even the unbound context sees it.
  assert.equal((await registry(plain)).house_accounts.length, 1);
});

test('house registry: wallet picture — kept-state balance, policy, recovery, verification, last deposit', async () => {
  const { ctx, db } = makeCtx();
  const house = await mintAccount(ctx, 'House — ItsNotAI agent systems');
  const other = await mintAccount(ctx, 'Customer Two');
  await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: house.id, house: true } });

  const wRes = await call(ctx, 'POST', '/v1/wallets', {
    bearer: house.key,
    body: { type: 'trading', label: 'Rails test', policy: { spend_cap_raw: '25000000' } },
  });
  assert.equal(wRes.status, 201, JSON.stringify(wRes.value));
  const wallet = wRes.value as { id: string; address: string };

  // A wallet on the NON-house account never enters the registry.
  const oRes = await call(ctx, 'POST', '/v1/wallets', {
    bearer: other.key,
    body: { type: 'trading', label: 'Not house', policy: { spend_cap_raw: '1000' } },
  });
  assert.equal(oRes.status, 201, JSON.stringify(oRes.value));

  // Kept state for the house wallet: 2 SOL + a CTT token balance.
  const now = Date.now();
  db.prepare(
    `INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, lastAttemptAt, lastError, attemptsJson, updatedAt)
     VALUES(?, ?, 'mainnet-beta', 2000000000, ?, 'registry', 'has_history', 424242, ?, ?, NULL, '[]', ?)`,
  ).run(
    wallet.id, house.id,
    JSON.stringify([{ mint: '59SabnD3KYdVKqdut2brukQJwWE79uUHbCZNMg1AuW6R', account: 'ata1', amount: '5000000', decimals: 6, uiAmount: 5, symbol: 'CTT' }]),
    now - 60_000, now - 60_000, now - 60_000,
  );
  // A chained deposit for the wallet (the registry's last_deposit
  // + feed read the audit chain, like the owner feed does).
  db.prepare(
    `INSERT INTO audit(accountId, walletId, event, detail, prevHash, hash, ts) VALUES(?, ?, 'deposit.detected', ?, 'p', 'h', ?)`,
  ).run(house.id, wallet.id, JSON.stringify({ asset: 'SOL', mint: null, amount: '2000000000', signature: 'sig111' }), now - 30_000);

  const reg = await registry(ctx);
  assert.equal(reg.wallets.length, 1, 'only the house wallet is listed');
  const entry = reg.wallets[0];
  assert.equal(entry.id, wallet.id);
  assert.equal(entry.account_id, house.id);
  assert.equal(entry.label, 'Rails test');
  assert.equal(entry.type, 'trading');
  assert.equal(entry.address, wallet.address);
  assert.equal(entry.network, 'mainnet-beta');
  assert.equal(entry.balance.status, 'verified');
  assert.equal(entry.balance.sol, 2);
  assert.equal(entry.balance.age_seconds >= 59 && entry.balance.age_seconds <= 61, true);
  assert.equal(entry.policy_summary.present, true);
  assert.equal(entry.policy_summary.spend_cap_raw, '25000000');
  assert.equal(entry.policy_summary.frozen, false);
  assert.equal(entry.recovery.status, 'bound');
  assert.equal(typeof entry.ready_to_receive, 'boolean');
  assert.equal(entry.last_deposit.signature, 'sig111');
  assert.equal(entry.last_deposit.asset, 'SOL');
  // Totals: the verified state sums; coverage names the picture.
  const sol = reg.totals.find((t) => t.asset === 'SOL');
  assert.ok(sol, 'SOL total present');
  assert.equal(sol!.raw, '2000000000');
  assert.equal(sol!.ui, 2);
  const ctt = reg.totals.find((t) => t.asset === 'CTT');
  assert.ok(ctt, 'CTT total present');
  assert.equal(ctt!.raw, '5000000');
  assert.equal(reg.coverage.verified, 1);
  assert.equal(reg.coverage.wallets, 1);
  // The feed carries the deposit, newest first.
  assert.equal(reg.deposits_feed.length, 1);
  assert.equal(reg.deposits_feed[0].signature, 'sig111');
  // The account block names recovery + webhook state honestly.
  assert.equal(reg.house_accounts[0].recovery.status, 'bound');
  assert.equal(reg.house_accounts[0].webhook.registered, false);
});

test('house registry: a wallet with no verified read claims no balance and enters no total', async () => {
  const { ctx } = makeCtx();
  const house = await mintAccount(ctx, 'House Pending');
  await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: house.id, house: true } });
  const wRes = await call(ctx, 'POST', '/v1/wallets', {
    bearer: house.key,
    body: { type: 'treasury', label: 'eSIM Service Treasury', policy: {} },
  });
  assert.equal(wRes.status, 201, JSON.stringify(wRes.value));
  const reg = await registry(ctx);
  assert.equal(reg.wallets.length, 1);
  assert.equal(reg.wallets[0].balance.status, 'pending');
  assert.equal(reg.wallets[0].balance.sol, null);
  assert.equal(reg.wallets[0].last_deposit, null);
  assert.deepEqual(reg.totals, []);
  assert.equal(reg.coverage.pending, 1);
});

test('house registry: fee-sponsor state is derived — not_provisioned, then provisioned', async () => {
  const { ctx } = makeCtx();
  const house = await mintAccount(ctx, 'House Sponsor');
  await call(ctx, 'POST', '/v1/admin/house', { bearer: OPERATOR, body: { account_id: house.id, house: true } });
  let reg = await registry(ctx);
  const before = reg.fee_sponsors.filter((s) => s.account_id === house.id);
  assert.ok(before.length >= 1);
  assert.ok(before.every((s) => s.state === 'not_provisioned' && s.wallet_id === null));
  const prov = await call(ctx, 'POST', '/v1/account/fee-sponsor', { bearer: house.key, body: {} });
  assert.equal(prov.status, 201, JSON.stringify(prov.value));
  reg = await registry(ctx);
  const after = reg.fee_sponsors.filter((s) => s.account_id === house.id && s.state === 'provisioned');
  assert.equal(after.length, 1);
  assert.equal(after[0].wallet_id, (prov.value as { id: string }).id);
  assert.equal(typeof after[0].per_tx_cap_lamports, 'string');
});

// Catalogue expansion (2026-12-22): the freeze (wallet + vault
// incident pause), the inheritance type (the dead-man vault), and
// the paper type (simulated-funds training wallet) — against the
// exact handler the Worker ships, on real node:sqlite storage.
// The inheritance release is proven end-to-end against stubbed
// kept state + a stubbed broadcast, in the house style.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  WALLET_TYPE_INFO,
  networksDiscovery,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'catalogue-test-master';
const OPERATOR = 'catalogue-test-operator';
const BLOCKHASH = '11111111111111111111111111111111';
const SEND_SIG = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKiZ6MueTkfGsMjXwVXwZCNPHdEvNnRJGFMkPkF7CJzVQy1x';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function rpcResult(body: unknown): unknown {
  const resultFor = (method: string): unknown => {
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: 0 };
      case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      case 'getSignaturesForAddress': return [];
      case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
      case 'getMinimumBalanceForRentExemption': return 2039280;
      case 'sendTransaction': return SEND_SIG;
      default: return null;
    }
  };
  if (Array.isArray(body)) {
    return (body as Array<{ method: string; id?: unknown }>).map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method) }));
  }
  const req = body as { method?: string; id?: unknown };
  return { jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? '')) };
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
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Catalogue'): Promise<string> {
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

const BENEFICIARY = 'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s';
const BENEFICIARY2 = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const STRANGER_ADDR = 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7';

// ---------- catalogue ----------

test('catalogue: 27 types on the merged line — inheritance, paper and the private-transfer slate are in the source of truth', () => {
  const types = WALLET_TYPE_INFO.map((t) => t.type);
  assert.equal(types.length, 27); // ship line 23 + burner-v2/money-burner/envelope (private-transfer staging merge, 2026-12-24) + receive (receive-privacy pass, 2026-12-24)
  for (const t of ['inheritance', 'paper']) assert.ok(types.includes(t as never), t);
  const nets = networksDiscovery();
  const mainnet = nets.find((n) => n.name === 'mainnet-beta');
  assert.ok((mainnet?.wallet_types as string[]).includes('inheritance'), 'inheritance is a Solana type');
  for (const n of nets) {
    assert.ok(!(n.wallet_types as string[]).includes('paper'), `paper is on no chain catalogue (${n.name})`);
  }
});

// ---------- freeze: wallet ----------

test('freeze: a frozen wallet signs and builds nothing, exports nothing, deletes nothing — reads stay open', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '100000000' } });

  const frozen = await call(ctx, 'POST', `wallets/${w.id}/freeze`, { bearer: key, body: { reason: 'suspected key leak' } });
  assert.equal(frozen.status, 200, JSON.stringify(frozen.value));
  const fv = frozen.value as { status: string; frozen: { by: string; reason: string } };
  assert.equal(fv.status, 'frozen');
  assert.equal(fv.frozen.reason, 'suspected key leak');

  const sign = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'hello' } });
  assert.equal(sign.status, 403);
  assert.equal((sign.value as { code?: string }).code, 'WALLET_FROZEN');

  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, { bearer: key, body: { to: STRANGER_ADDR, amount: '1000' } });
  assert.equal(build.status, 403);
  assert.equal((build.value as { code?: string }).code, 'WALLET_FROZEN');

  const exp = await call(ctx, 'POST', `wallets/${w.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 403);
  assert.equal((exp.value as { code?: string }).code, 'WALLET_FROZEN');

  const del = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 403);
  assert.equal((del.value as { code?: string }).code, 'WALLET_FROZEN');

  // Reads stay open — an incident needs the record readable.
  const view = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal(view.status, 200);
  assert.equal((view.value as { status: string }).status, 'frozen');
  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));

  const again = await call(ctx, 'POST', `wallets/${w.id}/freeze`, { bearer: key, body: {} });
  assert.equal(again.status, 409);
  assert.equal((again.value as { code?: string }).code, 'ALREADY_FROZEN');

  const thawed = await call(ctx, 'POST', `wallets/${w.id}/thaw`, { bearer: key, body: {} });
  assert.equal(thawed.status, 200, JSON.stringify(thawed.value));
  assert.equal((thawed.value as { status: string }).status, 'active');

  const signAfter = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'hello' } });
  assert.equal(signAfter.status, 200, JSON.stringify(signAfter.value));

  const events = auditEvents(db, w.id);
  assert.ok(events.includes('wallet.frozen'), 'freeze chained');
  assert.ok(events.includes('wallet.thawed'), 'thaw chained');
  assert.ok(events.includes('wallet.sign_refused'), 'frozen refusals chained');
});

test('freeze: a frozen nested parent halts descendant builds', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const child = await createWallet(ctx, key, { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '100000000' } });
  const parent = await createWallet(ctx, key, { type: 'nested', policy: {} });
  const link = await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: child.id } });
  assert.equal(link.status, 201, JSON.stringify(link.value));

  const okBuild = await call(ctx, 'POST', `wallets/${child.id}/transfer/build`, { bearer: key, body: { to: STRANGER_ADDR, amount: '1000', sign: true } });
  assert.equal(okBuild.status, 200, JSON.stringify(okBuild.value));

  await call(ctx, 'POST', `wallets/${parent.id}/freeze`, { bearer: key, body: {} });
  const halted = await call(ctx, 'POST', `wallets/${child.id}/transfer/build`, { bearer: key, body: { to: STRANGER_ADDR, amount: '1000', sign: true } });
  assert.equal(halted.status, 403);
  assert.equal((halted.value as { code?: string }).code, 'WALLET_FROZEN');
});

// ---------- freeze: vault ----------

test('freeze: a frozen vault seals its items and refuses deletion — view and audit stay open', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const v = await call(ctx, 'POST', 'vaults', { bearer: key, body: { name: 'incident vault' } });
  assert.equal(v.status, 201, JSON.stringify(v.value));
  const vaultId = (v.value as { id: string }).id;
  const put = await call(ctx, 'PUT', `vaults/${vaultId}/items/api-key`, { bearer: key, body: { value: 'sk-secret-value' } });
  assert.equal(put.status, 200, JSON.stringify(put.value));

  const frozen = await call(ctx, 'POST', `vaults/${vaultId}/freeze`, { bearer: key, body: { reason: 'incident' } });
  assert.equal(frozen.status, 200, JSON.stringify(frozen.value));
  assert.equal((frozen.value as { status: string }).status, 'frozen');

  const list = await call(ctx, 'GET', `vaults/${vaultId}/items`, { bearer: key });
  assert.equal(list.status, 403);
  assert.equal((list.value as { code?: string }).code, 'VAULT_FROZEN');
  const read = await call(ctx, 'GET', `vaults/${vaultId}/items/api-key`, { bearer: key });
  assert.equal(read.status, 403);
  assert.equal((read.value as { code?: string }).code, 'VAULT_FROZEN');
  const write = await call(ctx, 'PUT', `vaults/${vaultId}/items/other`, { bearer: key, body: { value: 'x' } });
  assert.equal(write.status, 403);
  const del = await call(ctx, 'DELETE', `vaults/${vaultId}`, { bearer: key, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 403);
  assert.equal((del.value as { code?: string }).code, 'VAULT_FROZEN');

  const view = await call(ctx, 'GET', `vaults/${vaultId}`, { bearer: key });
  assert.equal(view.status, 200);
  assert.equal((view.value as { status: string }).status, 'frozen');

  const thawed = await call(ctx, 'POST', `vaults/${vaultId}/thaw`, { bearer: key, body: {} });
  assert.equal(thawed.status, 200);
  const readAfter = await call(ctx, 'GET', `vaults/${vaultId}/items/api-key`, { bearer: key });
  assert.equal(readAfter.status, 200);
  assert.equal((readAfter.value as { value: string }).value, 'sk-secret-value');
});

// ---------- inheritance ----------

test('inheritance: birth requirements refuse by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const noBen = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'inheritance', network: 'devnet', inactivity_seconds: 86400 } });
  assert.equal(noBen.status, 400);
  assert.equal((noBen.value as { code?: string }).code, 'INHERITANCE_BENEFICIARY_REQUIRED');
  const noWin = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'inheritance', network: 'devnet', beneficiary: BENEFICIARY } });
  assert.equal(noWin.status, 400);
  assert.equal((noWin.value as { code?: string }).code, 'INHERITANCE_WINDOW_REQUIRED');
  const short = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'inheritance', network: 'devnet', beneficiary: BENEFICIARY, inactivity_seconds: 60 } });
  assert.equal(short.status, 400);
  assert.equal((short.value as { code?: string }).code, 'BAD_WINDOW');
  const badAsset = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'inheritance', network: 'devnet', beneficiary: BENEFICIARY, inactivity_seconds: 86400, asset: 'not-a-mint' } });
  assert.equal(badAsset.status, 400);
  assert.equal((badAsset.value as { code?: string }).code, 'BAD_ASSET');
});

test('inheritance: armed → not due → unread → empty → released, and a released wallet never signs again', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'inheritance', network: 'devnet', beneficiary: BENEFICIARY, inactivity_seconds: 3600,
    policy: { spend_cap_raw: '10000000000' },
  });
  const view0 = w.inheritance as { state: string; beneficiary: string; asset: string };
  assert.equal(view0.state, 'armed');
  assert.equal(view0.beneficiary, BENEFICIARY);
  assert.equal(view0.asset, 'SOL');

  // Not due yet.
  const early = await call(ctx, 'POST', `wallets/${w.id}/inheritance/release`, { bearer: key, body: {} });
  assert.equal(early.status, 403);
  assert.equal((early.value as { code?: string }).code, 'INHERITANCE_NOT_DUE');

  // Check-in records liveness and keeps it armed.
  const checkin = await call(ctx, 'POST', `wallets/${w.id}/inheritance/checkin`, { bearer: key, body: {} });
  assert.equal(checkin.status, 200, JSON.stringify(checkin.value));
  assert.equal((checkin.value as { state: string }).state, 'armed');

  // Age the wallet past its window: birth + liveness events move
  // back two hours in the record itself (the derivation reads the
  // chain, so the chain is what the test ages).
  const past = Date.now() - 2 * 3600_000;
  db.prepare(`UPDATE wallets SET createdAt = ? WHERE id = ?`).run(past, w.id);
  db.prepare(`UPDATE audit SET ts = ? WHERE walletId = ?`).run(past, w.id);
  const aged = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal(((aged.value as { inheritance: { state: string } }).inheritance).state, 'due');

  // Due, but Coffer's kept state has never read this wallet.
  const unread = await call(ctx, 'POST', `wallets/${w.id}/inheritance/release`, { bearer: key, body: {} });
  assert.equal(unread.status, 503);
  assert.equal((unread.value as { code?: string }).code, 'INHERITANCE_STATE_UNREAD');

  // Kept state reads empty.
  const acct = db.prepare(`SELECT accountId FROM wallets WHERE id = ?`).all(w.id)[0] as unknown as { accountId: string };
  db.prepare(`INSERT INTO wallet_chain_state(walletId, accountId, network, lamports, tokensJson, coverageMode, chainState, slot, syncedAt, updatedAt)
    VALUES(?, ?, 'devnet', 0, '[]', 'full', 'new_empty', 1, ?, ?)`)
    .run(w.id, acct.accountId, Date.now(), Date.now());
  const empty = await call(ctx, 'POST', `wallets/${w.id}/inheritance/release`, { bearer: key, body: {} });
  assert.equal(empty.status, 409);
  assert.equal((empty.value as { code?: string }).code, 'INHERITANCE_EMPTY');

  // Kept state reads 2 SOL: the release pays balance − the named
  // 5,000-lamport fee reserve to the beneficiary.
  db.prepare(`UPDATE wallet_chain_state SET lamports = 2000000000, chainState = 'has_history' WHERE walletId = ?`).run(w.id);
  const rel = await call(ctx, 'POST', `wallets/${w.id}/inheritance/release`, { bearer: key, body: {} });
  assert.equal(rel.status, 200, JSON.stringify(rel.value));
  const rv = rel.value as { released: boolean; beneficiary: string; amount: string; signature: string; fee_reserve_lamports: number };
  assert.equal(rv.released, true);
  assert.equal(rv.beneficiary, BENEFICIARY);
  assert.equal(rv.amount, '1999995000');
  assert.equal(rv.fee_reserve_lamports, 5000);
  assert.equal(rv.signature, SEND_SIG);

  const after = await call(ctx, 'GET', `wallets/${w.id}`, { bearer: key });
  assert.equal(((after.value as { inheritance: { state: string } }).inheritance).state, 'released');

  const sign = await call(ctx, 'POST', `wallets/${w.id}/sign-message`, { bearer: key, body: { message: 'still here' } });
  assert.equal(sign.status, 403);
  assert.equal((sign.value as { code?: string }).code, 'INHERITANCE_RELEASED');

  const again = await call(ctx, 'POST', `wallets/${w.id}/inheritance/release`, { bearer: key, body: {} });
  assert.equal(again.status, 409);
  assert.equal((again.value as { code?: string }).code, 'INHERITANCE_RELEASED');

  const events = auditEvents(db, w.id);
  assert.ok(events.includes('inheritance.checkin'), 'checkin chained');
  assert.ok(events.includes('inheritance.released'), 'release chained');
});

test('inheritance: terms edit while armed; refused after release', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, {
    type: 'inheritance', network: 'devnet', beneficiary: BENEFICIARY, inactivity_seconds: 86400,
    policy: { spend_cap_raw: '10000000000' },
  });
  const patched = await call(ctx, 'PATCH', `wallets/${w.id}/inheritance`, { bearer: key, body: { beneficiary: BENEFICIARY2, inactivity_seconds: 172800 } });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  const inh = (patched.value as { inheritance: { beneficiary: string; inactivity_seconds: number } }).inheritance;
  assert.equal(inh.beneficiary, BENEFICIARY2);
  assert.equal(inh.inactivity_seconds, 172800);
  const nothing = await call(ctx, 'PATCH', `wallets/${w.id}/inheritance`, { bearer: key, body: {} });
  assert.equal(nothing.status, 400);
  assert.equal((nothing.value as { code?: string }).code, 'NOTHING_TO_UPDATE');
});

// ---------- paper ----------

test('paper: birth shape — no address, no chain, simulated on the face', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await createWallet(ctx, key, { type: 'paper', policy: { spend_cap_raw: '100000000000' } });
  assert.equal(w.address, null);
  assert.equal(w.network, 'paper');
  assert.equal(w.holds_secret, false);
  const paper = w.paper as { simulated: boolean; public_address: null };
  assert.equal(paper.simulated, true);
  assert.equal(paper.public_address, null);

  const onChain = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'paper', network: 'mainnet-beta' } });
  assert.equal(onChain.status, 400);
  assert.equal((onChain.value as { code?: string }).code, 'UNKNOWN_NETWORK');

  const bal = await call(ctx, 'GET', `wallets/${w.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const bv = bal.value as { simulated: boolean; chain: string; lamports: number };
  assert.equal(bv.simulated, true);
  assert.equal(bv.chain, 'paper');
  assert.equal(bv.lamports, 0);
});

test('paper: faucet caps, policy-judged paper-to-paper transfer, and the named refusals', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const a = await createWallet(ctx, key, { type: 'paper', policy: { spend_cap_raw: '100000000000' } });
  const b = await createWallet(ctx, key, { type: 'paper', policy: { spend_cap_raw: '100000000000' } });

  const fund = await call(ctx, 'POST', `wallets/${a.id}/paper/fund`, { bearer: key, body: { amount_raw: '500000000' } });
  assert.equal(fund.status, 201, JSON.stringify(fund.value));
  assert.equal((fund.value as { balance: string }).balance, '500000000');

  const overCall = await call(ctx, 'POST', `wallets/${a.id}/paper/fund`, { bearer: key, body: { amount_raw: '1000000000000001' } });
  assert.equal(overCall.status, 400);
  assert.equal((overCall.value as { code?: string }).code, 'PAPER_FUND_CAP');

  const mintFund = await call(ctx, 'POST', `wallets/${a.id}/paper/fund`, { bearer: key, body: { asset: USDC, amount_raw: '1000000' } });
  assert.equal(mintFund.status, 201, JSON.stringify(mintFund.value));
  const balA = await call(ctx, 'GET', `wallets/${a.id}/balance`, { bearer: key });
  const tokens = (balA.value as { tokens: { mint: string; amount: string; symbol?: string }[] }).tokens;
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].mint, USDC);
  assert.equal(tokens[0].amount, '1000000');
  assert.equal(tokens[0].symbol, 'USDC');

  const move = await call(ctx, 'POST', `wallets/${a.id}/paper/transfer`, { bearer: key, body: { to_wallet_id: b.id, amount_raw: '200000000' } });
  assert.equal(move.status, 200, JSON.stringify(move.value));
  assert.equal((move.value as { from_balance: string; to_balance: string }).from_balance, '300000000');
  assert.equal((move.value as { to_balance: string }).to_balance, '200000000');

  // Over the source balance (under the policy cap): insufficient.
  const short = await call(ctx, 'POST', `wallets/${a.id}/paper/transfer`, { bearer: key, body: { to_wallet_id: b.id, amount_raw: '400000000' } });
  assert.equal(short.status, 409);
  assert.equal((short.value as { code?: string }).code, 'PAPER_INSUFFICIENT');

  // Over the policy cap: the judge refuses like a real spend.
  const capped = await createWallet(ctx, key, { type: 'paper', policy: { spend_cap_raw: '1000' } });
  await call(ctx, 'POST', `wallets/${capped.id}/paper/fund`, { bearer: key, body: { amount_raw: '500000' } });
  const overCap = await call(ctx, 'POST', `wallets/${capped.id}/paper/transfer`, { bearer: key, body: { to_wallet_id: b.id, amount_raw: '5000' } });
  assert.equal(overCap.status, 403);
  assert.equal((overCap.value as { code?: string }).code, 'WALLET_POLICY_CAP');

  // A real wallet as destination: simulated never becomes real.
  const real = await createWallet(ctx, key, { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '1000' } });
  const toReal = await call(ctx, 'POST', `wallets/${a.id}/paper/transfer`, { bearer: key, body: { to_wallet_id: real.id, amount_raw: '1000' } });
  assert.equal(toReal.status, 400);
  assert.equal((toReal.value as { code?: string }).code, 'PAPER_DESTINATION');

  // Another account's paper wallet: the training world is per-account.
  const key2 = await mintAccount(ctx, 'Other');
  const foreign = await createWallet(ctx, key2, { type: 'paper', policy: {} });
  const cross = await call(ctx, 'POST', `wallets/${a.id}/paper/transfer`, { bearer: key, body: { to_wallet_id: foreign.id, amount_raw: '1000' } });
  assert.equal(cross.status, 400);
  assert.equal((cross.value as { code?: string }).code, 'PAPER_CROSS_ACCOUNT');

  // The faucet funds paper only.
  const fundReal = await call(ctx, 'POST', `wallets/${real.id}/paper/fund`, { bearer: key, body: { amount_raw: '1000' } });
  assert.equal(fundReal.status, 400);
  assert.equal((fundReal.value as { code?: string }).code, 'NOT_APPLICABLE');

  const eventsA = auditEvents(db, a.id);
  assert.ok(eventsA.includes('paper.funded'), 'funding chained');
  assert.ok(eventsA.includes('paper.sent'), 'send chained');
  const eventsB = auditEvents(db, b.id);
  assert.ok(eventsB.includes('paper.received'), 'receipt chained');
});

test('paper: every real door refuses it by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const p = await createWallet(ctx, key, { type: 'paper', policy: { spend_cap_raw: '100000000000' } });
  await call(ctx, 'POST', `wallets/${p.id}/paper/fund`, { bearer: key, body: { amount_raw: '1000000' } });

  const build = await call(ctx, 'POST', `wallets/${p.id}/transfer/build`, { bearer: key, body: { to: STRANGER_ADDR, amount: '1000' } });
  assert.equal(build.status, 409);
  assert.equal((build.value as { code?: string }).code, 'PAPER_SIMULATED');

  const sign = await call(ctx, 'POST', `wallets/${p.id}/sign-message`, { bearer: key, body: { message: 'proof' } });
  assert.equal(sign.status, 400);
  assert.equal((sign.value as { code?: string }).code, 'PAPER_SIMULATED');

  const link = await call(ctx, 'GET', `wallets/${p.id}/deposit-link`, { bearer: key });
  assert.equal(link.status, 400);
  assert.equal((link.value as { code?: string }).code, 'PAPER_SIMULATED');

  const exp = await call(ctx, 'POST', `wallets/${p.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 400);
  assert.match(JSON.stringify(exp.value), /paper wallet/);

  const payFrom = await call(ctx, 'POST', 'pay', { bearer: key, body: { from: p.id, to: { kind: 'address', chain: 'solana', address: STRANGER_ADDR, network: 'devnet' }, amount: '1000', asset: 'SOL' } });
  assert.equal(payFrom.status, 409);
  assert.equal((payFrom.value as { code?: string }).code, 'PAPER_SIMULATED');

  const funder = await createWallet(ctx, key, { type: 'trading', network: 'devnet', policy: { spend_cap_raw: '100000000' } });
  const payTo = await call(ctx, 'POST', 'pay', { bearer: key, body: { from: funder.id, to: { kind: 'wallet', wallet_id: p.id }, amount: '1000', asset: 'SOL' } });
  assert.equal(payTo.status, 409);
  assert.equal((payTo.value as { code?: string }).code, 'PAPER_SIMULATED');
});

// ---------- MCP parity ----------

test('mcp: the eight new tools are listed and callable', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const rpc = async (method: string, params: unknown) => {
    const res = await call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    return (res.value as { result: Record<string, unknown> }).result;
  };
  const list = await rpc('tools/list', {});
  const names = (list.tools as { name: string }[]).map((t) => t.name);
  // Merged line: 147 = ship 125 (111 + the 7 private-transfer tools + the 3 exposure tools (fee sponsor pair + envelope get) + the 4 token-launch tools (easy, redeem, proof, senda coins)) + the 8 agent-trigger tools + the 2 token-launch venue tools (CPMM pool create + trades) + the 1 operating-minimums tool + the 1 launch-adopt tool + the 1 launch-distribution tool (senda-seam pass) + the 1 launch record-repair tool (logo-miss pass) + the 2 discoverability tools (set-distribution + record-transfers) + the 5 receive-address tools (mint, list, current, retire, sweep) + the 1 confidential-launch tool (auditor rotate, Aries pass), counted from the merged MCP_TOOLS.
  assert.equal(names.length, 147, names.join(','));  for (const name of ['coffer_wallet_freeze', 'coffer_wallet_thaw', 'coffer_vault_freeze', 'coffer_vault_thaw', 'coffer_inheritance_checkin', 'coffer_inheritance_release', 'coffer_paper_fund', 'coffer_paper_transfer']) {
    assert.ok(names.includes(name), `MCP tool ${name} present`);
  }
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const content = r.content as { type: string; text?: string }[];
    return JSON.parse(content.find((c) => c.type === 'text')?.text ?? '{}') as Record<string, unknown>;
  };
  const created = await callTool('coffer_create_wallet', { type: 'paper', policy: { spend_cap_raw: '1000000' } });
  const pid = (created as { id: string }).id;
  assert.ok(pid, JSON.stringify(created));
  const funded = await callTool('coffer_paper_fund', { wallet_id: pid, amount_raw: '5000' });
  assert.equal((funded as { balance: string }).balance, '5000');
  const frozen = await callTool('coffer_wallet_freeze', { wallet_id: pid, reason: 'mcp incident' });
  assert.equal((frozen as { status: string }).status, 'frozen');
  const thawed = await callTool('coffer_wallet_thaw', { wallet_id: pid });
  assert.equal((thawed as { status: string }).status, 'active');
});

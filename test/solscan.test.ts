// Solscan integration (2026-12-09): the second witness. Born of
// the $1 that never arrived — for three days Coffer graded its
// own homework and nothing independent contradicted it. This
// battery pins the three parts: (1) the explorer surface on
// every public wallet and its ABSENCE on private records;
// (2) receipts that carry the full signature + explorer link at
// record time, with the unverifiable label on any record that
// cannot carry one; (3) the witness cross-checks in the fleet
// audit and in deposit detection — agreements recorded,
// disagreements flagged and named, never silently carried.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  walletExplorer,
  type ApiRequest,
  type HandlerContext,
  type SqlRow,
} from '../src/handler.js';
import {
  solscanAccountUrl,
  solscanTxUrl,
  isFullSignature,
} from '../src/solscan.js';
import { associatedTokenAddress, base58Encode, randomBytes } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const FULL_SIG = base58Encode(randomBytes(64));
const FULL_SIG_2 = base58Encode(randomBytes(64));
// The Dec 6 record's "signature": a 44-char prefix off a receipt
// UI. It is not a signature and must never verify.
const PREFIX_SIG = 'VFUNgYfYw3DJVa3YL19jxqSS1odoqdGcB5YHFTckGYSU';

const state = {
  sigs: new Map<string, Array<{ signature: string; err: unknown }>>(),
  txs: new Map<string, unknown>(),
  existing: new Set<string>(),
  solscanTx: new Map<string, string>(), // signature -> 'Success' | 'Fail'
  solscanAcct: new Map<string, number>(), // address -> tx rows on page 1
};

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getSignaturesForAddress':
      return state.sigs.get(String(params[0])) ?? [];
    case 'getTransaction':
      return state.txs.get(String(params[0])) ?? null;
    case 'getMultipleAccounts': {
      const addrs = (params[0] as string[]) ?? [];
      return { value: addrs.map((a) => (state.existing.has(a) ? { lamports: 2039280, data: ['', 'base64'] } : null)) };
    }
    default:
      return null;
  }
}

function solscanFor(url: string): Response {
  const u = new URL(url);
  if (u.pathname.endsWith('/transaction/detail')) {
    const tx = u.searchParams.get('tx') ?? '';
    const status = state.solscanTx.get(tx);
    if (!status) return jsonRes(404, { success: false, errors: { message: 'transaction not found' } });
    return jsonRes(200, { success: true, data: { tx_hash: tx, status, block_id: 424242 } });
  }
  if (u.pathname.endsWith('/account/transactions')) {
    const address = u.searchParams.get('address') ?? '';
    const n = state.solscanAcct.get(address) ?? 0;
    return jsonRes(200, { success: true, data: Array.from({ length: n }, (_, i) => ({ tx_hash: `stub${i}` })) });
  }
  return jsonRes(404, { success: false });
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url.includes('pro-api.solscan.io')) return solscanFor(url);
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

function makeCtx(solscanApiKey?: string): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
  state.sigs.clear(); state.txs.clear(); state.existing.clear();
  state.solscanTx.clear(); state.solscanAcct.clear();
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
    sql, masterSecret: 'solscan-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
    ...(solscanApiKey !== undefined ? { solscanApiKey } : {}),
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function signup(ctx: HandlerContext): Promise<string> {
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Solscan Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  return (acct.value as { api_key: string }).api_key;
}

function ataDepositTx(ata: string, owner: string, signature: string) {
  state.sigs.set(ata, [{ signature, err: null }]);
  state.txs.set(signature, {
    meta: {
      preBalances: [5_000_000, 0], postBalances: [4_995_000, 0],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: USDC, owner, uiTokenAmount: { amount: '1000000', decimals: 6 } }],
    },
    transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: ata }] } },
  });
}

test('links + signature shape: mainnet bare, devnet clustered; a prefix is not a signature', () => {
  assert.equal(solscanAccountUrl('Abc111', 'mainnet-beta'), 'https://solscan.io/account/Abc111');
  assert.equal(solscanAccountUrl('Abc111', 'devnet'), 'https://solscan.io/account/Abc111?cluster=devnet');
  assert.equal(solscanTxUrl(FULL_SIG, 'mainnet-beta'), `https://solscan.io/tx/${FULL_SIG}`);
  assert.equal(isFullSignature(FULL_SIG), true);
  assert.equal(isFullSignature(PREFIX_SIG), false);
  assert.equal(PREFIX_SIG.length, 44);
});

test('explorer surface: a public wallet record carries its Solscan pages; private/nested records carry none', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'public wallet' } });
  assert.equal(r.status, 201, JSON.stringify(r.value));
  const v = r.value as Record<string, any>;
  assert.ok(v.explorer, 'explorer block on the create receipt');
  assert.equal(v.explorer.provider, 'solscan');
  assert.equal(v.explorer.account, `https://solscan.io/account/${v.address}`);
  const usdc = (v.explorer.token_accounts as Array<any>).find((t) => t.mint === USDC);
  assert.ok(usdc, 'USDC token-account page listed');
  assert.equal(usdc.url, `https://solscan.io/account/${usdc.ata}`);
  assert.equal(usdc.ata, associatedTokenAddress(String(v.address), USDC));
  // The unit-level refusals: a private record gets NO links —
  // by type, and by its non-address marker alike.
  const row = db.prepare(`SELECT * FROM wallets WHERE id = ?`).all(String(v.id))[0] as unknown as SqlRow;
  assert.ok(walletExplorer(row), 'the real row resolves');
  assert.equal(walletExplorer({ ...row, type: 'private' }), null);
  assert.equal(walletExplorer({ ...row, type: 'private', address: 'private:wal_deadbeef' }), null);
  assert.equal(walletExplorer({ ...row, type: 'nested' }), null);
  // A devnet wallet's links carry the cluster.
  const d = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'devnet' } });
  const dv = d.value as Record<string, any>;
  assert.equal(dv.explorer.account, `https://solscan.io/account/${dv.address}?cluster=devnet`);
});

test('receipts: an announcement without a full signature is labeled unverifiable in its own record', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const noSig = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC' } });
  assert.equal(noSig.status, 201, JSON.stringify(noSig.value));
  assert.equal((noSig.value as Record<string, any>).verifiable, false);
  assert.equal((noSig.value as Record<string, any>).verification, 'unverifiable');
  const prefix = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC', signature: PREFIX_SIG, source: 'receipt screenshot' } });
  assert.equal(prefix.status, 201);
  const pv = prefix.value as Record<string, any>;
  assert.equal(pv.verifiable, false);
  assert.equal(pv.verification, 'unverifiable');
  assert.ok(!('explorer_tx' in pv) || pv.explorer_tx === undefined, 'no explorer link is minted for a prefix');
  const full = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC', signature: FULL_SIG } });
  const fv = full.value as Record<string, any>;
  assert.equal(fv.verifiable, true);
  assert.equal(fv.explorer_tx, `https://solscan.io/tx/${FULL_SIG}`);
});

test('receipts: a detected deposit is chained with its full signature + explorer link, and reads back verifiable', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ata = associatedTokenAddress(String(w.address), USDC);
  ataDepositTx(ata, String(w.address), FULL_SIG);
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((sync.value as Record<string, any>).detected, 1);
  const rows = db.prepare(`SELECT detail FROM audit WHERE walletId = ? AND event = 'deposit.detected'`).all(String(w.id)) as unknown as Array<{ detail: string }>;
  assert.equal(rows.length, 1);
  const detail = JSON.parse(rows[0].detail) as Record<string, any>;
  assert.equal(detail.signature, FULL_SIG);
  assert.equal(detail.verifiable, true);
  assert.equal(detail.explorer_tx, `https://solscan.io/tx/${FULL_SIG}`);
  const list = await call(ctx, 'GET', `wallets/${w.id}/deposits`, { bearer: key });
  const dep = (list.value as Record<string, any>).deposits[0] as Record<string, any>;
  assert.equal(dep.verifiable, true);
  assert.equal(dep.explorer_tx, `https://solscan.io/tx/${FULL_SIG}`);
});

test('receipts: legacy entries get the label at read time — backfilled label, never an invented signature', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const acct = db.prepare(`SELECT id FROM accounts LIMIT 1`).all() as unknown as Array<{ id: string }>;
  const accountId = String(acct[0].id);
  // Two pre-integration records: one with a full signature (the
  // link can be computed honestly), one with the Dec 6 prefix.
  const insert = db.prepare(`INSERT INTO audit(accountId, walletId, event, detail, prevHash, hash, ts) VALUES(?, ?, 'deposit.detected', ?, 'legacy', ?, ?)`);
  insert.run(accountId, String(w.id), JSON.stringify({ signature: FULL_SIG_2, asset: USDC, mint: USDC, amount: '500000', decimals: 6, watched: String(w.address) }), 'legacyhash1', Date.now() - 2000);
  insert.run(accountId, String(w.id), JSON.stringify({ signature: PREFIX_SIG, asset: USDC, mint: USDC, amount: '1000000', decimals: 6, watched: String(w.address) }), 'legacyhash2', Date.now() - 1000);
  const list = await call(ctx, 'GET', `wallets/${w.id}/deposits`, { bearer: key });
  const deps = (list.value as Record<string, any>).deposits as Array<Record<string, any>>;
  assert.equal(deps.length, 2);
  const good = deps.find((d) => d.signature === FULL_SIG_2);
  assert.ok(good);
  assert.equal(good.verifiable, true);
  assert.equal(good.explorer_tx, `https://solscan.io/tx/${FULL_SIG_2}`);
  const bad = deps.find((d) => d.signature === PREFIX_SIG);
  assert.ok(bad);
  assert.equal(bad.verifiable, false);
  assert.equal(bad.verification, 'unverifiable');
  assert.match(String(bad.unverifiable_reason), /no full transaction signature/);
});

test('witness in the fleet audit: agreement recorded; a disagreement is counted, named, and flags the wallet', async () => {
  const { ctx, db } = makeCtx('test-solscan-key');
  const key = await signup(ctx);
  const a = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'agrees' } });
  const b = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'disagrees' } });
  const wa = a.value as Record<string, any>;
  const wb = b.value as Record<string, any>;
  // Coffer's RPC read: A is empty, B has history (a signature on
  // its system address). Solscan's index: A empty (agrees), B
  // empty (contradicts Coffer's has_history).
  state.sigs.set(String(wb.address), [{ signature: FULL_SIG, err: null }]);
  state.solscanAcct.set(String(wa.address), 0);
  state.solscanAcct.set(String(wb.address), 0);
  const audit = await call(ctx, 'POST', 'account/verification-audit', { bearer: key, body: {} });
  assert.equal(audit.status, 200, JSON.stringify(audit.value));
  const av = audit.value as Record<string, any>;
  assert.equal(av.witness_agree, 1);
  assert.equal(av.witness_disagree, 1);
  assert.equal(av.witness_disagreements.length, 1);
  assert.equal(av.witness_disagreements[0].wallet_id, String(wb.id));
  assert.equal(av.witness_disagreements[0].coffer_chain_state, 'has_history');
  assert.equal(av.witness_disagreements[0].solscan, 'no_transactions');
  const viewB = await call(ctx, 'GET', `wallets/${wb.id}`, { bearer: key });
  const vb = viewB.value as Record<string, any>;
  assert.equal(vb.verification.witness.agreement, 'disagree');
  assert.equal(vb.verification.flagged, true);
  const flags = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE walletId = ? AND event = 'wallet.witness_disagreement'`).all(String(wb.id)) as unknown as Array<{ c: number }>;
  assert.equal(Number(flags[0].c), 1);
});

test('witness without a key: the audit claims nothing — not_configured by name', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const a = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const audit = await call(ctx, 'POST', 'account/verification-audit', { bearer: key, body: {} });
  const av = audit.value as Record<string, any>;
  assert.equal(av.witness_agree, 0);
  assert.equal(av.witness_disagree, 0);
  assert.equal(av.witness_not_checked, 1);
  const view = await call(ctx, 'GET', `wallets/${(a.value as Record<string, any>).id}`, { bearer: key });
  const w = (view.value as Record<string, any>).verification.witness as Record<string, any>;
  assert.equal(w.state, 'not_configured');
  assert.equal(w.agreement, 'not_checked');
  assert.match(String(w.reason), /solscan\.key/);
});

test('witness in deposit detection: Solscan contradicting a detected deposit flags it, by signature', async () => {
  const { ctx, db } = makeCtx('test-solscan-key');
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ata = associatedTokenAddress(String(w.address), USDC);
  ataDepositTx(ata, String(w.address), FULL_SIG);
  // Coffer's read lands the deposit; Solscan's index says the
  // transaction FAILED. That is a disagreement, not a detail.
  state.solscanTx.set(FULL_SIG, 'Fail');
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const sv = sync.value as Record<string, any>;
  assert.equal(sv.detected, 1);
  assert.equal(sv.witness.state, 'disagree');
  assert.deepEqual(sv.witness.disagreements, [{ signature: FULL_SIG, solscan: 'failed' }]);
  const flags = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE walletId = ? AND event = 'deposit.witness_disagreement'`).all(String(w.id)) as unknown as Array<{ c: number }>;
  assert.equal(Number(flags[0].c), 1);
  const list = await call(ctx, 'GET', `wallets/${w.id}/deposits`, { bearer: key });
  const dep = (list.value as Record<string, any>).deposits[0] as Record<string, any>;
  assert.equal(dep.witness.agreement, 'disagree');
  assert.equal(dep.witness.solscan, 'failed');
});

test('witness in deposit detection: agreement chains deposit.witnessed and the sync answer says agree', async () => {
  const { ctx, db } = makeCtx('test-solscan-key');
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ata = associatedTokenAddress(String(w.address), USDC);
  ataDepositTx(ata, String(w.address), FULL_SIG);
  state.solscanTx.set(FULL_SIG, 'Success');
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const sv = sync.value as Record<string, any>;
  assert.equal(sv.witness.state, 'agree');
  assert.equal(sv.witness.agree, 1);
  const seen = db.prepare(`SELECT detail FROM audit WHERE walletId = ? AND event = 'deposit.witnessed'`).all(String(w.id)) as unknown as Array<{ detail: string }>;
  assert.equal(seen.length, 1);
  assert.equal((JSON.parse(seen[0].detail) as Record<string, any>).agreement, 'agree');
});

test('announced signature: when Solscan contradicts the onchain error, the announcement is flagged, not failed', async () => {
  const { ctx, db } = makeCtx('test-solscan-key');
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ann = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC', signature: FULL_SIG, source: 'sender' } });
  assert.equal(ann.status, 201);
  // Coffer's RPC read: the announced transaction errored.
  state.txs.set(FULL_SIG, {
    meta: { err: { InstructionError: [0, { Custom: 1 }] }, preBalances: [1, 0], postBalances: [1, 0], preTokenBalances: [], postTokenBalances: [] },
    transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }] } },
  });
  // Solscan's index: it succeeded. Contradiction — no resolution
  // may be chained on Coffer's version alone.
  state.solscanTx.set(FULL_SIG, 'Success');
  await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const list = await call(ctx, 'GET', `wallets/${w.id}/expected-deposits`, { bearer: key });
  const items = (list.value as Record<string, any>).expected as Array<Record<string, any>>;
  assert.equal(items[0].status, 'awaiting');
  assert.ok(items[0].witness_disagreement, 'the disagreement rides the record');
  assert.equal(items[0].witness_disagreement.solscan, 'success');
  const failed = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE walletId = ? AND event = 'deposit.expected_failed'`).all(String(w.id)) as unknown as Array<{ c: number }>;
  assert.equal(Number(failed[0].c), 0);
});

test('announced signature: when both sources agree it failed, the resolution cites both', async () => {
  const { ctx, db } = makeCtx('test-solscan-key');
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC', signature: FULL_SIG, source: 'sender' } });
  state.txs.set(FULL_SIG, {
    meta: { err: { InstructionError: [0, { Custom: 1 }] }, preBalances: [1, 0], postBalances: [1, 0], preTokenBalances: [], postTokenBalances: [] },
    transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }] } },
  });
  state.solscanTx.set(FULL_SIG, 'Fail');
  await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const list = await call(ctx, 'GET', `wallets/${w.id}/expected-deposits`, { bearer: key });
  const items = (list.value as Record<string, any>).expected as Array<Record<string, any>>;
  assert.equal(items[0].status, 'failed_onchain');
  const rows = db.prepare(`SELECT detail FROM audit WHERE walletId = ? AND event = 'deposit.expected_failed'`).all(String(w.id)) as unknown as Array<{ detail: string }>;
  assert.equal(rows.length, 1);
  const detail = JSON.parse(rows[0].detail) as Record<string, any>;
  assert.deepEqual(detail.sources, { coffer_rpc: 'failed_onchain', solscan: 'failed' });
  assert.equal(detail.verifiable, true);
  assert.equal(detail.explorer_tx, `https://solscan.io/tx/${FULL_SIG}`);
});

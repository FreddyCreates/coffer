// Wallet-creation verification (2026-12-09 standard): born of the
// $1 that never arrived. Creation used to be a record act — no
// proof the record and the chain agreed — and deposit detection
// watched only the system address, while the carried expectation
// of a deposit could sit "pending" forever, even when the send
// had FAILED onchain. This battery pins the standard: the
// derivation self-check + verified deposit addresses at birth,
// the creation proof's chain classification, a mismatch never
// presented as ready, deposit detection armed on the verified
// token accounts, and expected deposits that resolve — arrived,
// failed_onchain, or failed_absent — never pending forever.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  sweepExpectedDeposits,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { associatedTokenAddress, generateSolanaKeypair } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG_ATA = 'ataDep1111111111111111111111111111111111111111111111111111111111111111';
const SIG_FAIL = 'failSig2222222222222222222222222222222222222222222222222222222222222222';

const state = {
  sigs: new Map<string, Array<{ signature: string; err: unknown }>>(),
  txs: new Map<string, unknown>(),
  existing: new Set<string>(),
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

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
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
  state.sigs.clear(); state.txs.clear(); state.existing.clear();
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
    sql, masterSecret: 'verify-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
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
  const acct = await call(ctx, 'POST', 'keys', { body: { account: 'Verify Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  return (acct.value as { api_key: string }).api_key;
}

test('birth proof: a created wallet carries verified deposit addresses + the derivation pass, and is not yet ready', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'proof wallet' } });
  assert.equal(r.status, 201, JSON.stringify(r.value));
  const v = r.value as Record<string, any>;
  assert.equal(v.verification.status, 'provisional');
  assert.equal(v.verification.derivation, 'pass');
  assert.equal(v.verification.deposit_path, 'derived');
  assert.equal(v.verification.chain_state, 'unread');
  assert.equal(v.ready_to_receive, false);
  assert.equal(v.deposit_addresses.system, v.address);
  const usdc = (v.deposit_addresses.token_accounts as Array<any>).find((t) => t.mint === USDC);
  assert.ok(usdc, 'USDC token account recorded at birth');
  assert.equal(usdc.ata, associatedTokenAddress(String(v.address), USDC));
  assert.ok(typeof v.deposit_qr_svg === 'string' && v.deposit_qr_svg.includes('<svg'), 'creation receipt carries a QR of the address');
  // A production-role wallet is born under the same standard.
  const t = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', acknowledge_unprotected: true } });
  assert.equal(t.status, 201, JSON.stringify(t.value));
  assert.equal((t.value as Record<string, any>).verification.derivation, 'pass');
});

test('verify door: empty chain completes the proof (verified, new_empty, ready); history flips the class', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const done = await call(ctx, 'POST', `wallets/${w.id}/verify`, { bearer: key, body: {} });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  const dv = done.value as Record<string, any>;
  assert.equal(dv.verification.status, 'verified');
  assert.equal(dv.verification.chain_state, 'new_empty');
  assert.equal(dv.ready_to_receive, true);
  // History appears → the next proof classifies it, still verified.
  state.sigs.set(String(w.address), [{ signature: SIG_ATA, err: null }]);
  const again = await call(ctx, 'POST', `wallets/${w.id}/verify`, { bearer: key, body: {} });
  assert.equal((again.value as Record<string, any>).verification.chain_state, 'has_history');
  assert.equal((again.value as Record<string, any>).ready_to_receive, true);
});

test('mismatch: a record pointing at an address the sealed secret does not derive is failed, never ready', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const stranger = generateSolanaKeypair().address;
  db.prepare(`UPDATE wallets SET address = ? WHERE id = ?`).run(stranger, String(w.id));
  const done = await call(ctx, 'POST', `wallets/${w.id}/verify`, { bearer: key, body: {} });
  const dv = done.value as Record<string, any>;
  assert.equal(dv.verification.derivation, 'fail');
  assert.equal(dv.verification.status, 'failed');
  assert.equal(dv.ready_to_receive, false);
  const audit = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE walletId = ? AND event = 'wallet.verification_failed'`).all(String(w.id)) as unknown as Array<{ c: number }>;
  assert.equal(Number(audit[0].c), 1);
});

test('deposit detection watches the verified token accounts: a USDC send visible only on the ATA lands', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ata = associatedTokenAddress(String(w.address), USDC);
  // The system address has NO signatures — the old watch saw
  // nothing here. The ATA carries the transfer.
  state.sigs.set(ata, [{ signature: SIG_ATA, err: null }]);
  state.txs.set(SIG_ATA, {
    meta: {
      preBalances: [5_000_000, 0], postBalances: [4_995_000, 0],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: USDC, owner: String(w.address), uiTokenAmount: { amount: '1000000', decimals: 6 } }],
    },
    transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: ata }] } },
  });
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  const sv = sync.value as Record<string, any>;
  assert.equal(sv.detected, 1);
  assert.equal(sv.deposits[0].mint, USDC);
  assert.equal(sv.deposits[0].amount, '1000000');
  const audit = db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE walletId = ? AND event = 'deposit.detected'`).all(String(w.id)) as unknown as Array<{ c: number }>;
  assert.equal(Number(audit[0].c), 1);
});

test('expected deposits: arrival resolves; an errored announced transaction flags failed_onchain', async () => {
  const { ctx } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ata = associatedTokenAddress(String(w.address), USDC);
  const ann = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC', source: 'test announce' } });
  assert.equal(ann.status, 201, JSON.stringify(ann.value));
  assert.equal((ann.value as Record<string, any>).status, 'awaiting');
  state.sigs.set(ata, [{ signature: SIG_ATA, err: null }]);
  state.txs.set(SIG_ATA, {
    meta: {
      preBalances: [5_000_000, 0], postBalances: [4_995_000, 0],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: USDC, owner: String(w.address), uiTokenAmount: { amount: '1000000', decimals: 6 } }],
    },
    transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: ata }] } },
  });
  await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const list = await call(ctx, 'GET', `wallets/${w.id}/expected-deposits`, { bearer: key });
  const items = (list.value as Record<string, any>).expected as Array<Record<string, any>>;
  assert.equal(items.length, 1);
  assert.equal(items[0].status, 'arrived');
  assert.equal(items[0].resolved_signature, SIG_ATA);

  // The Dec 6 shape: announced with its signature; the
  // transaction itself errored onchain → flagged, by name.
  const ann2 = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '1000000', token: 'USDC', signature: SIG_FAIL, source: 'receipt' } });
  assert.equal(ann2.status, 201);
  state.txs.set(SIG_FAIL, {
    meta: { err: { InstructionError: [1, { Custom: 1 }] }, preBalances: [1, 0], postBalances: [1, 0], preTokenBalances: [], postTokenBalances: [] },
    transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }] } },
  });
  await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  const list2 = await call(ctx, 'GET', `wallets/${w.id}/expected-deposits`, { bearer: key });
  const items2 = (list2.value as Record<string, any>).expected as Array<Record<string, any>>;
  const failed = items2.find((i) => i.signature === SIG_FAIL);
  assert.ok(failed, 'the errored announcement is listed');
  assert.equal(failed.status, 'failed_onchain');
  assert.match(String(failed.failure), /failed onchain/);
});

test('expected deposits: a deadline passing with nothing on chain flags failed_absent and surfaces in the owner feed', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  const r = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational' } });
  const w = r.value as Record<string, any>;
  const ann = await call(ctx, 'POST', `wallets/${w.id}/expected-deposits`, { bearer: key, body: { amount: '250000', token: 'USDC', deadline_seconds: 3600 } });
  assert.equal(ann.status, 201);
  db.prepare(`UPDATE expected_deposits SET deadlineAt = ? WHERE id = ?`).run(Date.now() - 1000, String((ann.value as Record<string, any>).id));
  const flagged = await sweepExpectedDeposits(ctx, Date.now());
  assert.ok(flagged >= 1);
  const list = await call(ctx, 'GET', `wallets/${w.id}/expected-deposits`, { bearer: key });
  const items = (list.value as Record<string, any>).expected as Array<Record<string, any>>;
  assert.equal(items[0].status, 'failed_absent');
  const feed = await call(ctx, 'GET', 'account/notifications', { bearer: key });
  const fe = (feed.value as Record<string, any>).failed_expectations as Array<Record<string, any>>;
  assert.ok(Array.isArray(fe) && fe.length >= 1, 'the failure is owner-visible in the feed');
  assert.equal(fe[0].expected_id, String((ann.value as Record<string, any>).id));
});

test('fleet audit door: counts derivation + chain existence over the account, mismatches named', async () => {
  const { ctx, db } = makeCtx();
  const key = await signup(ctx);
  await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'one' } });
  const two = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'token', label: 'two' } });
  const audit = await call(ctx, 'POST', 'account/verification-audit', { bearer: key, body: {} });
  assert.equal(audit.status, 200, JSON.stringify(audit.value));
  const av = audit.value as Record<string, any>;
  assert.equal(av.checked, 2);
  assert.equal(av.derivation_matched, 2);
  assert.equal(av.derivation_mismatched, 0);
  assert.deepEqual(av.mismatched, []);
  assert.equal(av.correctly_empty, 2);
  assert.equal(av.verified, 2);
  // Corrupt one record → the audit names it.
  const stranger = generateSolanaKeypair().address;
  db.prepare(`UPDATE wallets SET address = ? WHERE id = ?`).run(stranger, String((two.value as Record<string, any>).id));
  const audit2 = await call(ctx, 'POST', 'account/verification-audit', { bearer: key, body: {} });
  const av2 = audit2.value as Record<string, any>;
  assert.equal(av2.derivation_mismatched, 1);
  assert.equal(av2.mismatched[0].wallet_id, String((two.value as Record<string, any>).id));
  assert.equal(av2.mismatched[0].recorded_address, stranger);
});

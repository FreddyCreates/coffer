// Receive addresses (receive-privacy pass, 2026-12-24): fresh
// addresses bound to a parent wallet, so a merchant's receipts
// never pile onto one public address. This battery proves the
// whole construction in the machinery's own terms:
//   - birth: a receive wallet is born under the CREATION
//     PROOF through the ordinary create path (derivation +
//     verified deposit addresses at birth; the chain leg
//     completes on the first detection pass), bound to its
//     parent, policy mirrored
//     from the parent, born UNPRIMED (no sponsor rent tax per
//     rotation), and the parent's view carries the rollup;
//   - birth refusals by name: no parent, unknown parent, a
//     receive parent, an ineligible parent, a network mismatch;
//   - credit: a deposit landing on a receive address is
//     detected by the ordinary pass, chained on the address,
//     MIRRORED onto the parent (via_receive_address named),
//     settled against the parent's expected-deposit
//     announcements, and notified ONCE as the parent's (the
//     webhook fires for the parent, never twice);
//   - the sweep home: the whole kept balance (SOL above the
//     fee reserve, tokens in full) moves to the parent through
//     the judged path, chained receive.swept on BOTH wallets;
//     auto_sweep rides the detection pass; a policy cap refuses
//     the leg and the funds rest named (receive.sweep_refused);
//   - the lock: a transfer to anyone but the parent refuses
//     RECEIVE_PARENT_ONLY (chained receive.spend_refused), a
//     transfer TO the parent builds, export refuses
//     RECEIVE_NO_EXPORT, pay and swap refuse the type;
//   - rotation: current hands out the newest never-received
//     address, mints when all are used, skips retired ones —
//     and a RETIRED address still detects and credits (retiring
//     never strands money).
// The privacy claim pinned here is the honest one: per-address
// freshness. Reuse re-links by the merchant's choice; the sweep
// home is an ordinary visible transfer; nothing here conceals
// anything from the operator or the audit chain.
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
import { associatedTokenAddress, TOKEN_PROGRAM_ID } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SEND_RESULT = '5weepHome1111111111111111111111111111111111111111111111111111111111111111';
const USDC = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'; // devnet USDC (Circle's devnet mint) — the tracked mint on the parents' network
const STRANGER = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const SENDER = 'SenderAddr1111111111111111111111111111111111';
const HOOK_URL = 'https://notify.example/coffer-deposits';
const SIG_A = 'rcvDepA11111111111111111111111111111111111111111111111111111111111111111';
const SIG_B = 'rcvDepB22222222222222222222222222222222222222222222222222222222222222222';
const SIG_TOK = 'rcvTok333333333333333333333333333333333333333333333333333333333333333333';

interface StubState {
  balances: Map<string, number>;
  tokenAccounts: Map<string, Array<{ pubkey: string; mint: string; amount: string; decimals: number }>>;
  sigs: Map<string, Array<{ signature: string; err: null; blockTime: number }>>;
  txs: Map<string, unknown>;
  webhookCalls: Array<{ url: string; body: string }>;
}

function freshState(): StubState {
  return { balances: new Map(), tokenAccounts: new Map(), sigs: new Map(), txs: new Map(), webhookCalls: [] };
}

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown; headers?: Record<string, string> }) => {
    const url = String(input);
    if (url === HOOK_URL) {
      state.webhookCalls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
      return jsonRes(200, { ok: true });
    }
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': {
          const programId = (params[1] as { programId?: string } | undefined)?.programId;
          if (programId !== TOKEN_PROGRAM_ID) return { context: { slot: 1 }, value: [] };
          const rows = state.tokenAccounts.get(String(params[0])) ?? [];
          return {
            context: { slot: 1 },
            value: rows.map((r) => ({
              pubkey: r.pubkey,
              account: { data: { parsed: { info: { mint: r.mint, tokenAmount: { amount: r.amount, decimals: r.decimals, uiAmount: 0 } } } } },
            })),
          };
        }
        case 'getSignaturesForAddress': return state.sigs.get(String(params[0])) ?? [];
        case 'getTransaction': return state.txs.get(String(params[0])) ?? null;
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getMultipleAccounts': {
          const addrs = (params[0] as unknown[] | undefined) ?? [];
          return { context: { slot: 1 }, value: addrs.map(() => null) };
        }
        case 'sendTransaction': return SEND_RESULT;
        case 'getAccountInfo': {
          const addr = String(params[0]);
          if (addr === USDC) {
            return { context: { slot: 1 }, value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } };
          }
          // Any token account the state knows about exists.
          for (const rows of state.tokenAccounts.values()) {
            if (rows.some((r) => r.pubkey === addr)) {
              return { context: { slot: 1 }, value: { lamports: 2039280, owner: TOKEN_PROGRAM_ID, data: ['', 'base64'] } };
            }
          }
          return { context: { slot: 1 }, value: null };
        }
        default: return null;
      }
    };
    const one = (req: { method?: string; params?: unknown[]; id?: unknown }) => ({
      jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? ''), (req.params ?? []) as unknown[]),
    });
    const payload = Array.isArray(parsed) ? parsed.map((r) => one(r as { method?: string })) : one((parsed ?? {}) as { method?: string });
    return jsonRes(200, payload);
  }) as unknown as typeof fetch;
}

function makeCtx(state: StubState): { ctx: HandlerContext; db: DatabaseSync } {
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
    sql, masterSecret: 'receive-test-master', operatorKey: OPERATOR,
    fetchFn: makeStub(state), dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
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

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Receive Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

interface WalletView {
  id: string; address: string; type: string; status: string;
  verification?: { status: string };
  ready_to_receive?: boolean;
  policy?: { spend_cap_raw?: string };
  receive?: { parent_wallet_id: string; state: string; auto_sweep: boolean; counterparty?: string };
  receive_addresses?: { open: number; retired: number };
  [key: string]: unknown;
}

async function makeParent(ctx: HandlerContext, key: string, policy?: Record<string, unknown>): Promise<WalletView> {
  const res = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', network: 'devnet', ...(policy ? { policy } : {}) },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as WalletView;
}

async function mintReceive(ctx: HandlerContext, key: string, parentId: string, body: Record<string, unknown> = {}): Promise<WalletView> {
  const res = await call(ctx, 'POST', `wallets/${parentId}/receive-addresses`, { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as WalletView;
}

function auditRows(db: DatabaseSync, event: string, walletId?: string): Array<{ walletId: string; detail: Record<string, unknown> }> {
  const rows = (walletId
    ? db.prepare(`SELECT walletId, detail FROM audit WHERE event = ? AND walletId = ? ORDER BY id`).all(event, walletId)
    : db.prepare(`SELECT walletId, detail FROM audit WHERE event = ? ORDER BY id`).all(event)) as unknown as Array<{ walletId: string; detail: string }>;
  return rows.map((r) => ({ walletId: r.walletId, detail: JSON.parse(r.detail) as Record<string, unknown> }));
}

/** A native SOL deposit landing on `watched` (the notifications
 *  battery's transaction shape). */
function solDeposit(state: StubState, watched: string, sig: string, lamports: number): void {
  state.sigs.set(watched, [{ signature: sig, err: null, blockTime: 1_700_000_050 }]);
  state.txs.set(sig, {
    meta: {
      preBalances: [10_000_000_000, 0],
      postBalances: [10_000_000_000 - lamports, lamports],
      preTokenBalances: [], postTokenBalances: [],
    },
    transaction: { message: { accountKeys: [{ pubkey: SENDER }, { pubkey: watched }] } },
  });
}

test('receive birth: born under the creation proof, bound, policy mirrored, unprimed; parent view carries the rollup', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '50000000' });

  const child = await mintReceive(ctx, key, parent.id, { counterparty: 'invoice-1042', label: 'checkout' });
  assert.equal(child.type, 'receive');
  assert.equal(child.receive?.parent_wallet_id, parent.id);
  assert.equal(child.receive?.state, 'open');
  assert.equal(child.receive?.counterparty, 'invoice-1042');
  assert.equal(child.receive?.auto_sweep, false);
  // The creation proof, the same two legs every wallet is born
  // under: derivation + the verified deposit-address set are
  // recorded AT BIRTH (status provisional); the chain leg
  // completes on the first detection pass whose reads answer.
  assert.equal(child.verification?.status, 'provisional', 'born under the creation proof, chain leg outstanding — like every wallet');
  const depAddrs = (child as { deposit_addresses?: { system: string; token_accounts: Array<{ mint: string; ata: string }> } }).deposit_addresses;
  assert.ok(depAddrs, 'the verified deposit addresses are recorded at birth');
  assert.equal(depAddrs.system, child.address);
  assert.ok(depAddrs.token_accounts.some((t) => t.mint === USDC), 'the tracked-mint token accounts are in the verified set');
  const sync0 = await call(ctx, 'POST', `wallets/${child.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync0.status, 200, JSON.stringify(sync0.value));
  const childAfter = await call(ctx, 'GET', `wallets/${child.id}`, { bearer: key });
  assert.equal((childAfter.value as WalletView).verification?.status, 'verified', 'the chain leg completed on the first detection pass');
  assert.equal((childAfter.value as WalletView).ready_to_receive, true);
  assert.equal(child.policy?.spend_cap_raw, '50000000', 'the policy mirrors the parent\u2019s at birth');
  assert.notEqual(child.address, parent.address, 'a fresh address, not the parent\u2019s');
  assert.equal(auditRows(db, 'wallet.rent_primed', child.id).length, 0, 'born unprimed — no sponsor rent tax per rotation');

  // The factory door births the same wallet.
  const viaFactory = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'receive', network: 'devnet', parent_wallet_id: parent.id },
  });
  assert.equal(viaFactory.status, 201, JSON.stringify(viaFactory.value));
  assert.equal((viaFactory.value as WalletView).type, 'receive');

  // The parent's view carries the rollup.
  const parentView = await call(ctx, 'GET', `wallets/${parent.id}`, { bearer: key });
  assert.equal(parentView.status, 200);
  const rollup = (parentView.value as WalletView).receive_addresses;
  assert.ok(rollup, 'parent view carries receive_addresses');
  assert.equal(rollup.open, 2);
  assert.equal(rollup.retired, 0);

  // The list door reads them back, newest first.
  const list = await call(ctx, 'GET', `wallets/${parent.id}/receive-addresses`, { bearer: key });
  assert.equal(list.status, 200);
  const lv = list.value as { count: number; receive_addresses: Array<{ id: string; state: string }> };
  assert.equal(lv.count, 2);
  assert.equal(lv.receive_addresses[0].id, (viaFactory.value as WalletView).id, 'newest first');
});

test('receive birth refusals: named, every one', async () => {
  const state = freshState();
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '50000000' });
  const child = await mintReceive(ctx, key, parent.id);

  const noParent = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'receive', network: 'devnet' } });
  assert.equal(noParent.status, 400);
  assert.equal((noParent.value as { code?: string }).code, 'RECEIVE_PARENT_REQUIRED');

  const ghost = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'receive', network: 'devnet', parent_wallet_id: 'wal_ghost000000000000000000000' } });
  assert.equal(ghost.status, 400);
  assert.equal((ghost.value as { code?: string }).code, 'RECEIVE_PARENT_NOT_FOUND');

  const chained = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'receive', network: 'devnet', parent_wallet_id: child.id } });
  assert.equal(chained.status, 400);
  assert.equal((chained.value as { code?: string }).code, 'RECEIVE_PARENT_IS_RECEIVE');

  const watch = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', network: 'devnet', address: STRANGER } });
  assert.equal(watch.status, 201, JSON.stringify(watch.value));
  const ineligible = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'receive', network: 'devnet', parent_wallet_id: (watch.value as WalletView).id } });
  assert.equal(ineligible.status, 400);
  assert.equal((ineligible.value as { code?: string }).code, 'RECEIVE_PARENT_INELIGIBLE');

  const wrongNet = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'receive', network: 'mainnet-beta', parent_wallet_id: parent.id } });
  assert.equal(wrongNet.status, 400);
  assert.equal((wrongNet.value as { code?: string }).code, 'RECEIVE_PARENT_NETWORK');

  // The parent door refuses a receive parent too (bindings do not chain).
  const viaDoor = await call(ctx, 'POST', `wallets/${child.id}/receive-addresses`, { bearer: key, body: {} });
  assert.equal(viaDoor.status, 400);
  assert.equal((viaDoor.value as { code?: string }).code, 'RECEIVE_PARENT_IS_RECEIVE');
});

test('receive credit: a deposit on the address chains on both, resolves the parent\u2019s announcement, notifies once as the parent\u2019s', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const reg = await call(ctx, 'POST', 'account/notifications', { bearer: key, body: { url: HOOK_URL } });
  assert.equal(reg.status, 200, JSON.stringify(reg.value));
  const parent = await makeParent(ctx, key, { spend_cap_raw: '50000000' });
  const child = await mintReceive(ctx, key, parent.id);

  const announced = await call(ctx, 'POST', `wallets/${parent.id}/expected-deposits`, { bearer: key, body: { amount: '5000000' } });
  assert.ok(announced.status === 200 || announced.status === 201, JSON.stringify(announced.value));

  solDeposit(state, child.address, SIG_A, 5_000_000);
  const sync = await call(ctx, 'POST', `wallets/${child.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  const sv = sync.value as { detected: number; credited_to?: string; notifications?: { attempted: number; delivered: number } };
  assert.equal(sv.detected, 1);
  assert.equal(sv.credited_to, parent.id, 'the sync answer names the credit');

  const onChild = auditRows(db, 'deposit.detected', child.id);
  assert.equal(onChild.length, 1, 'the landing record stands on the address');
  const onParent = auditRows(db, 'deposit.detected', parent.id);
  assert.equal(onParent.length, 1, 'mirrored onto the parent exactly once');
  assert.equal(onParent[0].detail.via_receive_address, child.address, 'the mirror names the landing address');
  assert.equal(onParent[0].detail.receive_wallet_id, child.id);
  assert.equal(onParent[0].detail.amount, '5000000');

  const arrived = auditRows(db, 'deposit.expected_arrived', parent.id);
  assert.equal(arrived.length, 1, 'the parent\u2019s announcement resolved against the mirrored deposit');

  assert.equal(state.webhookCalls.length, 1, 'the webhook fired ONCE');
  const payload = JSON.parse(state.webhookCalls[0].body) as Record<string, unknown>;
  assert.equal(payload.wallet_id, parent.id, 'and it speaks as the parent\u2019s deposit');
  assert.equal(payload.signature, SIG_A);
  assert.deepEqual(sv.notifications, { attempted: 1, delivered: 1, failed: 0 });
});

test('receive credit: a token deposit on the address\u2019s ATA mirrors to the parent with the mint named', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '500000000' });
  const child = await mintReceive(ctx, key, parent.id);

  const ata = associatedTokenAddress(child.address, USDC, TOKEN_PROGRAM_ID);
  state.sigs.set(ata, [{ signature: SIG_TOK, err: null, blockTime: 1_700_000_100 }]);
  state.txs.set(SIG_TOK, {
    meta: {
      preBalances: [1_000_000, 0],
      postBalances: [1_000_000, 0],
      preTokenBalances: [],
      postTokenBalances: [{ accountIndex: 1, mint: USDC, owner: child.address, uiTokenAmount: { amount: '25000000', decimals: 6 } }],
    },
    transaction: { message: { accountKeys: [{ pubkey: SENDER }, { pubkey: ata }] } },
  });
  const sync = await call(ctx, 'POST', `wallets/${child.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.equal((sync.value as { detected: number }).detected, 1);
  const onParent = auditRows(db, 'deposit.detected', parent.id);
  assert.equal(onParent.length, 1);
  assert.equal(onParent[0].detail.asset, USDC);
  assert.equal(onParent[0].detail.amount, '25000000');
  assert.equal(onParent[0].detail.via_receive_address, child.address);
});

test('receive sweep: the whole kept balance moves home through the judged path, chained on both wallets', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '500000000' });
  const child = await mintReceive(ctx, key, parent.id);

  state.balances.set(child.address, 2_000_000);
  const ata = associatedTokenAddress(child.address, USDC, TOKEN_PROGRAM_ID);
  state.tokenAccounts.set(child.address, [{ pubkey: ata, mint: USDC, amount: '25000000', decimals: 6 }]);
  // The parent's ATA exists, so the token leg is a plain transfer.
  const parentAta = associatedTokenAddress(parent.address, USDC, TOKEN_PROGRAM_ID);
  state.tokenAccounts.set(parent.address, [{ pubkey: parentAta, mint: USDC, amount: '0', decimals: 6 }]);

  const res = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/${child.id}/sweep`, { bearer: key, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const sweep = (res.value as { sweep: { legs: Array<{ asset: string; amount: string; status: string; signature?: string }>; swept_count: number; refused_count: number } }).sweep;
  assert.equal(sweep.swept_count, 2, JSON.stringify(sweep));
  assert.equal(sweep.refused_count, 0);
  const solLeg = sweep.legs.find((l) => l.asset === 'SOL');
  assert.equal(solLeg?.amount, '1995000', 'SOL moves above the 5,000-lamport fee reserve');
  assert.equal(solLeg?.signature, SEND_RESULT);
  const tokLeg = sweep.legs.find((l) => l.asset !== 'SOL');
  assert.equal(tokLeg?.amount, '25000000', 'tokens move in full');
  assert.equal(tokLeg?.signature, SEND_RESULT);

  assert.equal(auditRows(db, 'receive.swept', child.id).length, 1, 'chained on the receive wallet');
  const onParent = auditRows(db, 'receive.swept', parent.id);
  assert.equal(onParent.length, 1, 'chained on the parent');
  assert.equal(onParent[0].detail.receive_wallet_id, child.id);
});

test('receive auto-sweep: the detection pass sweeps the landing home itself', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '500000000' });
  const child = await mintReceive(ctx, key, parent.id, { auto_sweep: true });
  assert.equal(child.receive?.auto_sweep, true);

  state.balances.set(child.address, 3_000_000);
  solDeposit(state, child.address, SIG_A, 3_000_000);
  const sync = await call(ctx, 'POST', `wallets/${child.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  const sv = sync.value as { detected: number; receive_sweep?: { swept_count: number; legs: Array<{ amount: string; status: string }> } };
  assert.equal(sv.detected, 1);
  assert.ok(sv.receive_sweep, 'the pass reports its sweep');
  assert.equal(sv.receive_sweep.swept_count, 1);
  assert.equal(sv.receive_sweep.legs[0].amount, '2995000');
  assert.equal(auditRows(db, 'receive.swept', parent.id).length, 1);
});

test('receive sweep refusal: a policy cap refuses the leg — funds rest named, nothing moves silently', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '1000000' });
  const child = await mintReceive(ctx, key, parent.id);
  assert.equal(child.policy?.spend_cap_raw, '1000000', 'the cap mirrored at birth is the one that judges');

  state.balances.set(child.address, 2_000_000);
  const res = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/${child.id}/sweep`, { bearer: key, body: {} });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const sweep = (res.value as { sweep: { swept_count: number; refused_count: number; legs: Array<{ status: string; code?: string }> } }).sweep;
  assert.equal(sweep.swept_count, 0);
  assert.equal(sweep.refused_count, 1);
  assert.equal(sweep.legs[0].status, 'refused');
  assert.ok(sweep.legs[0].code, 'the refusal names its rule');
  assert.equal(auditRows(db, 'receive.swept', child.id).length, 0, 'nothing swept');
  const refused = auditRows(db, 'receive.sweep_refused', child.id);
  assert.equal(refused.length, 1, 'the resting funds are named on the trail');
});

test('receive lock: funds leave only to the parent — stranger builds, export, pay and swap refuse by name', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '500000000' });
  const child = await mintReceive(ctx, key, parent.id);
  state.balances.set(child.address, 2_000_000);
  state.balances.set(parent.address, 1_000_000);

  const stranger = await call(ctx, 'POST', `wallets/${child.id}/transfer/build`, { bearer: key, body: { to: STRANGER, amount: '100000' } });
  assert.equal(stranger.status, 403, JSON.stringify(stranger.value));
  assert.equal((stranger.value as { code?: string }).code, 'RECEIVE_PARENT_ONLY');
  assert.equal(auditRows(db, 'receive.spend_refused', child.id).length, 1, 'the refusal is chained');

  const home = await call(ctx, 'POST', `wallets/${child.id}/transfer/build`, { bearer: key, body: { to: parent.address, amount: '100000' } });
  assert.equal(home.status, 200, JSON.stringify(home.value));

  const exp = await call(ctx, 'POST', `wallets/${child.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 403, JSON.stringify(exp.value));
  assert.equal((exp.value as { code?: string }).code, 'RECEIVE_NO_EXPORT');

  const pay = await call(ctx, 'POST', 'pay', {
    bearer: key,
    body: { from: child.id, to: { kind: 'address', chain: 'solana', address: STRANGER, network: 'devnet' }, amount: '100000', asset: 'SOL' },
  });
  assert.equal(pay.status, 409, JSON.stringify(pay.value));
  assert.equal((pay.value as { code?: string }).code, 'RECEIVE_PARENT_ONLY');

  const swap = await call(ctx, 'POST', `wallets/${child.id}/swap/build`, { bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '100000' } });
  assert.equal(swap.status, 409, JSON.stringify(swap.value));
  assert.equal((swap.value as { code?: string }).code, 'RECEIVE_PARENT_ONLY');
});

test('receive rotation: current rotates past used and retired addresses; a retired address still credits', async () => {
  const state = freshState();
  const { ctx, db } = makeCtx(state);
  const key = await mintAccount(ctx);
  const parent = await makeParent(ctx, key, { spend_cap_raw: '500000000' });

  const first = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/current`, { bearer: key, body: {} });
  assert.equal(first.status, 201, JSON.stringify(first.value));
  const a = (first.value as { wallet: WalletView; minted: boolean }).wallet;
  assert.equal((first.value as { minted: boolean }).minted, true);

  const again = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/current`, { bearer: key, body: {} });
  assert.equal(again.status, 200);
  assert.equal((again.value as { wallet: WalletView }).wallet.id, a.id, 'the same unused address is handed again');
  assert.equal((again.value as { minted: boolean }).minted, false);

  // A receives: rotation must move on.
  solDeposit(state, a.address, SIG_A, 1_000_000);
  const syncA = await call(ctx, 'POST', `wallets/${a.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((syncA.value as { detected: number }).detected, 1);
  const second = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/current`, { bearer: key, body: {} });
  const b = (second.value as { wallet: WalletView }).wallet;
  assert.notEqual(b.id, a.id, 'a used address is never handed out again by the rotation door');

  // Retire B: rotation skips it and mints C.
  const retire = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/${b.id}/retire`, { bearer: key, body: {} });
  assert.equal(retire.status, 200, JSON.stringify(retire.value));
  assert.equal((retire.value as { retired: boolean }).retired, true);
  const third = await call(ctx, 'POST', `wallets/${parent.id}/receive-addresses/current`, { bearer: key, body: {} });
  const c = (third.value as { wallet: WalletView }).wallet;
  assert.notEqual(c.id, b.id);
  assert.notEqual(c.id, a.id);

  // Money sent to the RETIRED B still lands and credits the parent.
  solDeposit(state, b.address, SIG_B, 2_000_000);
  const syncB = await call(ctx, 'POST', `wallets/${b.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((syncB.value as { detected: number }).detected, 1);
  assert.equal((syncB.value as { credited_to?: string }).credited_to, parent.id);
  const onParent = auditRows(db, 'deposit.detected', parent.id).filter((r) => r.detail.via_receive_address === b.address);
  assert.equal(onParent.length, 1, 'retirement never strands money');

  // Another wallet's receive address is not reachable through this parent.
  const other = await makeParent(ctx, key, { spend_cap_raw: '500000000' });
  const cross = await call(ctx, 'POST', `wallets/${other.id}/receive-addresses/${a.id}/sweep`, { bearer: key, body: {} });
  assert.equal(cross.status, 404);
  assert.equal((cross.value as { code?: string }).code, 'RECEIVE_NOT_FOUND');
});

// Fee sponsorship (2026-12-06, the architect's order): a wallet
// that received tokens but holds 0 SOL must still be able to move
// them — the $1 rails-test wallet proved the gap (USDC in, no SOL
// for the fee, no sponsored fee-payer path). The battery proves:
// a policy-passing transfer from a 0-SOL wallet is built with the
// account's fee sponsor as fee payer and BOTH signatures land
// (sponsor slot 0, wallet slot 1, each verifying against its own
// key); a policy-FAILING transfer gets no sponsorship; sponsor
// caps refuse by name and chain fee.sponsor_refused; with no
// sponsor configured the doors behave exactly as before, with the
// gap named on the quote. All RPC rides a stub.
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
import {
  verifyEd25519,
  base58Decode,
  parseSolanaTransaction,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const SEND_RESULT = '4xJvKpQzRtYuHsDfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWx';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';

interface StubState {
  balances: Map<string, number>;
  destAtaExists: boolean;
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'sendTransaction': return SEND_RESULT;
        case 'getAccountInfo': {
          if (String(params[0]) === USDC) {
            return { context: { slot: 1 }, value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } };
          }
          return { context: { slot: 1 }, value: state.destAtaExists ? { lamports: 2039280, owner: TOKEN_PROGRAM_ID } : null };
        }
        default: return null;
      }
    };
    const one = (req: { method?: string; params?: unknown[]; id?: unknown }) => ({
      jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? ''), (req.params ?? []) as unknown[]),
    });
    const payload = Array.isArray(parsed) ? parsed.map(one) : one((parsed ?? {}) as { method?: string });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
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
    sql,
    masterSecret: 'fee-sponsor-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const segments = path.split('/').filter(Boolean);
  const req: ApiRequest = {
    method, segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Fee Sponsor Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<Record<string, unknown>>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return (res.value as { trail: Array<Record<string, unknown>> }).trail;
}

async function makeWallet(ctx: HandlerContext, key: string, cap = '25000000'): Promise<{ id: string; address: string }> {
  const res = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: cap } },
  });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string };
}

async function provisionSponsor(
  ctx: HandlerContext, key: string, body: Record<string, unknown> = {},
): Promise<{ status: number; value: Record<string, unknown> }> {
  const res = await call(ctx, 'POST', 'account/fee-sponsor', {
    bearer: key, body: { acknowledge_unprotected: true, ...body },
  });
  return res as { status: number; value: Record<string, unknown> };
}

function sigSlot(txB64: string, slot: number): Uint8Array {
  const parts = parseSolanaTransaction(txB64);
  const start = parts.messageOffset - (parts.signatureCount - slot) * 64;
  return parts.wire.subarray(start, start + 64);
}

test('fee sponsorship: a 0-SOL wallet holding USDC sends with the sponsor as fee payer — both signatures verify', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key);
  assert.equal(sp.status, 201, JSON.stringify(sp.value));
  const sponsor = sp.value as unknown as { id: string; address: string };
  state.balances.set(w.address, 0); // the $1 wallet's exact state: tokens, no SOL
  state.balances.set(sponsor.address, 1_000_000_000);

  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const q = quote.value as { fee_sponsored: boolean; fee_payer: string; fee_lamports: number };
  assert.equal(q.fee_sponsored, true);
  assert.equal(q.fee_payer, sponsor.address);
  assert.equal(q.fee_lamports, 5000);

  const res = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, sign: true, submit: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as {
    signed_transaction: string; signature: string; fee_sponsored: boolean;
    submission: { signature: string };
  };
  assert.equal(v.fee_sponsored, true);
  assert.equal(v.submission.signature, SEND_RESULT);
  const parts = parseSolanaTransaction(v.signed_transaction);
  assert.equal(parts.signatureCount, 2, 'two signature slots: sponsor + wallet');
  assert.equal(Buffer.from(parts.accountKeys[0]).toString('hex'), Buffer.from(base58Decode(sponsor.address)).toString('hex'), 'slot 0 key is the sponsor (fee payer)');
  assert.equal(Buffer.from(parts.accountKeys[1]).toString('hex'), Buffer.from(base58Decode(w.address)).toString('hex'), 'slot 1 key is the sending wallet');
  assert.ok(verifyEd25519(base58Decode(sponsor.address), parts.message, sigSlot(v.signed_transaction, 0)), 'sponsor signature verifies');
  assert.ok(verifyEd25519(base58Decode(w.address), parts.message, sigSlot(v.signed_transaction, 1)), 'wallet signature verifies');
  const trail = await auditEvents(ctx, key, w.id);
  const sponsored = trail.find((e) => e.event === 'fee.sponsored');
  assert.ok(sponsored, 'fee.sponsored is chained');
  const detail = sponsored!.detail as { sponsor_id: string; lamports: number; signature: string };
  assert.equal(detail.sponsor_id, sponsor.id);
  assert.equal(detail.lamports, 5000);
  assert.equal(detail.signature, SEND_RESULT);
});

test('fee sponsorship: a missing destination ATA is sponsored too — base fee + rent, sponsor funds the create', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: false };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key);
  const sponsor = sp.value as unknown as { id: string; address: string };
  state.balances.set(w.address, 0);
  state.balances.set(sponsor.address, 1_000_000_000);
  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  const q = quote.value as { fee_sponsored: boolean; fee_lamports: number };
  assert.equal(q.fee_sponsored, true);
  assert.equal(q.fee_lamports, 5000 + 754475);
  const res = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, sign: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const parts = parseSolanaTransaction((res.value as { signed_transaction: string }).signed_transaction);
  assert.equal(parts.signatureCount, 2);
  const trail = await auditEvents(ctx, key, w.id);
  const sponsored = trail.find((e) => e.event === 'fee.sponsored');
  assert.ok(sponsored);
  assert.equal((sponsored!.detail as { lamports: number }).lamports, 5000 + 754475);
});

test('fee sponsorship: a policy-failing transfer receives NO sponsorship', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, '500'); // cap below the amount
  const sp = await provisionSponsor(ctx, key);
  const sponsor = sp.value as unknown as { address: string };
  state.balances.set(w.address, 0);
  state.balances.set(sponsor.address, 1_000_000_000);
  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  const q = quote.value as { fee_sponsored: boolean; fee_payer: string; fee_sponsorship_gap?: { state: string } };
  assert.equal(q.fee_sponsored, false);
  assert.equal(q.fee_payer, w.address);
  assert.equal(q.fee_sponsorship_gap?.state, 'policy');
  const unsigned = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  assert.equal(unsigned.status, 200, JSON.stringify(unsigned.value));
  const parts = parseSolanaTransaction((unsigned.value as { unsigned_transaction: string }).unsigned_transaction);
  assert.equal(parts.signatureCount, 1, 'built unsponsored: the wallet alone is the fee payer');
  const signed = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, sign: true },
  });
  assert.equal(signed.status, 403, JSON.stringify(signed.value));
  assert.equal((signed.value as { code: string }).code, 'WALLET_POLICY_CAP');
  const trail = await auditEvents(ctx, key, w.id);
  assert.ok(!trail.some((e) => e.event === 'fee.sponsored'), 'no sponsorship was ever chained');
});

test('fee sponsorship: sponsor over its per-transaction cap refuses by name, chained on build only', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key, { per_tx_cap_lamports: '4000' }); // below the 5000 base fee
  const sponsor = sp.value as unknown as { address: string };
  state.balances.set(w.address, 0);
  state.balances.set(sponsor.address, 1_000_000_000);
  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  const q = quote.value as { fee_sponsored: boolean; fee_sponsorship_gap?: { state: string } };
  assert.equal(q.fee_sponsored, false);
  assert.equal(q.fee_sponsorship_gap?.state, 'over_cap');
  let trail = await auditEvents(ctx, key, w.id);
  assert.ok(!trail.some((e) => e.event === 'fee.sponsor_refused'), 'a quote never writes the chain');
  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  assert.equal((build.value as { fee_sponsored: boolean }).fee_sponsored, false);
  trail = await auditEvents(ctx, key, w.id);
  const refusal = trail.find((e) => e.event === 'fee.sponsor_refused');
  assert.ok(refusal, 'the refusal is chained on build');
  assert.equal((refusal!.detail as { rule: string }).rule, 'per_tx_cap');
});

test('fee sponsorship: the daily cap is derived from the audit chain — the second sponsorship of the day refuses', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key, { daily_cap_lamports: '5000' }); // exactly one base fee per day
  const sponsor = sp.value as unknown as { address: string };
  state.balances.set(w.address, 0);
  state.balances.set(sponsor.address, 1_000_000_000);
  const first = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, sign: true },
  });
  assert.equal(first.status, 200, JSON.stringify(first.value));
  assert.equal((first.value as { fee_sponsored: boolean }).fee_sponsored, true);
  const second = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, sign: true },
  });
  assert.equal(second.status, 200, JSON.stringify(second.value));
  assert.equal((second.value as { fee_sponsored: boolean }).fee_sponsored, false);
  const trail = await auditEvents(ctx, key, w.id);
  assert.equal(trail.filter((e) => e.event === 'fee.sponsored').length, 1, 'exactly one sponsorship landed');
  const refusal = trail.find((e) => e.event === 'fee.sponsor_refused');
  assert.ok(refusal);
  assert.equal((refusal!.detail as { rule: string }).rule, 'daily_cap');
});

test('fee sponsorship: an underfunded sponsor refuses by name and chains it', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key);
  const sponsor = sp.value as unknown as { address: string };
  state.balances.set(w.address, 0);
  state.balances.set(sponsor.address, 100); // below the 5000 fee
  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const b = build.value as { fee_sponsored: boolean; fee_sponsorship_gap?: { state: string } };
  assert.equal(b.fee_sponsored, false);
  assert.equal(b.fee_sponsorship_gap?.state, 'sponsor_underfunded');
  const trail = await auditEvents(ctx, key, w.id);
  const refusal = trail.find((e) => e.event === 'fee.sponsor_refused');
  assert.ok(refusal);
  assert.equal((refusal!.detail as { rule: string }).rule, 'sponsor_underfunded');
});

test('fee sponsorship: no sponsor configured — the honest gap, and the old behavior byte for byte', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  state.balances.set(w.address, 0);
  const read = await call(ctx, 'GET', 'account/fee-sponsor', { bearer: key });
  assert.equal(read.status, 200, JSON.stringify(read.value));
  assert.equal((read.value as { state: string }).state, 'not_provisioned');
  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  const q = quote.value as { fee_sponsored: boolean; fee_payer: string; fee_sponsorship_gap?: { state: string } };
  assert.equal(q.fee_sponsored, false);
  assert.equal(q.fee_payer, w.address, 'the wallet remains its own fee payer');
  assert.equal(q.fee_sponsorship_gap?.state, 'no_sponsor');
  const build = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, sign: true, submit: true },
  });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const parts = parseSolanaTransaction((build.value as { signed_transaction: string }).signed_transaction);
  assert.equal(parts.signatureCount, 1, 'single-signer, exactly as before sponsorship existed');
  assert.equal((build.value as { submission: { signature: string } }).submission.signature, SEND_RESULT);
});

test('fee sponsorship: quote truthfulness — a wallet that can pay its own fee is never sponsored and shows no gap', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key);
  const sponsor = sp.value as unknown as { address: string };
  state.balances.set(w.address, 1_000_000_000);
  state.balances.set(sponsor.address, 1_000_000_000);
  const quote = await call(ctx, 'POST', `wallets/${w.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC },
  });
  const q = quote.value as Record<string, unknown>;
  assert.equal(q.fee_sponsored, false);
  assert.equal(q.fee_payer, w.address);
  assert.equal(q.fee_lamports, 5000);
  assert.ok(!('fee_sponsorship_gap' in q), 'no gap is claimed when there is none');
});

test('fee sponsorship: native SOL — a wallet covering the amount but not amount+fee is sponsored', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key);
  const sp = await provisionSponsor(ctx, key);
  const sponsor = sp.value as unknown as { address: string };
  state.balances.set(w.address, 3000); // covers the 1000-lamport amount, not 1000 + 5000 fee
  state.balances.set(sponsor.address, 1_000_000_000);
  const res = await call(ctx, 'POST', `wallets/${w.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000', sign: true, submit: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { signed_transaction: string; fee_sponsored: boolean; fee_payer: string };
  assert.equal(v.fee_sponsored, true);
  assert.equal(v.fee_payer, sponsor.address);
  const parts = parseSolanaTransaction(v.signed_transaction);
  assert.equal(parts.signatureCount, 2);
  assert.ok(verifyEd25519(base58Decode(sponsor.address), parts.message, sigSlot(v.signed_transaction, 0)));
  assert.ok(verifyEd25519(base58Decode(w.address), parts.message, sigSlot(v.signed_transaction, 1)));
});

test('fee sponsorship: provisioning — the long-term birth gate applies, provisioning is idempotent, caps ride the record', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  // Never-lose-a-wallet enforcement (2026-12-08): provisioning on a
  // bare account is no longer refused — the sponsor is born covered
  // by the engine's account recovery binding, like every wallet.
  const bare = await call(ctx, 'POST', 'account/fee-sponsor', { bearer: key, body: {} });
  assert.equal(bare.status, 201, JSON.stringify(bare.value));
  assert.equal((bare.value as { backup: { status: string } }).backup.status, 'account_recovery', 'the sponsor is born covered by the engine binding');
  const recovery = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
  const created = await call(ctx, 'POST', 'account/fee-sponsor', { bearer: key, body: { recovery_wallet: recovery } });
  // The bare call already provisioned (born covered) — this second
  // call is the idempotent read-back of the same sponsor.
  assert.equal(created.status, 200, JSON.stringify(created.value));
  assert.equal((created.value as { fee_sponsor_state: string }).fee_sponsor_state, 'already_provisioned');
  const v = created.value as {
    id: string; backup: { status: string };
    fee_sponsor: { per_tx_cap_lamports: string; daily_cap_lamports: string };
  };
  assert.equal(v.id, (bare.value as { id: string }).id, 'the same sponsor the bare call provisioned');
  assert.equal(v.backup.status, 'account_recovery', 'born covered: the recovery binding landed with the create');
  assert.equal(v.fee_sponsor.per_tx_cap_lamports, '10000000');
  assert.equal(v.fee_sponsor.daily_cap_lamports, '100000000');
  const again = await provisionSponsor(ctx, key);
  assert.equal(again.status, 200, JSON.stringify(again.value));
  assert.equal((again.value as { fee_sponsor_state: string }).fee_sponsor_state, 'already_provisioned');
  assert.equal((again.value as { id: string }).id, v.id, 'the same sponsor — never a second one');
  const read = await call(ctx, 'GET', 'account/fee-sponsor', { bearer: key });
  assert.equal((read.value as { state: string }).state, 'provisioned');
});

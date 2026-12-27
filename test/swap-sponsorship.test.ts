// Fee sponsorship for swap builds (2026-12-24, the architect's
// order after the rails-test live-fire): the sponsor machinery
// covered transfer builds only, so a wallet holding stablecoins
// + its 329,600-lamport rent could quote, build and policy-sign
// a pump.fun swap whose fee payer was itself — 754,475 of ATA
// rent + the network fee against a rent-only balance, an
// unexecutable transaction. This battery proves the extension:
// a judged Solana swap quote/build names the sponsor as fee
// payer (the venue transaction is rewritten to carry the
// sponsor in slot 0), both signatures verify, a missing
// destination ATA is created by a sponsor-paid leg at
// sign+submit BEFORE the swap submits (fee.sponsor_ata_leg
// chained, fee.sponsored carries the full judged total), the
// sell side (ATA exists) runs leg-free, and the refusals hold —
// no policy, no sponsorship; an underfunded sponsor, a chained
// refusal and an unrewritten transaction. All RPC + Jupiter
// ride stubs; the venue transaction is a real compiled v0
// transaction built by the tree's own program-tx builder.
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
  solanaMessageInstructions,
  insertSolanaFeePayer,
  solanaTxPriorityFeeLamports,
  buildSolanaProgramTx,
  associatedTokenAddress,
  ATA_PROGRAM_ID,
  COMPUTE_BUDGET_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const BLOCKHASH = '11111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PUMP = '9AvytnUKsLxPxFHFqS6VLxaxt5p6BhYNr53SD2Chpump';
const ROUTER = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const LEG_SIG = '3LegSig1111111111111111111111111111111111111111111111111111111111111111111111111';
const SWAP_SIG = '4SwapSig22222222222222222222222222222222222222222222222222222222222222222222222222';
const ATA_RENT = 754475; // the tree's fallback constant; the stub's rent read returns null on purpose
const PRIORITY = 200;    // 1,000 micro-lamports/CU x 200,000 CU
const BUY_FEE = 2 * 5000 + PRIORITY + ATA_RENT + 5000; // two slots + priority + ATA rent + the leg's own base fee
const SELL_FEE = 2 * 5000 + PRIORITY;

interface StubState {
  balances: Map<string, number>;
  existingAtas: Set<string>;
  pumpAta: string;
  usdcAta: string;
  sends: string[];
  sendSigs: string[];
}

function u32le(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff];
}
function u64le(n: bigint): number[] {
  const out: number[] = [];
  let v = n;
  for (let i = 0; i < 8; i++) { out.push(Number(v & 0xffn)); v >>= 8n; }
  return out;
}

/** The venue transaction, Jupiter-shaped: the wallet is the fee
 *  payer; ComputeBudget limit + price ride first; an ATA-create
 *  instruction naming the wallet as funder; a router swap. */
function venueTx(userPublicKey: string, outMint: string, version: 'legacy' | 'v0' = 'v0'): string {
  const ata = associatedTokenAddress(userPublicKey, outMint, TOKEN_PROGRAM_ID);
  return buildSolanaProgramTx({
    feePayer: userPublicKey,
    blockhash: BLOCKHASH,
    version,
    instructions: [
      { programId: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: new Uint8Array([2, ...u32le(200_000)]) },
      { programId: COMPUTE_BUDGET_PROGRAM_ID, accounts: [], data: new Uint8Array([3, ...u64le(1000n)]) },
      {
        programId: ATA_PROGRAM_ID,
        accounts: [
          { pubkey: userPublicKey, signer: true, writable: true },
          { pubkey: ata, signer: false, writable: true },
          { pubkey: userPublicKey, signer: false, writable: false },
          { pubkey: outMint, signer: false, writable: false },
          { pubkey: '11111111111111111111111111111111', signer: false, writable: false },
          { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false },
        ],
        data: new Uint8Array([1]),
      },
      {
        programId: ROUTER,
        accounts: [
          { pubkey: userPublicKey, signer: true, writable: true },
          { pubkey: ata, signer: false, writable: true },
        ],
        data: new Uint8Array([9, 9, 9]),
      },
    ],
  });
}

function makeStub(state: StubState) {
  return (async (input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
      const u = new URL(url);
      return new Response(JSON.stringify({
        inputMint: u.searchParams.get('inputMint'), outputMint: u.searchParams.get('outputMint'),
        inAmount: u.searchParams.get('amount') ?? '0', outAmount: '396144796', otherAmountThreshold: '390000000',
        swapMode: 'ExactIn', slippageBps: 100, priceImpactPct: '0.0078', routePlan: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('lite-api.jup.ag/swap/v1/swap')) {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { userPublicKey: string; quoteResponse: { outputMint: string } };
      return new Response(JSON.stringify({
        swapTransaction: venueTx(body.userPublicKey, body.quoteResponse.outputMint),
        lastValidBlockHeight: 9999,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
    const resultFor = (method: string, params: unknown[]): unknown => {
      switch (method) {
        case 'getBalance': return { context: { slot: 1 }, value: state.balances.get(String(params[0])) ?? 0 };
        case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
        case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
        case 'getMinimumBalanceForRentExemption': return null; // the live read declines; the fallback constant prices the rent
        case 'sendTransaction': {
          state.sends.push(String(params[0]));
          state.existingAtas.add(state.pumpAta); // the leg (or the swap's own create) lands the account
          state.existingAtas.add(state.usdcAta);
          return state.sendSigs.length ? state.sendSigs.shift() : SWAP_SIG;
        }
        case 'getAccountInfo': {
          const p = String(params[0]);
          if (p === state.pumpAta || p === state.usdcAta) {
            return { context: { slot: 1 }, value: state.existingAtas.has(p) ? { lamports: ATA_RENT, owner: TOKEN_PROGRAM_ID } : null };
          }
          if (p === PUMP || p === USDC) {
            return { context: { slot: 1 }, value: { lamports: 1000000, owner: TOKEN_PROGRAM_ID } };
          }
          return { context: { slot: 1 }, value: null };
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
    masterSecret: 'swap-sponsor-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: 'https://relay.test',
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer ?? OPERATOR,
    ip: '203.0.113.9', query: {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Swap Sponsor Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function auditEvents(ctx: HandlerContext, key: string, walletId: string): Promise<Array<Record<string, unknown>>> {
  const res = await call(ctx, 'GET', `wallets/${walletId}/audit`, { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  return (res.value as { trail: Array<Record<string, unknown>> }).trail;
}

function sigSlot(txB64: string, slot: number): Uint8Array {
  const parts = parseSolanaTransaction(txB64);
  const start = parts.messageOffset - (parts.signatureCount - slot) * 64;
  return parts.wire.subarray(start, start + 64);
}

interface Rig { ctx: HandlerContext; key: string; wallet: { id: string; address: string }; sponsor: { id: string; address: string }; state: StubState }

async function rig(outputAtaExists: boolean): Promise<Rig> {
  const state: StubState = { balances: new Map(), existingAtas: new Set(), pumpAta: '', usdcAta: '', sends: [], sendSigs: [] };
  const { ctx } = makeCtx(state);
  const key = await mintAccount(ctx);
  const wRes = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  assert.equal(wRes.status, 201, JSON.stringify(wRes.value));
  const wallet = wRes.value as { id: string; address: string };
  const spRes = await call(ctx, 'POST', 'account/fee-sponsor', {
    bearer: key,
    body: { acknowledge_unprotected: true, per_tx_cap_lamports: '2000000', daily_cap_lamports: '10000000' },
  });
  assert.equal(spRes.status, 201, JSON.stringify(spRes.value));
  const sponsor = spRes.value as unknown as { id: string; address: string };
  state.balances.set(wallet.address, 329_600); // rent only — the rails-test state
  state.balances.set(sponsor.address, 1_000_000_000);
  state.pumpAta = associatedTokenAddress(wallet.address, PUMP, TOKEN_PROGRAM_ID);
  state.usdcAta = associatedTokenAddress(wallet.address, USDC, TOKEN_PROGRAM_ID);
  if (outputAtaExists) {
    state.existingAtas.add(state.pumpAta);
    state.existingAtas.add(state.usdcAta);
  }
  return { ctx, key, wallet, sponsor, state };
}

test('swap sponsorship: the buy — sponsor takes the fee-payer slot, the ATA leg lands first, both signatures verify', async () => {
  const { ctx, key, wallet, sponsor, state } = await rig(false);
  state.sendSigs = [LEG_SIG, SWAP_SIG];

  const quote = await call(ctx, 'POST', `wallets/${wallet.id}/swap/quote`, {
    bearer: key, body: { token_in: 'USDC', token_out: PUMP, amount: '500000', slippage_bps: 100 },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const q = quote.value as { fee_sponsored: boolean; fee_payer: string; fee_lamports: number; fee_sponsor_ata?: { rent_lamports: number; state: string } };
  assert.equal(q.fee_sponsored, true, 'the quote names the sponsorship');
  assert.equal(q.fee_payer, sponsor.address);
  assert.equal(q.fee_lamports, BUY_FEE - PRIORITY, 'the quote prices both slots + ATA rent + the leg fee; the priority fee is priced at build, from the transaction itself');
  assert.equal(q.fee_sponsor_ata?.rent_lamports, ATA_RENT);

  const unsigned = await call(ctx, 'POST', `wallets/${wallet.id}/swap/build`, {
    bearer: key, body: { token_in: 'USDC', token_out: PUMP, amount: '500000', slippage_bps: 100 },
  });
  assert.equal(unsigned.status, 200, JSON.stringify(unsigned.value));
  const u = unsigned.value as { unsigned_transaction: string; fee_sponsored: boolean; fee_lamports: number };
  assert.equal(u.fee_sponsored, true);
  assert.equal(u.fee_lamports, BUY_FEE, 'the build\u2019s judged fee is the full total — priority included');
  const uParts = parseSolanaTransaction(u.unsigned_transaction);
  assert.equal(uParts.signatureCount, 2, 'the rewritten build carries two signature slots');
  assert.equal(Buffer.from(uParts.accountKeys[0]).toString('hex'), Buffer.from(base58Decode(sponsor.address)).toString('hex'), 'slot 0 is the sponsor');
  assert.equal(Buffer.from(uParts.accountKeys[1]).toString('hex'), Buffer.from(base58Decode(wallet.address)).toString('hex'), 'slot 1 is the wallet');
  const ataIx = solanaMessageInstructions(uParts).find((ix) => {
    const p = uParts.accountKeys[ix.programIdIndex];
    return p && Buffer.from(p).toString('hex') === Buffer.from(base58Decode(ATA_PROGRAM_ID)).toString('hex');
  });
  assert.ok(ataIx, 'the ATA instruction survives the rewrite');
  assert.equal(ataIx!.accountIndices[0], 1, 'its funder index shifted from the wallet (0) to the wallet\u2019s new slot (1)');

  const signedOnly = await call(ctx, 'POST', `wallets/${wallet.id}/swap/build`, {
    bearer: key, body: { token_in: 'USDC', token_out: PUMP, amount: '500000', slippage_bps: 100, sign: true },
  });
  assert.equal(signedOnly.status, 200, JSON.stringify(signedOnly.value));
  const s = signedOnly.value as { signed_transaction: string; wallet_signature: string; fee_sponsor_signature: string; fee_sponsor_ata?: { state: string } };
  assert.equal(state.sends.length, 0, 'a sign-only build submits nothing — the leg stays pending');
  assert.ok(s.fee_sponsor_ata?.state.startsWith('pending'), 'the leg is named as a pending term on the sign-only answer');
  const sParts = parseSolanaTransaction(s.signed_transaction);
  assert.ok(verifyEd25519(base58Decode(sponsor.address), sParts.message, sigSlot(s.signed_transaction, 0)), 'sponsor signature verifies over the rewritten message');
  assert.ok(verifyEd25519(base58Decode(wallet.address), sParts.message, sigSlot(s.signed_transaction, 1)), 'wallet signature verifies over the rewritten message');
  assert.equal(s.wallet_signature.length > 0, true);

  const done = await call(ctx, 'POST', `wallets/${wallet.id}/swap/build`, {
    bearer: key, body: { token_in: 'USDC', token_out: PUMP, amount: '500000', slippage_bps: 100, sign: true, submit: true },
  });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  const d = done.value as { submission: { signature: string }; fee_sponsor_ata?: { state: string; signature: string } };
  assert.equal(state.sends.length, 2, 'the leg submits first, then the swap');
  const legParts = parseSolanaTransaction(state.sends[0]);
  assert.equal(Buffer.from(legParts.accountKeys[0]).toString('hex'), Buffer.from(base58Decode(sponsor.address)).toString('hex'), 'the leg\u2019s fee payer is the sponsor');
  const legIx = solanaMessageInstructions(legParts)[0];
  const legProgram = legParts.accountKeys[legIx.programIdIndex];
  assert.equal(Buffer.from(legProgram).toString('hex'), Buffer.from(base58Decode(ATA_PROGRAM_ID)).toString('hex'), 'the leg is a create-ATA instruction');
  assert.equal(legIx.data.length, 0, 'the classic create (not the swap\u2019s idempotent form)');
  assert.equal(d.submission.signature, SWAP_SIG, 'the swap itself is the second submission');
  assert.equal(d.fee_sponsor_ata?.signature, LEG_SIG);
  assert.ok(d.fee_sponsor_ata?.state.startsWith('created'), 'the leg reads back as created');

  const trail = await auditEvents(ctx, key, wallet.id);
  const leg = trail.find((e) => e.event === 'fee.sponsor_ata_leg');
  assert.ok(leg, 'fee.sponsor_ata_leg is chained');
  assert.equal((leg!.detail as { lamports: number }).lamports, ATA_RENT);
  const sponsored = trail.find((e) => e.event === 'fee.sponsored');
  assert.ok(sponsored, 'fee.sponsored is chained');
  assert.equal((sponsored!.detail as { lamports: number }).lamports, BUY_FEE, 'the chained total is the judged total — rent and leg included');
});

test('swap sponsorship: the sell — destination ATA exists, no leg, one submission', async () => {
  const { ctx, key, wallet, sponsor, state } = await rig(true);
  state.sendSigs = [SWAP_SIG];
  const quote = await call(ctx, 'POST', `wallets/${wallet.id}/swap/quote`, {
    bearer: key, body: { token_in: PUMP, token_out: 'USDC', amount: '1000000', slippage_bps: 100 },
  });
  const q = quote.value as { fee_sponsored: boolean; fee_payer: string; fee_lamports: number; fee_sponsor_ata?: unknown };
  assert.equal(q.fee_sponsored, true);
  assert.equal(q.fee_payer, sponsor.address);
  assert.equal(q.fee_lamports, SELL_FEE - PRIORITY, 'no rent leg when the destination account exists (the priority fee prices at build, as on the buy)');
  assert.equal(q.fee_sponsor_ata, undefined);
  const done = await call(ctx, 'POST', `wallets/${wallet.id}/swap/build`, {
    bearer: key, body: { token_in: PUMP, token_out: 'USDC', amount: '1000000', slippage_bps: 100, sign: true, submit: true },
  });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  assert.equal(state.sends.length, 1, 'exactly one submission — the swap');
  const trail = await auditEvents(ctx, key, wallet.id);
  assert.equal((trail.find((e) => e.event === 'fee.sponsored')!.detail as { lamports: number }).lamports, SELL_FEE);
});

test('swap sponsorship: a policy-failing swap gets no sponsorship — and an underfunded sponsor refuses chained, payer unchanged', async () => {
  const overCap = await rig(false);
  const b1 = await call(overCap.ctx, 'POST', `wallets/${overCap.wallet.id}/swap/build`, {
    bearer: overCap.key, body: { token_in: 'USDC', token_out: PUMP, amount: '30000000', slippage_bps: 100 },
  });
  assert.equal(b1.status, 200, JSON.stringify(b1.value));
  const v1 = b1.value as { fee_sponsored: boolean; fee_payer: string; unsigned_transaction: string; fee_sponsorship_gap?: { state: string } };
  assert.equal(v1.fee_sponsored, false, 'an amount over the wallet\u2019s own cap is never sponsored');
  assert.equal(v1.fee_sponsorship_gap?.state, 'policy');
  assert.equal(Buffer.from(parseSolanaTransaction(v1.unsigned_transaction).accountKeys[0]).toString('hex'),
    Buffer.from(base58Decode(overCap.wallet.address)).toString('hex'), 'the unrewritten build keeps the wallet as payer');

  const poor = await rig(false);
  poor.state.balances.set(poor.sponsor.address, 100_000); // below the judged fee
  const b2 = await call(poor.ctx, 'POST', `wallets/${poor.wallet.id}/swap/build`, {
    bearer: poor.key, body: { token_in: 'USDC', token_out: PUMP, amount: '500000', slippage_bps: 100 },
  });
  const v2 = b2.value as { fee_sponsored: boolean; fee_sponsorship_gap?: { state: string } };
  assert.equal(v2.fee_sponsored, false);
  assert.equal(v2.fee_sponsorship_gap?.state, 'sponsor_underfunded');
  const trail = await auditEvents(poor.ctx, poor.key, poor.wallet.id);
  const refusal = trail.find((e) => e.event === 'fee.sponsor_refused');
  assert.ok(refusal, 'the refusal is chained');
  assert.equal((refusal!.detail as { rule: string }).rule, 'sponsor_underfunded');
});

test('fee-payer rewrite: structural pins — legacy + v0, refusals by construction', async () => {
  const { wallet, sponsor } = await rig(true);
  for (const version of ['legacy', 'v0'] as const) {
    const tx = venueTx(wallet.address, PUMP, version);
    assert.equal(solanaTxPriorityFeeLamports(tx), PRIORITY, `the priority fee reads off the ComputeBudget pair (${version})`);
    const rewritten = insertSolanaFeePayer(tx, sponsor.address, wallet.address);
    const parts = parseSolanaTransaction(rewritten);
    assert.equal(parts.version, version === 'legacy' ? 'legacy' : 0, 'the wire version survives the rewrite');
    assert.equal(parts.signatureCount, 2);
    assert.equal(Buffer.from(parts.accountKeys[0]).toString('hex'), Buffer.from(base58Decode(sponsor.address)).toString('hex'));
    assert.equal(Buffer.from(parts.accountKeys[1]).toString('hex'), Buffer.from(base58Decode(wallet.address)).toString('hex'));
    assert.throws(() => insertSolanaFeePayer(tx, sponsor.address, sponsor.address), /does not name the expected payer/);
    assert.throws(() => insertSolanaFeePayer(rewritten, sponsor.address, sponsor.address), /already appears/);
  }
});

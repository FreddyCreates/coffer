// v0 + priority fees (2026-12-24, legacy-audit item 2): Coffer's
// one serializer was legacy-only and no priority fee existed
// anywhere — a Coffer transaction paid the base fee in any
// congestion. The battery proves: the v0 compiler emits the
// versioned envelope over the SAME compiled message (the wire
// relation is asserted byte-for-byte); the transfer builders
// default to v0 while the program builder keeps its legacy
// default; a requested priority fee rides as a ComputeBudget
// limit+price pair priced from the network (75th percentile,
// capped) or named by the caller, is named in the quote's fee
// block, and is inside the total the fee-sponsor judge prices;
// malformed fee fields refuse guided; an uncongested or
// unreadable network prices honestly (no instruction, the gap
// named) and never breaks the transfer. All RPC rides a stub.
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
  buildSolanaNativeTransferTx,
  buildSolanaTokenTransferTx,
  buildSolanaProgramTx,
  transferComputeUnitLimit,
  priorityFeeLamports,
  parseSolanaTransaction,
  solanaMessageInstructions,
  solanaNativeOutflow,
  signSolanaTransaction,
  verifyEd25519,
  generateSolanaKeypair,
  base58Decode,
  base58Encode,
  COMPUTE_BUDGET_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const BLOCKHASH = '11111111111111111111111111111111';
const DEST = '6Wjb53hymTb13o9egqoHajV2vtRaYDnaojtKUtzEMAK9';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SEND_RESULT = '4xJvKpQzRtYuHsDfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWxYzAbCdEfGhJkLmNpQrStUvWx';

function u32leAt(data: Uint8Array, at: number): number {
  return new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
}
function u64leAt(data: Uint8Array, at: number): bigint {
  return new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
}

// ---------- the pure compiler ----------

test('v0 compiler: the v0 wire is the legacy wire + the version byte + an empty lookups section', () => {
  const kp = generateSolanaKeypair();
  const input = { from: kp.address, to: DEST, lamports: 123_456n, blockhash: BLOCKHASH };
  const legacy = Buffer.from(buildSolanaNativeTransferTx({ ...input, version: 'legacy' }), 'base64');
  const v0 = Buffer.from(buildSolanaNativeTransferTx({ ...input, version: 'v0' }), 'base64');
  const parts = parseSolanaTransaction(buildSolanaNativeTransferTx({ ...input, version: 'legacy' }));
  const sigSection = parts.messageOffset; // shortvec count + zeroed slots
  const expected = Buffer.concat([
    legacy.subarray(0, sigSection),
    Buffer.from([0x80]),
    legacy.subarray(sigSection),
    Buffer.from([0x00]),
  ]);
  assert.ok(v0.equals(expected), 'v0 = legacy with 0x80 before the message and a 0x00 lookups count after it');
  const v0Parts = parseSolanaTransaction(buildSolanaNativeTransferTx({ ...input, version: 'v0' }));
  assert.equal(v0Parts.version, 0);
  assert.deepEqual(
    v0Parts.accountKeys.map((k) => base58Encode(k)),
    parts.accountKeys.map((k) => base58Encode(k)),
    'identical static account keys in both formats',
  );
});

test('defaults: transfer builders build v0; the program builder keeps the legacy default', () => {
  const kp = generateSolanaKeypair();
  const native = parseSolanaTransaction(buildSolanaNativeTransferTx({ from: kp.address, to: DEST, lamports: 1n, blockhash: BLOCKHASH }));
  assert.equal(native.version, 0, 'native transfer defaults to v0');
  const program = buildSolanaProgramTx({
    feePayer: kp.address, blockhash: BLOCKHASH,
    instructions: [{ programId: SYSTEM_PROGRAM_ID, accounts: [{ pubkey: kp.address, signer: true, writable: true }, { pubkey: DEST, signer: false, writable: true }], data: new Uint8Array(12) }],
  });
  assert.equal(parseSolanaTransaction(program).version, 'legacy', 'program builder default unchanged');
  const programV0 = buildSolanaProgramTx({
    feePayer: kp.address, blockhash: BLOCKHASH, version: 'v0',
    instructions: [{ programId: SYSTEM_PROGRAM_ID, accounts: [{ pubkey: kp.address, signer: true, writable: true }, { pubkey: DEST, signer: false, writable: true }], data: new Uint8Array(12) }],
  });
  assert.equal(parseSolanaTransaction(programV0).version, 0, 'program builder takes v0 when a caller pins it');
});

test('priority pair: ComputeBudget limit+price ride first, at the shape limit and the named price', () => {
  const kp = generateSolanaKeypair();
  const tx = buildSolanaNativeTransferTx({
    from: kp.address, to: DEST, lamports: 5_000n, blockhash: BLOCKHASH,
    priorityFeeMicroLamports: 250_000n,
  });
  const parts = parseSolanaTransaction(tx);
  const ixs = solanaMessageInstructions(parts);
  assert.equal(ixs.length, 3, 'budget pair + the transfer');
  const cb = base58Encode(parts.accountKeys[ixs[0].programIdIndex]);
  assert.equal(cb, COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(ixs[0].data[0], 2, 'SetComputeUnitLimit first');
  assert.equal(u32leAt(ixs[0].data, 1), 1_000, 'the native shape limit');
  assert.equal(ixs[1].data[0], 3, 'SetComputeUnitPrice second');
  assert.equal(u64leAt(ixs[1].data, 1), 250_000n, 'the named price');
  assert.equal(base58Encode(parts.accountKeys[ixs[2].programIdIndex]), SYSTEM_PROGRAM_ID, 'then the transfer itself');

  const tokenTx = buildSolanaTokenTransferTx({
    from: kp.address, mint: USDC,
    sourceAta: DEST, destAta: DEST, destOwner: DEST,
    amount: 1n, decimals: 6, tokenProgramId: TOKEN_PROGRAM_ID,
    destAtaExists: false, blockhash: BLOCKHASH,
    priorityFeeMicroLamports: 10_000n,
  });
  const tParts = parseSolanaTransaction(tokenTx);
  const tIxs = solanaMessageInstructions(tParts);
  assert.equal(u32leAt(tIxs[0].data, 1), 40_000, 'token + ATA-create shape limit (10,000 + 30,000)');
  assert.equal(tIxs.length, 4, 'budget pair + create-ATA + transferChecked');
});

test('fee math: the CU limit table and the ceil arithmetic', () => {
  assert.equal(transferComputeUnitLimit({ kind: 'native' }), 1_000);
  assert.equal(transferComputeUnitLimit({ kind: 'native', memo: true }), 1_500);
  assert.equal(transferComputeUnitLimit({ kind: 'token', destAtaExists: true }), 10_000);
  assert.equal(transferComputeUnitLimit({ kind: 'token', destAtaExists: false }), 40_000);
  assert.equal(priorityFeeLamports(1_000, 250_000n), 250n);
  assert.equal(priorityFeeLamports(1_000, 1n), 1n, 'ceil: a fraction of a lamport rounds up to 1');
  assert.equal(priorityFeeLamports(40_000, 10_000n), 400n);
  assert.equal(priorityFeeLamports(1_000, 0n), 0n);
});

test('a v0 build signs in-house, verifies, and the outflow judge reads it', () => {
  const kp = generateSolanaKeypair();
  const tx = buildSolanaNativeTransferTx({ from: kp.address, to: DEST, lamports: 777_000n, blockhash: BLOCKHASH });
  const signed = signSolanaTransaction(kp.secretKey64, tx);
  const parts = parseSolanaTransaction(signed.signedTransaction);
  assert.equal(parts.version, 0);
  const sigStart = parts.messageOffset - 64;
  const sig = parts.wire.subarray(sigStart, sigStart + 64);
  assert.ok(verifyEd25519(kp.publicKey, parts.message, sig), 'the signature verifies over the v0 message (version byte included)');
  assert.equal(base58Encode(sig), signed.signature);
  assert.equal(solanaNativeOutflow(parts, kp.publicKey), 777_000n, 'the policy judge reads the v0 outflow');
});

// ---------- the door (stubbed RPC) ----------

const OPERATOR = 'test-operator-token';

interface StubState {
  balances: Map<string, number>;
  destAtaExists: boolean;
  /** getRecentPrioritizationFees answer: an entry list, or null
   *  (a non-array result — the unreadable case). */
  prioFees: Array<{ slot: number; prioritizationFee: number }> | null;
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
        case 'getMinimumBalanceForRentExemption': return 754475;
        case 'getRecentPrioritizationFees': return state.prioFees;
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

function makeCtx(state: StubState): { ctx: HandlerContext } {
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
    masterSecret: 'v0-test-master',
    operatorKey: OPERATOR,
    fetchFn: makeStub(state),
    dekCache: new Map(),
    purseSecret: '',
    relayUrl: '',
  };
  return { ctx };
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

async function setup(state: StubState): Promise<{ ctx: HandlerContext; key: string; wallet: { id: string; address: string } }> {
  const { ctx } = makeCtx(state);
  const keys = await call(ctx, 'POST', 'keys', { body: { account: 'V0 Test' } });
  assert.equal(keys.status, 201, JSON.stringify(keys.value));
  const key = (keys.value as { api_key: string }).api_key;
  const w = await call(ctx, 'POST', 'wallets', {
    bearer: key,
    body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '25000000' } },
  });
  assert.equal(w.status, 201, JSON.stringify(w.value));
  return { ctx, key, wallet: w.value as { id: string; address: string } };
}

/** 100 recent slots: 60 at 1,000 and 40 at 9,000 microLamports —
 *  the 75th percentile of the nonzero set is 9,000. */
function congestedFees(): Array<{ slot: number; prioritizationFee: number }> {
  const out: Array<{ slot: number; prioritizationFee: number }> = [];
  for (let i = 0; i < 100; i++) out.push({ slot: 1000 + i, prioritizationFee: i < 60 ? 1_000 : 9_000 });
  return out;
}

interface FeeBlock {
  lamports: number;
  priority_fee?: {
    lamports: number; micro_lamports_per_cu: number; compute_unit_limit: number;
    source: string; included: boolean; samples?: number; percentile?: number;
    capped?: boolean; cap_micro_lamports_per_cu?: number; note?: string;
  };
}

test('door: an unadorned quote keeps the historical shape and names v0', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: null };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { transaction_version: string; fee: FeeBlock };
  assert.equal(v.transaction_version, 'v0');
  assert.equal(v.fee.lamports, 5000);
  assert.equal(v.fee.priority_fee, undefined, 'no priority fee was asked for, so none is named');
});

test('door: priority_fee:true prices from the network — percentile, cap discipline, named in the fee block', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: congestedFees() };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { fee: FeeBlock };
  const pf = v.fee.priority_fee;
  assert.ok(pf, 'the priority fee is named');
  assert.equal(pf!.source, 'network');
  assert.equal(pf!.micro_lamports_per_cu, 9_000, 'the 75th percentile of the nonzero samples');
  assert.equal(pf!.samples, 100);
  assert.equal(pf!.percentile, 75);
  assert.equal(pf!.compute_unit_limit, 1_000);
  assert.equal(pf!.lamports, 9, 'ceil(1,000 CU × 9,000 micro / 1e6)');
  assert.equal(pf!.included, true);
  assert.equal(v.fee.lamports, 5_009, 'the total is base + priority');
});

test('door: a network-priced build carries the ComputeBudget pair at the quoted price', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: congestedFees() };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { unsigned_transaction: string; transaction_format: string; transaction_version: string; fee: FeeBlock };
  assert.equal(v.transaction_version, 'v0');
  assert.match(v.transaction_format, /v0/);
  const parts = parseSolanaTransaction(v.unsigned_transaction);
  assert.equal(parts.version, 0);
  const ixs = solanaMessageInstructions(parts);
  assert.equal(base58Encode(parts.accountKeys[ixs[0].programIdIndex]), COMPUTE_BUDGET_PROGRAM_ID);
  assert.equal(u64leAt(ixs[1].data, 1), 9_000n, 'the built price is the quoted price');
  assert.equal(v.fee.priority_fee!.lamports, 9);
  assert.equal(v.fee.lamports, 5_009);
});

test('door: the legacy fallback keeps the priority fee — format pinned, fee intact', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: null };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: key,
    body: { to: DEST, amount: '1000000', transaction_version: 'legacy', priority_fee_micro_lamports: '200000' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { unsigned_transaction: string; transaction_format: string; fee: FeeBlock };
  assert.match(v.transaction_format, /legacy/);
  const parts = parseSolanaTransaction(v.unsigned_transaction);
  assert.equal(parts.version, 'legacy');
  const ixs = solanaMessageInstructions(parts);
  assert.equal(ixs.length, 3, 'the ComputeBudget pair rides the legacy build too');
  assert.equal(u64leAt(ixs[1].data, 1), 200_000n);
  assert.equal(v.fee.priority_fee!.source, 'caller');
  assert.equal(v.fee.priority_fee!.lamports, 200);
  assert.equal(v.fee.lamports, 5_200);
});

test('door: a caller price above the cap is clamped, and the quote names the cap', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: null };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee_micro_lamports: '5000000' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const pf = (res.value as { fee: FeeBlock }).fee.priority_fee!;
  assert.equal(pf.micro_lamports_per_cu, 1_000_000);
  assert.equal(pf.capped, true);
  assert.equal(pf.cap_micro_lamports_per_cu, 1_000_000);
  assert.equal(pf.lamports, 1_000);
});

test('door: an uncongested network prices zero — no instruction rides, and the quote says why', async () => {
  const zero = Array.from({ length: 150 }, (_, i) => ({ slot: 2000 + i, prioritizationFee: 0 }));
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: zero };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { unsigned_transaction: string; fee: FeeBlock };
  assert.equal(v.fee.priority_fee!.included, false);
  assert.equal(v.fee.priority_fee!.lamports, 0);
  assert.match(v.fee.priority_fee!.note ?? '', /no prioritization fees/);
  assert.equal(v.fee.lamports, 5000);
  const ixs = solanaMessageInstructions(parseSolanaTransaction(v.unsigned_transaction));
  assert.equal(ixs.length, 1, 'the plain transfer alone — no zero-priced budget pair');
});

test('door: an unreadable network price proceeds base-only with the gap named', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: null };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { fee: FeeBlock };
  assert.equal(v.fee.priority_fee!.included, false);
  assert.match(v.fee.priority_fee!.note ?? '', /could not answer/);
  assert.equal(v.fee.lamports, 5000);
});

test('door: malformed format and fee fields refuse guided', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: null };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const bad1 = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee_micro_lamports: 'abc' },
  });
  assert.equal(bad1.status, 400);
  assert.equal((bad1.value as { code?: string }).code, 'BAD_PRIORITY_FEE');
  const bad2 = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', transaction_version: 'v9' },
  });
  assert.equal(bad2.status, 400);
  assert.equal((bad2.value as { code?: string }).code, 'BAD_TRANSACTION_VERSION');
  const bad3 = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: 'yes' },
  });
  assert.equal(bad3.status, 400);
  assert.equal((bad3.value as { code?: string }).code, 'BAD_PRIORITY_FEE');
});

test('door: a token build with an ATA create prices the priority fee over the full shape', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: false, prioFees: null };
  const { ctx, key, wallet } = await setup(state);
  state.balances.set(wallet.address, 10_000_000);
  const quote = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, priority_fee_micro_lamports: '10000' },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const q = quote.value as { fee: FeeBlock & { includes_ata_rent?: number } };
  assert.equal(q.fee.priority_fee!.compute_unit_limit, 40_000);
  assert.equal(q.fee.priority_fee!.lamports, 400);
  assert.equal(q.fee.includes_ata_rent, 754475);
  assert.equal(q.fee.lamports, 5000 + 754475 + 400, 'base + ATA rent + priority, one total');
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', token: USDC, priority_fee_micro_lamports: '10000' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const parts = parseSolanaTransaction((res.value as { unsigned_transaction: string }).unsigned_transaction);
  const ixs = solanaMessageInstructions(parts);
  assert.equal(ixs.length, 4, 'budget pair + create-ATA + transferChecked');
  assert.equal(u32leAt(ixs[0].data, 1), 40_000);
});

test('door: a sponsored build prices the priority fee into the sponsored total', async () => {
  const state: StubState = { balances: new Map(), destAtaExists: true, prioFees: congestedFees() };
  const { ctx, key, wallet } = await setup(state);
  const sp = await call(ctx, 'POST', 'account/fee-sponsor', {
    bearer: key, body: { acknowledge_unprotected: true },
  });
  assert.equal(sp.status, 201, JSON.stringify(sp.value));
  const sponsor = sp.value as unknown as { id: string; address: string };
  state.balances.set(wallet.address, 1_000_000); // covers the amount, not amount + fee
  state.balances.set(sponsor.address, 1_000_000_000);
  const quote = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/quote`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: true },
  });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  const q = quote.value as { fee_sponsored: boolean; fee_lamports: number };
  assert.equal(q.fee_sponsored, true);
  assert.equal(q.fee_lamports, 5_009, 'the sponsor judge priced base + priority');
  const res = await call(ctx, 'POST', `wallets/${wallet.id}/transfer/build`, {
    bearer: key, body: { to: DEST, amount: '1000000', priority_fee: true, sign: true, submit: true },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { signed_transaction: string; fee_sponsored: boolean };
  assert.equal(v.fee_sponsored, true);
  const parts = parseSolanaTransaction(v.signed_transaction);
  assert.equal(parts.version, 0, 'the sponsored build is v0');
  assert.equal(parts.signatureCount, 2, 'sponsor + wallet slots');
  const trail = await call(ctx, 'GET', `wallets/${wallet.id}/audit`, { bearer: key });
  const events = (trail.value as { trail: Array<Record<string, unknown>> }).trail;
  const sponsored = events.find((e) => e.event === 'fee.sponsored');
  assert.ok(sponsored, 'fee.sponsored is chained');
  assert.equal((sponsored!.detail as { lamports: number }).lamports, 5_009, 'the chained sponsored amount includes the priority fee');
});

test('door: base58 helpers stay honest (fixture sanity)', () => {
  assert.equal(base58Encode(base58Decode(DEST)), DEST);
});

// Coffer trade — battery. Runs the exact handler the Worker ships
// against node:sqlite, with the keyless trade upstreams (Jupiter +
// deBridge DLN) behind a fetch stub shaped from the providers' real
// responses (probed live 2026-11-15 — see the trade section of
// CHECKPOINT.md). No network, no signing, nothing submitted: builds
// are asserted as data (unsigned transaction + quote summary +
// audit row), exactly as the API serves them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
  resetRpcPool,
} from '../src/handler.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

const SOL = 'So11111111111111111111111111111111111111112';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const USDT_ETH = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const USDC_ETH = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const EVM_DST = '0x742d35Cc6634C0532925a3b844Bc454e4438f44e';
const ORDER_ID = '0xa0dc6e08abeebcf9686339b2593e512bc921a2b924f994048c78110904815c0e';

// A minimal versioned-transaction-shaped blob: the handler treats
// the DLN hex payload as opaque bytes and re-encodes it as base64;
// the fixture only needs to round-trip.
const DLN_TX_HEX = '0x' + '80' + '01' + 'aa'.repeat(64) + '00'.repeat(32);

function jsonRes(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function dlnEstimation() {
  return {
    srcChainTokenIn: {
      chainId: 7565164, address: USDC_SOL, symbol: 'USDC', decimals: 6,
      amount: '100674758', approximateOperatingExpense: '674758', approximateUsdValue: 100.674758,
    },
    dstChainTokenOut: {
      chainId: 8453, address: USDC_BASE, symbol: 'USDC', decimals: 6,
      amount: '99920018', recommendedAmount: '99920018', approximateUsdValue: 99.920018,
    },
    costsDetails: [
      { chain: '7565164', tokenIn: USDC_SOL, tokenOut: USDC_SOL, type: 'DlnProtocolFee', payload: { feeAmount: '40269', feeBps: '4', feeApproximateUsdValue: '0.040269' } },
      { chain: '8453', tokenIn: USDC_BASE, tokenOut: USDC_BASE, type: 'TakerMargin', payload: { feeAmount: '40253', feeBps: '4' } },
      { chain: '8453', tokenIn: USDC_BASE, tokenOut: USDC_BASE, type: 'EstimatedOperatingExpenses', payload: { feeAmount: '674218' } },
    ],
  };
}

function tradeFetch(mode: 'ok' | 'rationed' = 'ok'): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    if (mode === 'rationed') return jsonRes(429, { error: 'rate limited' });
    if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
      return jsonRes(200, {
        inputMint: SOL, inAmount: '100000000', outputMint: USDC_SOL, outAmount: '7128318',
        otherAmountThreshold: '7092677', swapMode: 'ExactIn', slippageBps: 50, platformFee: null,
        priceImpactPct: '0.0000065', swapUsdValue: '71.2631',
        routePlan: [{ swapInfo: { label: 'ZeroFi' }, percent: 100 }],
      });
    }
    if (url.includes('lite-api.jup.ag/swap/v1/swap')) {
      return jsonRes(200, { swapTransaction: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQ', lastValidBlockHeight: 123456 });
    }
    if (url.includes('/dln/order/create-tx')) {
      if (url.includes('srcChainId=7565164')) {
        return jsonRes(200, { estimation: dlnEstimation(), order: { approximateFulfillmentDelay: 11 }, orderId: ORDER_ID, tx: { data: DLN_TX_HEX }, fixFee: '15000000' });
      }
      // EVM source (ethereum): the tx is an EVM transaction object.
      return jsonRes(200, {
        estimation: {
          srcChainTokenIn: { chainId: 1, address: USDC_ETH, symbol: 'USDC', decimals: 6, amount: '100000000', approximateUsdValue: 100 },
          dstChainTokenOut: { chainId: 8453, address: USDC_BASE, symbol: 'USDC', decimals: 6, amount: '99900000', approximateUsdValue: 99.9 },
          costsDetails: [],
        },
        order: { approximateFulfillmentDelay: 11 }, orderId: ORDER_ID,
        tx: { to: '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251', data: '0x1234abcd', value: '0' },
      });
    }
    if (url.includes('/dln/order/quote')) {
      return jsonRes(200, { estimation: dlnEstimation(), order: { approximateFulfillmentDelay: 11 }, fixFee: '15000000' });
    }
    if (url.includes(`/dln/order/${ORDER_ID}/status`)) {
      return jsonRes(200, { orderId: ORDER_ID, status: 'Fulfilled' });
    }
    if (url.includes('/dln/order/') && url.includes('/status')) {
      return jsonRes(400, { errorCode: 15, errorId: 'UNKNOWN_ORDER', errorMessage: 'Order not found.' });
    }
    if (url.includes('/chain/estimation')) {
      return jsonRes(200, {
        estimation: {
          tokenIn: { address: USDT_ETH, symbol: 'USDT', decimals: 6, amount: '100000000', approximateUsdValue: 99.97 },
          tokenOut: { address: USDC_ETH, symbol: 'USDC', decimals: 6, amount: '99888074', minAmount: '99808100', approximateUsdValue: 99.89 },
          costsDetails: [],
        },
      });
    }
    if (url.includes('/chain/transaction')) {
      return jsonRes(200, {
        tokenIn: { address: USDT_ETH, symbol: 'USDT', decimals: 6, amount: '100000000', approximateUsdValue: 99.97 },
        tokenOut: { address: USDC_ETH, symbol: 'USDC', decimals: 6, amount: '99888074', minAmount: '99808100', approximateUsdValue: 99.89 },
        costsDetails: [],
        tx: { to: '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251', data: '0x258c16ee', value: '0' },
      });
    }
    throw new Error('unstubbed upstream url: ' + url);
  }) as unknown as typeof fetch;
}

function makeCtx(fetchFn?: typeof fetch): { ctx: HandlerContext; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const rows = stmt.all(...(params as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  initSchema(sql);
  return {
    ctx: {
      sql, masterSecret: MASTER, operatorKey: OPERATOR,
      fetchFn: fetchFn ?? tradeFetch(),
      dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
    },
    db,
  };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method, segments, body: opts.body ?? null,
    bearer: opts.bearer ?? null,
    ip: `10.1.0.${(ipCounter++ % 200) + 1}`, query: {},
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'Trade Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function makeWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as Record<string, unknown>;
}

test('trade: solana swap quote — jupiter route, amounts, zero platform fee', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'operational' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.provider, 'jupiter');
  assert.equal(v.input.symbol, 'SOL');
  assert.equal(v.output.amount, '7128318');
  assert.equal(v.min_received, '7092677');
  assert.deepEqual(v.route, ['ZeroFi']);
  assert.equal(v.fees.platform_fee, '0');
});

test('trade: solana swap build — unsigned tx returned, build audited, owner-signs stated', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'token' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/swap/build`, {
    bearer: key, body: { token_in: SOL, token_out: USDC_SOL, amount: '100000000' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(typeof v.unsigned_transaction, 'string');
  assert.match(String(v.signing), /UNSIGNED/);
  assert.match(String(v.signing), /signs it in-house under the wallet/);
  const audit = await call(ctx, 'GET', `wallets/${w.id}/audit`, { bearer: key });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((e) => e.event);
  assert.ok(events.includes('wallet.swap_built'), events.join(','));
});

test('trade: multisig — quote served with the Squads note, build refused by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const owner = (await makeWallet(ctx, key, { type: 'operational' })).address as string;
  const ms = await makeWallet(ctx, key, { type: 'multisig', owners: [owner], threshold: 1 });
  const q = await call(ctx, 'POST', `wallets/${ms.id}/swap/quote`, {
    bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(q.status, 200, JSON.stringify(q.value));
  assert.match(String((q.value as Record<string, unknown>).note), /Squads/);
  const b = await call(ctx, 'POST', `wallets/${ms.id}/swap/build`, {
    bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(b.status, 400);
  assert.equal((b.value as Record<string, unknown>).code, 'BUILD_NOT_APPLICABLE');
  const bb = await call(ctx, 'POST', `wallets/${ms.id}/bridge/build`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'base', dst_address: EVM_DST },
  });
  assert.equal(bb.status, 400);
  assert.equal((bb.value as Record<string, unknown>).code, 'BUILD_NOT_APPLICABLE');
});

test('trade: watch wallet builds with the sign-elsewhere note; bad shapes refused', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const target = (await makeWallet(ctx, key, { type: 'operational' })).address as string;
  const w = await makeWallet(ctx, key, { type: 'watch', address: target });
  const b = await call(ctx, 'POST', `wallets/${w.id}/swap/build`, {
    bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(b.status, 200, JSON.stringify(b.value));
  assert.match(String((b.value as Record<string, unknown>).note), /Watch-only/);
  const badMint = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: key, body: { token_in: 'not-a-mint', token_out: 'USDC', amount: '100' },
  });
  assert.equal(badMint.status, 400);
  const sameMint = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: key, body: { token_in: 'USDC', token_out: 'USDC', amount: '100' },
  });
  assert.equal(sameMint.status, 400);
  const badAmount = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '0' },
  });
  assert.equal(badAmount.status, 400);
});

test('trade: evm swap — DLN same-chain quote + build, EVM tx object', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'evm' });
  const q = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: key, body: { token_in: 'USDT', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(q.status, 200, JSON.stringify(q.value));
  const qv = q.value as any;
  assert.equal(qv.provider, 'debridge-dln');
  assert.equal(qv.output.amount, '99888074');
  assert.equal(qv.min_received, '99808100');
  const b = await call(ctx, 'POST', `wallets/${w.id}/swap/build`, {
    bearer: key, body: { token_in: 'USDT', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(b.status, 200, JSON.stringify(b.value));
  const bv = b.value as any;
  assert.equal(bv.unsigned_transaction.to, '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251');
  assert.match(String(bv.signing), /UNSIGNED/);
});

test('trade: bridge quote — USDC-first, every fee itemized in dollars, ETA printed', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'operational' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge/quote`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'base' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.provider, 'debridge-dln');
  assert.equal(v.destination.amount_out, '99920018');
  assert.equal(v.destination.amount_out_usd, 99.920018);
  assert.equal(v.source.amount_in, '100674758');
  assert.equal(v.estimated_time_seconds, 11);
  assert.equal(v.fees.length, 3);
  // protocol fee carries a provider USD value; taker margin + opex are
  // USDC-denominated, so their dollars are exact: total is complete.
  assert.equal(v.fees_complete, true);
  assert.ok(Math.abs(Number(v.total_fees_usd) - (0.040269 + 0.040253 + 0.674218)) < 1e-9, String(v.total_fees_usd));
});

test('trade: bridge build — order id + base64 tx (DLN hex re-encoded), build audited', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'operational' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge/build`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'base', dst_address: EVM_DST },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.order_id, ORDER_ID);
  const raw = Buffer.from(String(v.unsigned_transaction), 'base64');
  assert.equal(raw.toString('hex'), DLN_TX_HEX.slice(2));
  assert.match(String(v.signing), /UNSIGNED/);
  const audit = await call(ctx, 'GET', `wallets/${w.id}/audit`, { bearer: key });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((e) => e.event);
  assert.ok(events.includes('wallet.bridge_built'), events.join(','));
});

test('trade: bridge build from an evm wallet — EVM tx object, ethereum source', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'evm' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge/build`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'base', dst_address: EVM_DST },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.chain, 'ethereum');
  assert.equal(v.order_id, ORDER_ID);
  assert.equal(v.unsigned_transaction.to, '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251');
  assert.match(String(v.transaction_format), /evm/);
});

test('trade: bridge quote from an evm wallet — ethereum source, solana destination, summary contract pinned', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'evm' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge/quote`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'solana' },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.chain, 'ethereum');
  assert.equal(v.source.chain, 'ethereum');
  assert.equal(v.destination.chain, 'solana');
  assert.ok(Array.isArray(v.fees));
  assert.match(String(v.platform_fee), /^0/);
  // The summary contract the console renders: `token` is the token
  // ADDRESS (a string) and `symbol` is its sibling — the console
  // reads .symbol, and a fixture that encodes token as an object
  // hides a blank-symbol render against production.
  assert.equal(typeof v.source.token, 'string');
  assert.equal(typeof v.source.symbol, 'string');
  assert.equal(typeof v.destination.token, 'string');
  assert.equal(typeof v.destination.symbol, 'string');
});

test('trade: bridge build evm -> solana — EVM tx object, order id, allowance stated for an ERC-20 input', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'evm' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge/build`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'solana', dst_address: SOL },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.chain, 'ethereum');
  // A build nests its summary under `quote` (the quote endpoint
  // serves it at the top level) — the destination lives there.
  assert.equal(v.quote.destination.chain, 'solana');
  assert.equal(v.quote.source.chain, 'ethereum');
  assert.equal(v.order_id, ORDER_ID);
  assert.equal(v.unsigned_transaction.to, '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251');
  assert.match(String(v.transaction_format), /evm/);
  assert.match(String(v.signing), /UNSIGNED/);
  // USDC in is an ERC-20: DLN spends it through the router, so the
  // build must state the owner-signed approval step (the EVM swap
  // build has always stated it; the bridge build now does too).
  assert.match(String(v.signing), /approve the router/);
  const audit = await call(ctx, 'GET', `wallets/${w.id}/audit`, { bearer: key });
  const events = (audit.value as { trail: { event: string }[] }).trail.map((e) => e.event);
  assert.ok(events.includes('wallet.bridge_built'), events.join(','));
});

test('trade: bridge build evm -> base with a native input — no allowance step claimed', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'evm' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge/build`, {
    bearer: key, body: { token_in: 'ETH', amount: '100000000000000000', dst_chain: 'base', dst_address: EVM_DST },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as any;
  assert.equal(v.order_id, ORDER_ID);
  assert.match(String(v.signing), /UNSIGNED/);
  // ETH in is the native token: no ERC-20 allowance exists to state,
  // and the note must not invent one.
  assert.doesNotMatch(String(v.signing), /approve the router/);
});

test('trade: bridge guards — same chain named, unknown chain + bad recipient refused', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'operational' });
  const same = await call(ctx, 'POST', `wallets/${w.id}/bridge/quote`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'solana' },
  });
  assert.equal(same.status, 400);
  assert.match(String((same.value as Record<string, unknown>).error), /swap endpoints/);
  const unknown = await call(ctx, 'POST', `wallets/${w.id}/bridge/quote`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'dogechain' },
  });
  assert.equal(unknown.status, 400);
  const badDst = await call(ctx, 'POST', `wallets/${w.id}/bridge/build`, {
    bearer: key, body: { amount: '100000000', dst_chain: 'base', dst_address: 'not-an-address' },
  });
  assert.equal(badDst.status, 400);
});

test('trade: bridge status — fulfilled in plain words; unsubmitted order is honestly unknown', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const done = await call(ctx, 'GET', `bridge/${ORDER_ID}/status`, { bearer: key });
  assert.equal(done.status, 200, JSON.stringify(done.value));
  const dv = done.value as Record<string, unknown>;
  assert.equal(dv.state, 'fulfilled');
  assert.equal(dv.provider_status, 'Fulfilled');
  assert.match(String(dv.plain), /delivered/);
  const unknown = await call(ctx, 'GET', `bridge/0x${'11'.repeat(32)}/status`, { bearer: key });
  assert.equal(unknown.status, 200, JSON.stringify(unknown.value));
  const uv = unknown.value as Record<string, unknown>;
  assert.equal(uv.state, 'unknown');
  assert.match(String(uv.plain), /signs and submits/);
  const bad = await call(ctx, 'GET', 'bridge/not-an-order/status', { bearer: key });
  assert.equal(bad.status, 400);
});

test('trade: stranger account gets 404; deleted wallet gets 410', async () => {
  resetRpcPool();
  const { ctx } = makeCtx(zeroRpcFetch);
  const keyA = await mintAccount(ctx);
  const keyB = await mintAccount(ctx);
  const w = await makeWallet(ctx, keyA, { type: 'operational' });
  const stranger = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: keyB, body: { token_in: 'SOL', token_out: 'USDC', amount: '100' },
  });
  assert.equal(stranger.status, 404);
  const del = await call(ctx, 'DELETE', `wallets/${w.id}`, { bearer: keyA, body: { confirm: 'DELETE' } });
  assert.equal(del.status, 200);
  const gone = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: keyA, body: { token_in: 'SOL', token_out: 'USDC', amount: '100' },
  });
  assert.equal(gone.status, 410);
});

test('trade: rationed upstream answers the honest 503, never a fabricated quote', async () => {
  const { ctx } = makeCtx(tradeFetch('rationed'));
  const key = await mintAccount(ctx);
  const w = await makeWallet(ctx, key, { type: 'operational' });
  const res = await call(ctx, 'POST', `wallets/${w.id}/swap/quote`, {
    bearer: key, body: { token_in: 'SOL', token_out: 'USDC', amount: '100000000' },
  });
  assert.equal(res.status, 503, JSON.stringify(res.value));
  assert.match(String((res.value as Record<string, unknown>).error), /upstream unavailable/);
});

test('trade: pricing surface carries the trade block + chain table', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', 'pricing', {});
  assert.equal(res.status, 200);
  const v = res.value as any;
  assert.ok(Array.isArray(v.trade.chains));
  assert.equal(v.trade.chains.length, 9);
  assert.match(String(v.trade.platform_fee), /^0/);
});

/** Zero-balance JSON-RPC stub (production-wallets pass): every
 *  chain read answers empty, so funded-wallet protections see a
 *  VERIFIED zero. The funded and unverified paths are covered by
 *  production-wallets.test.ts with funded/throwing variants. */
function zeroRpcResult(method: string): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 0 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
    case 'getAccountInfo': return { context: { slot: 1 }, value: null };
    case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1 } };
    case 'eth_getBalance': return '0x0';
    case 'eth_gasPrice': return '0x3b9aca00';
    case 'eth_estimateGas': return '0x5208';
    case 'eth_getTransactionCount': return '0x0';
    case 'eth_call': return '0x' + '0'.repeat(64);
    default: return null;
  }
}
const zeroRpcFetch = (async (_input: unknown, init?: { body?: string }) => {
  const parsed = JSON.parse(init?.body ?? '{}') as { method?: string; id?: number } | Array<{ method: string; id: number }>;
  const answer = (r: { method?: string; id?: number }) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: zeroRpcResult(r.method ?? '') });
  const payload = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

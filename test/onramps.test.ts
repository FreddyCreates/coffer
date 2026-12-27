// On-ramps & deposit detection (production-wallets Phase 4):
// Solana Pay deposit links with recorded references, deposit
// detection that chains arrivals exactly once, the fiat door's
// honest 503, bridge-in pricing with the wallet as destination,
// and fund-convert riding the signed swap mode. Chain reads ride
// a stub that serves canned signature/transaction data.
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
import { buildSolanaNativeTransferTx } from '../src/crypto.js';

const OPERATOR = 'test-operator-token';
const USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SIG_SOL = 'solDep1111111111111111111111111111111111111111111111111111111111111111';
const SIG_TOK = 'tokDep2222222222222222222222222222222222222222222222222222222222222222';
const BLOCKHASH = '11111111111111111111111111111111';

const state = { watched: '', swapTx: '' };

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcFor(method: string, params: unknown[]): unknown {
  switch (method) {
    case 'getBalance': return { context: { slot: 1 }, value: 0 };
    case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
    case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
    case 'sendTransaction': return SIG_SOL;
    case 'getSignaturesForAddress': {
      if (String(params[0]) !== state.watched) return [];
      return [
        { signature: SIG_TOK, err: null, blockTime: 1_700_000_100 },
        { signature: SIG_SOL, err: null, blockTime: 1_700_000_050 },
      ];
    }
    case 'getTransaction': {
      const sig = String(params[0]);
      if (sig === SIG_SOL) {
        return {
          meta: {
            preBalances: [10_000_000_000, 0],
            postBalances: [9_995_000_000, 5_000_000],
            preTokenBalances: [], postTokenBalances: [],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: state.watched }] } },
        };
      }
      if (sig === SIG_TOK) {
        return {
          meta: {
            preBalances: [1_000_000, 0],
            postBalances: [1_000_000, 0],
            preTokenBalances: [],
            postTokenBalances: [{ accountIndex: 1, mint: USDC_SOL, owner: state.watched, uiTokenAmount: { amount: '25000000', decimals: 6 } }],
          },
          transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: 'TokenAcct111111111111111111111111111111111111' }] } },
        };
      }
      return null;
    }
    default: return null;
  }
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
    return jsonRes(200, {
      inputMint: 'So11111111111111111111111111111111111111112', inAmount: '5000000',
      outputMint: USDC_SOL, outAmount: '600000', otherAmountThreshold: '597000',
      swapMode: 'ExactIn', slippageBps: 50, platformFee: null, priceImpactPct: '0.001',
      routePlan: [{ swapInfo: { label: 'TestRoute' }, percent: 100 }],
    });
  }
  if (url.includes('lite-api.jup.ag/swap/v1/swap')) {
    return jsonRes(200, { swapTransaction: state.swapTx, lastValidBlockHeight: 123456 });
  }
  if (url.includes('/dln/order/quote')) {
    return jsonRes(200, {
      estimation: {
        srcChainTokenIn: { chainId: 1, address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6, amount: '100000000', approximateUsdValue: 100 },
        dstChainTokenOut: { chainId: 7565164, address: USDC_SOL, symbol: 'USDC', decimals: 6, amount: '99900000', approximateUsdValue: 99.9 },
        costsDetails: [],
      },
      order: { approximateFulfillmentDelay: 11 }, fixFee: '15000000',
    });
  }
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

function makeCtx(extra: Partial<HandlerContext> = {}): { ctx: HandlerContext; db: DatabaseSync } {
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
    sql, masterSecret: 'onramp-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
    ...extra,
  };
  return { ctx, db };
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string> } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.9', query: opts.query ?? {}, idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: 'Onramp Test' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

test('onramps: deposit link carries a recorded reference + QR; each link is fresh', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  const w = created.value as { id: string; address: string };
  const link = await call(ctx, 'GET', `wallets/${w.id}/deposit-link`, { bearer: key, query: { amount: '0.5', label: 'Top up' } });
  assert.equal(link.status, 200, JSON.stringify(link.value));
  const v = link.value as { solana_pay_url: string; qr_svg: string; reference: string; recipient: string };
  assert.equal(v.recipient, w.address);
  assert.ok(v.solana_pay_url.startsWith(`solana:${w.address}?`));
  assert.ok(v.solana_pay_url.includes(`reference=${v.reference}`));
  assert.ok(v.solana_pay_url.includes('amount=0.5'));
  assert.ok(v.qr_svg.includes('<svg'));
  const link2 = await call(ctx, 'GET', `wallets/${w.id}/deposit-link`, { bearer: key });
  assert.notEqual((link2.value as { reference: string }).reference, v.reference);
  const rows = db.prepare(`SELECT meta FROM wallets WHERE id = ?`).all(w.id) as unknown as { meta: string }[];
  const meta = JSON.parse(rows[0].meta) as { deposit_refs: { reference: string }[] };
  assert.equal(meta.deposit_refs.length, 2);
});

test('onramps: deposit detection chains SOL + token arrivals exactly once', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  const w = created.value as { id: string; address: string };
  state.watched = w.address;
  const sync1 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync1.status, 200, JSON.stringify(sync1.value));
  const r1 = sync1.value as { detected: number; deposits: { asset: string; amount: string }[] };
  assert.equal(r1.detected, 2, JSON.stringify(r1));
  const sol = r1.deposits.find((d) => d.asset === 'SOL');
  assert.equal(sol?.amount, '5000000');
  const tok = r1.deposits.find((d) => d.asset === USDC_SOL);
  assert.equal(tok?.amount, '25000000');
  // Second pass: the cursor + seen set make it a no-op.
  const sync2 = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal((sync2.value as { detected: number }).detected, 0);
  const list = await call(ctx, 'GET', `wallets/${w.id}/deposits`, { bearer: key });
  assert.equal((list.value as { total: number }).total, 2);
});

test('onramps: EVM wallets get the honest funding note; fiat door is a named 503 until staged', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm' } });
  const w = created.value as { id: string; address: string };
  const link = await call(ctx, 'GET', `wallets/${w.id}/deposit-link`, { bearer: key });
  assert.equal(link.status, 200, JSON.stringify(link.value));
  assert.equal((link.value as { deposit_link: unknown }).deposit_link, null);
  assert.match((link.value as { note: string }).note, /not built/);
  const sync = await call(ctx, 'POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.match((sync.value as { skipped: string }).skipped, /not built/);
  const fiat = await call(ctx, 'GET', `wallets/${w.id}/onramp-link`, { bearer: key });
  assert.equal(fiat.status, 503, JSON.stringify(fiat.value));
  assert.equal((fiat.value as { code: string }).code, 'ONRAMP_NOT_CONFIGURED');

  const { ctx: ctx2 } = makeCtx({ onrampUrlTemplate: 'https://fiat.example/buy?addr={address}&net={network}' });
  const key2 = await mintAccount(ctx2);
  const w2 = await call(ctx2, 'POST', 'wallets', { bearer: key2, body: { type: 'trading', network: 'devnet' } });
  const w2v = w2.value as { id: string; address: string };
  const fiat2 = await call(ctx2, 'GET', `wallets/${w2v.id}/onramp-link`, { bearer: key2 });
  assert.equal(fiat2.status, 200, JSON.stringify(fiat2.value));
  assert.ok((fiat2.value as { onramp_url: string }).onramp_url.includes(w2v.address));
});

test('onramps: bridge-in prices the inbound route with this wallet as destination', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', acknowledge_unprotected: true } });
  const w = created.value as { id: string; address: string };
  const res = await call(ctx, 'POST', `wallets/${w.id}/bridge-in`, { bearer: key, body: { from_chain: 'ethereum', from_token: 'USDC', amount: '100000000' } });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { destination: { address: string }; source: { external: boolean }; how: string };
  assert.equal(v.destination.address, w.address);
  assert.equal(v.source.external, true);
  assert.match(v.how, /signs it there/);
  const same = await call(ctx, 'POST', `wallets/${w.id}/bridge-in`, { bearer: key, body: { from_chain: 'solana', amount: '1000' } });
  assert.equal(same.status, 400);
  assert.equal((same.value as { code: string }).code, 'NOT_A_BRIDGE');
});

test('onramps: fund-convert swaps into the target asset, signed under policy', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'trading', acknowledge_unprotected: true, policy: { spend_cap_raw: '100000000' }, target_asset: 'USDC' } });
  const w = created.value as { id: string; address: string };
  state.swapTx = buildSolanaNativeTransferTx({ from: w.address, to: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin', lamports: 1000n, blockhash: BLOCKHASH });
  const res = await call(ctx, 'POST', `wallets/${w.id}/fund-convert`, { bearer: key, body: { amount: '5000000', from_token: 'SOL' } });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { signed_transaction?: string; fund_convert: { to_token: string } };
  assert.ok(v.signed_transaction, 'the convert is signed in Coffer');
  assert.equal(v.fund_convert.to_token, 'USDC');
});

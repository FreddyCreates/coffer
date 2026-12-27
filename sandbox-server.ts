// Coffer Wallet Sandbox harness — boots the REAL Coffer handler
// (src/handler.ts, the exact code the Worker ships) as a local HTTP
// server for the sandbox door (~/workspace/sandbox-service). State is
// an in-memory SQLite database; chain reads/builds run against
// RECORDED/SIMULATED chain state (the mock below) — no live chain is
// touched and no live funds move. That label matters most for the
// Robinhood Chain leg: the chain is mainnet-only, there is no testnet
// twin, and none is faked — the sandbox twin exercises Coffer's own
// logic against simulated chain answers, and says so.
//
//   PORT (env) — listen port (the door leases it)
//   COFFER_SANDBOX_MASTER / COFFER_SANDBOX_OPERATOR — harness-only
//   keys with sandbox defaults; the battery knows the operator value.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { handleApi, initSchema, mcpServerCard, type HandlerContext, type SqlExec, type ApiRequest } from './src/handler.js';
import { openApiDocument, searchDescriptor } from './src/openapi.js';
import { TOKEN_PROGRAM_ID } from './src/crypto.js';
// Static discovery documents, imported exactly the way src/index.ts
// imports them (its lines 29-30) and served at the same public paths
// index.ts serves them (its lines 242-248) — mirroring index.ts so
// the hire battery's discovery legs exercise the EXACT production
// documents in sandbox, not copies.
import AGENT_SERVICES from './src/agent-services.json';
import AGENT_CARD from './src/agent-card.json';

const MOCK_MINT = 'So11111111111111111111111111111111111111112';

// Recorded trade-provider answers (shaped from the providers' real
// responses, the same fixtures the trade battery pins): the harness's
// fetch answers EVERY upstream from recordings — chain RPC, Jupiter
// swap quotes/builds, and deBridge DLN bridge quotes/builds/status —
// so the bridge and payout (flow trade steps) legs are exercisable in
// sandbox. Nothing here reaches a live provider.
const REC_USDC_SOL = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const REC_USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const REC_USDC_ETH = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
const REC_ORDER_ID = '0xa0dc6e08abeebcf9686339b2593e512bc921a2b924f994048c78110904815c0e';
const REC_DLN_TX_HEX = '0x' + '80' + '01' + 'aa'.repeat(64) + '00'.repeat(32);

function recJson(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

function recDlnEstimation() {
  return {
    srcChainTokenIn: {
      chainId: 7565164, address: REC_USDC_SOL, symbol: 'USDC', decimals: 6,
      amount: '100674758', approximateOperatingExpense: '674758', approximateUsdValue: 100.674758,
    },
    dstChainTokenOut: {
      chainId: 8453, address: REC_USDC_BASE, symbol: 'USDC', decimals: 6,
      amount: '99920018', recommendedAmount: '99920018', approximateUsdValue: 99.920018,
    },
    costsDetails: [
      { chain: '7565164', tokenIn: REC_USDC_SOL, tokenOut: REC_USDC_SOL, type: 'DlnProtocolFee', payload: { feeAmount: '40269', feeBps: '4', feeApproximateUsdValue: '0.040269' } },
      { chain: '8453', tokenIn: REC_USDC_BASE, tokenOut: REC_USDC_BASE, type: 'TakerMargin', payload: { feeAmount: '40253', feeBps: '4' } },
      { chain: '8453', tokenIn: REC_USDC_BASE, tokenOut: REC_USDC_BASE, type: 'EstimatedOperatingExpenses', payload: { feeAmount: '674218' } },
    ],
  };
}

function recordedTradeFetch(url: string): Response | null {
  if (url.includes('lite-api.jup.ag/swap/v1/quote')) {
    return recJson(200, {
      inputMint: MOCK_MINT, inAmount: '100000000', outputMint: REC_USDC_SOL, outAmount: '7128318',
      otherAmountThreshold: '7092677', swapMode: 'ExactIn', slippageBps: 50, platformFee: null,
      priceImpactPct: '0.0000065', swapUsdValue: '71.2631',
      routePlan: [{ swapInfo: { label: 'ZeroFi' }, percent: 100 }],
    });
  }
  if (url.includes('lite-api.jup.ag/swap/v1/swap')) {
    return recJson(200, { swapTransaction: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQ', lastValidBlockHeight: 123456 });
  }
  if (url.includes('/dln/order/create-tx')) {
    if (url.includes('srcChainId=7565164')) {
      return recJson(200, { estimation: recDlnEstimation(), order: { approximateFulfillmentDelay: 11 }, orderId: REC_ORDER_ID, tx: { data: REC_DLN_TX_HEX }, fixFee: '15000000' });
    }
    return recJson(200, {
      estimation: {
        srcChainTokenIn: { chainId: 1, address: REC_USDC_ETH, symbol: 'USDC', decimals: 6, amount: '100000000', approximateUsdValue: 100 },
        dstChainTokenOut: { chainId: 8453, address: REC_USDC_BASE, symbol: 'USDC', decimals: 6, amount: '99900000', approximateUsdValue: 99.9 },
        costsDetails: [],
      },
      order: { approximateFulfillmentDelay: 11 }, orderId: REC_ORDER_ID,
      tx: { to: '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251', data: '0x1234abcd', value: '0' },
    });
  }
  if (url.includes('/dln/order/quote')) {
    return recJson(200, { estimation: recDlnEstimation(), order: { approximateFulfillmentDelay: 11 }, fixFee: '15000000' });
  }
  if (url.includes(`/dln/order/${REC_ORDER_ID}/status`)) {
    return recJson(200, { orderId: REC_ORDER_ID, status: 'Fulfilled' });
  }
  if (url.includes('/dln/order/') && url.includes('/status')) {
    return recJson(400, { errorCode: 15, errorId: 'UNKNOWN_ORDER', errorMessage: 'Order not found.' });
  }
  if (url.includes('/chain/estimation')) {
    return recJson(200, {
      estimation: {
        tokenIn: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6, amount: '100000000', approximateUsdValue: 99.97 },
        tokenOut: { address: REC_USDC_ETH, symbol: 'USDC', decimals: 6, amount: '99888074', minAmount: '99808100', approximateUsdValue: 99.89 },
        costsDetails: [],
      },
    });
  }
  if (url.includes('/chain/transaction')) {
    return recJson(200, {
      tokenIn: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6, amount: '100000000', approximateUsdValue: 99.97 },
      tokenOut: { address: REC_USDC_ETH, symbol: 'USDC', decimals: 6, amount: '99888074', minAmount: '99808100', approximateUsdValue: 99.89 },
      costsDetails: [],
      tx: { to: '0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251', data: '0x258c16ee', value: '0' },
    });
  }
  return null;
}

function mockFetch(): typeof fetch {
  return (async (_url: unknown, init: { body?: unknown } = {}) => {
    const recorded = recordedTradeFetch(String(_url));
    if (recorded) return recorded;
    let parsed: unknown = null;
    try { parsed = JSON.parse(String(init.body ?? '')); } catch { parsed = null; }
    const answer = (req: { method?: string; params?: unknown[]; id?: unknown }) => {
      const m = req.method ?? '';
      const p = (req.params ?? []) as unknown[];
      let result: unknown = null;
      switch (m) {
        case 'getLatestBlockhash':
          result = { value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 100 } };
          break;
        case 'getBalance':
          result = { context: { slot: 1 }, value: 1_000_000_000 };
          break;
        case 'getTokenAccountsByOwner':
          result = { context: { slot: 1 }, value: [] };
          break;
        case 'getAccountInfo':
          result = p[0] === MOCK_MINT
            ? { value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 9 } } } } }
            : { value: null };
          break;
        case 'eth_getBalance':
          result = '0xde0b6b3a7640000';
          break;
        case 'eth_gasPrice':
          result = '0x3b9aca00';
          break;
        case 'eth_estimateGas':
          result = '0x5208';
          break;
        case 'eth_getTransactionCount':
          result = '0x2a';
          break;
        case 'eth_call': {
          const data = (p[0] as { data?: string } | undefined)?.data ?? '';
          result = data.startsWith('0x313ce567') ? '0x' + '0'.repeat(63) + '6' : '0x' + '0'.repeat(64);
          break;
        }
        default:
          result = null;
      }
      return { jsonrpc: '2.0', id: req.id ?? 1, result };
    };
    const payload = Array.isArray(parsed) ? parsed.map(answer) : answer((parsed ?? {}) as { method?: string });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

const db = new DatabaseSync(':memory:');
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
  masterSecret: process.env.COFFER_SANDBOX_MASTER || 'sandbox-master-not-production',
  operatorKey: process.env.COFFER_SANDBOX_OPERATOR || 'sandbox-operator-not-production',
  agentKey: process.env.COFFER_SANDBOX_AGENT || 'sandbox-agent-not-production',
  fetchFn: mockFetch(),
  dekCache: new Map(),
  purseSecret: '',
  relayUrl: 'https://relay.sandbox',
};

const port = Number(process.env.PORT || 9610);
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'coffer-wallet-sandbox', chain_state: 'recorded/simulated — no live chain is touched, no live funds move' }));
      return;
    }
    // Public service-agent catalog + the Coffer service-agent card —
    // mirroring index.ts: the same static signed discovery documents
    // at the same paths, so hire discovery is exercisable in sandbox.
    if (url.pathname === '/.well-known/agent-services.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(AGENT_SERVICES));
      return;
    }
    if (url.pathname === '/.well-known/agent-card') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(AGENT_CARD));
      return;
    }
    // The generated API documents (Monday-demo pass, 2026-12-19),
    // mirroring index.ts: the MCP card from the tool table, the
    // OpenAPI document from the route table, the search
    // descriptor — so the discovery surface is exercisable whole
    // in sandbox, not just in production.
    if (url.pathname === '/.well-known/mcp.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(mcpServerCard()));
      return;
    }
    if (url.pathname === '/openapi.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(openApiDocument()));
      return;
    }
    if (url.pathname === '/.well-known/search') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(searchDescriptor()));
      return;
    }
    const segments = url.pathname.split('/').filter((s) => s !== '');
    if (segments[0] !== 'v1') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'the wallet sandbox harness serves /health, the /.well-known discovery documents, and /v1/* only' }));
      return;
    }
    let body: unknown = null;
    // DELETE carries a body too: confirm-gated deletes (vault/wallet)
    // read {"confirm":"DELETE"} from it — dropping it here made those
    // doors unexercisable in sandbox while the live Worker serves them.
    if (req.method !== 'GET') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const text = Buffer.concat(chunks).toString('utf8');
      if (text) { try { body = JSON.parse(text); } catch { body = null; } }
    }
    const query: Record<string, string> = {};
    for (const [k, v] of url.searchParams) query[k] = v;
    const auth = req.headers.authorization || '';
    const apiReq: ApiRequest = {
      method: req.method || 'GET',
      segments: segments.slice(1),
      body,
      bearer: auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : null,
      ip: '127.0.0.1',
      query,
      paymentHeader: typeof req.headers['x-payment'] === 'string' ? req.headers['x-payment'] : null,
    };
    const out = await handleApi(ctx, apiReq);
    // Raw doors (the rendered card PNGs) carry bytes + a content
    // type instead of a JSON value — serve them as the Worker does,
    // or the card legs of a battery can never be exercised here.
    if (out.rawBody) {
      res.writeHead(out.status, { 'content-type': out.contentType || 'application/octet-stream', ...(out.headers || {}) });
      res.end(Buffer.from(out.rawBody));
      return;
    }
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.value));
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `harness error: ${(e as Error).message}` }));
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`coffer wallet sandbox harness on 127.0.0.1:${port} (chain state: recorded/simulated)`);
});

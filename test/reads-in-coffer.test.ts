// READS-IN-COFFER battery (2026-12-08): chain reads live IN Coffer.
// The Worker's own Cloudflare-side endpoint rotation (publicnode /
// mainnet-beta / Ankr / dRPC) is the primary AND sufficient read
// path for balances and deposit sync. The house chain-relay — which
// runs through the sandbox host — is out of the rotation: an
// optional last-resort extra consulted ONLY after the rotation is
// fully exhausted, one bounded attempt, failure-isolated. These
// tests pin that shape:
//   1. rotation healthy → relay never consulted, SPL included;
//   2. a HANGING relay cannot stall or fail a read (never reached);
//   3. rotation exhausted → the relay still rescues the read, and
//      only after the rotation was tried;
//   4. relay failure after exhaustion changes nothing — the read
//      surfaces the same honest 'rpc unavailable', never a zero;
//   5. deposit sync rides the same layer: a dead relay does not
//      blind detection.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  fetchBalances,
  resetRpcPool,
  resetRpcStats,
  clearBalanceCache,
  RELAY_ATTEMPT_TIMEOUT_MS,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';
import { TOKEN_PROGRAM_ID } from '../src/crypto.js';

const OPERATOR = 'reads-test-operator';
const RELAY = 'https://relay.invalid/secret-token/mainnet';
const RELAY_DEVNET = 'https://relay.invalid/secret-token/devnet';
const ADDR = 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PUBLIC_HOSTS = new Set([
  'solana-rpc.publicnode.com', 'api.mainnet-beta.solana.com', 'rpc.ankr.com', 'solana.drpc.org',
  'api.devnet.solana.com', 'solana-devnet-rpc.publicnode.com',
]);

type HostBehavior = 'answer' | 'refuse' | 'throw' | 'hang';
const behavior = { public: 'answer' as HostBehavior, relay: 'answer' as HostBehavior };
const calls: Array<{ host: string; methods: string[] }> = [];

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function rpcResult(method: string, params: unknown[], watched: string): unknown {
  switch (method) {
    case 'getBalance':
      return { value: 5_000_000, context: { slot: 1 } };
    case 'getTokenAccountsByOwner': {
      const programId = (params[1] as { programId?: string })?.programId;
      if (programId !== TOKEN_PROGRAM_ID) return { value: [], context: { slot: 1 } };
      return {
        value: [{
          pubkey: 'Ata1111111111111111111111111111111111111111',
          account: { data: { parsed: { info: { mint: USDC, tokenAmount: { amount: '1000000', decimals: 6, uiAmount: 1 } } } } },
        }],
        context: { slot: 1 },
      };
    }
    case 'getMultipleAccounts':
      return { value: [], context: { slot: 1 } };
    case 'getSignaturesForAddress':
      return String(params[0]) === watched
        ? [{ signature: 'tokDep2222222222222222222222222222222222222222222222222222222222222222', err: null, blockTime: 1_700_000_100 }]
        : [];
    case 'getTransaction':
      return {
        meta: {
          preBalances: [1_000_000, 0], postBalances: [1_000_000, 0],
          preTokenBalances: [],
          postTokenBalances: [{ accountIndex: 1, mint: USDC, owner: watched, uiTokenAmount: { amount: '1000000', decimals: 6 } }],
        },
        transaction: { message: { accountKeys: [{ pubkey: 'SenderAddr1111111111111111111111111111111111' }, { pubkey: 'TokenAcct111111111111111111111111111111111111' }] } },
      };
    default:
      return null;
  }
}

let watchedAddr = ADDR;
const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  const host = new URL(url).hostname;
  const isRelay = host === 'relay.invalid';
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: { method?: string; params?: unknown[]; id?: unknown } | Array<{ method: string; params?: unknown[]; id?: unknown }> | null = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  const methods = Array.isArray(parsed) ? parsed.map((r) => String(r.method)) : [String(parsed?.method ?? '')];
  calls.push({ host, methods });
  const mode = isRelay ? behavior.relay : behavior.public;
  if (mode === 'throw') throw new Error('connection refused');
  if (mode === 'hang') return new Promise<Response>(() => { /* never answers */ });
  if (mode === 'refuse') return jsonRes(403, { error: 'forbidden' });
  if (Array.isArray(parsed)) {
    return jsonRes(200, parsed.map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: rpcResult(r.method, r.params ?? [], watchedAddr) })));
  }
  if (parsed && typeof parsed === 'object') {
    return jsonRes(200, { jsonrpc: '2.0', id: parsed.id ?? 1, result: rpcResult(String(parsed.method ?? ''), parsed.params ?? [], watchedAddr) });
  }
  return jsonRes(200, {});
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  resetRpcStats();
  clearBalanceCache();
  calls.length = 0;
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
    sql, masterSecret: 'reads-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
    rpcMainnetUrl: RELAY, rpcDevnetUrl: RELAY_DEVNET,
  };
  return { ctx, db };
}

function relayCalls(): number {
  return calls.filter((c) => c.host === 'relay.invalid').length;
}

test('reads-in-coffer: the last-resort cap is 5s, not the rotation\u2019s 20s', () => {
  assert.equal(RELAY_ATTEMPT_TIMEOUT_MS, 5_000);
});

test('reads-in-coffer: rotation healthy — balances (SOL + SPL) answer and the relay is never consulted', async () => {
  behavior.public = 'answer'; behavior.relay = 'answer';
  const { ctx } = makeCtx();
  const bal = await fetchBalances(ctx, ADDR);
  assert.equal(bal.lamports, 5_000_000);
  assert.equal(bal.coverage.mode, 'full-scan');
  const usdc = bal.tokens.find((t) => t.mint === USDC);
  assert.ok(usdc, 'the USDC token balance rides the read');
  assert.equal(usdc?.amount, '1000000');
  assert.equal(relayCalls(), 0, 'a read the rotation answers never touches the relay');
  assert.ok(calls.length > 0 && PUBLIC_HOSTS.has(calls[0].host), 'the read went to Coffer\u2019s own rotation first');
});

test('reads-in-coffer: a hanging relay cannot stall or fail a read', async () => {
  behavior.public = 'answer'; behavior.relay = 'hang';
  const { ctx } = makeCtx();
  const stalled = new Promise<never>((_res, rej) => setTimeout(() => rej(new Error('read stalled — the relay was consulted')), 15_000));
  const bal = await Promise.race([fetchBalances(ctx, ADDR), stalled]);
  assert.equal(bal.lamports, 5_000_000);
  assert.equal(relayCalls(), 0, 'the hanging relay was never even attempted');
});

test('reads-in-coffer: rotation exhausted — the relay rescues the read, and only after the rotation was tried', async () => {
  behavior.public = 'refuse'; behavior.relay = 'answer';
  const { ctx } = makeCtx();
  const bal = await fetchBalances(ctx, ADDR);
  assert.equal(bal.lamports, 5_000_000);
  const usdc = bal.tokens.find((t) => t.mint === USDC);
  assert.equal(usdc?.amount, '1000000', 'SPL balances ride the relay rescue too');
  assert.equal(relayCalls(), 1, 'exactly one last-resort attempt');
  const firstRelay = calls.findIndex((c) => c.host === 'relay.invalid');
  assert.ok(firstRelay > 0, 'public endpoints were tried before the relay');
  assert.ok(calls.slice(0, firstRelay).every((c) => PUBLIC_HOSTS.has(c.host)), 'every earlier call was Coffer\u2019s own rotation');
});

test('reads-in-coffer: relay failure after exhaustion changes nothing — honest rpc unavailable, never a fabricated zero', async () => {
  behavior.public = 'refuse'; behavior.relay = 'throw';
  const { ctx } = makeCtx();
  await assert.rejects(fetchBalances(ctx, ADDR, 'mainnet-beta', 4_000), /rpc unavailable/);
  assert.ok(relayCalls() >= 1, 'the last resort was attempted after exhaustion');
});

test('reads-in-coffer: deposit sync rides the same layer — a dead relay does not blind detection', async () => {
  behavior.public = 'answer'; behavior.relay = 'throw';
  const { ctx, db } = makeCtx();
  const call = async (method: string, path: string, opts: { body?: unknown; bearer?: string | null } = {}) => {
    const req: ApiRequest = {
      method, segments: path.split('/').filter(Boolean),
      body: opts.body ?? null,
      bearer: opts.bearer ?? OPERATOR,
      ip: '203.0.113.10', query: {}, idempotencyKey: null,
    };
    return handleApi(ctx, req);
  };
  const acct = await call('POST', 'keys', { body: { account: 'Reads Test' } });
  assert.equal(acct.status, 201, JSON.stringify(acct.value));
  const key = (acct.value as { api_key: string }).api_key;
  const created = await call('POST', 'wallets', { bearer: key, body: { type: 'trading', network: 'devnet' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const w = created.value as { id: string; address: string };
  watchedAddr = w.address;
  const sync = await call('POST', `wallets/${w.id}/deposits/sync`, { bearer: key, body: {} });
  assert.equal(sync.status, 200, JSON.stringify(sync.value));
  assert.equal((sync.value as { detected: number }).detected, 1, 'the USDC deposit is detected through Coffer\u2019s own rotation');
  const rows = db.prepare(`SELECT detail FROM audit WHERE event = 'deposit.detected'`).all() as unknown as Array<{ detail: string }>;
  assert.equal(rows.length, 1);
  assert.equal((JSON.parse(rows[0].detail) as { amount?: string }).amount, '1000000');
  assert.equal(relayCalls(), 0, 'sync never consulted the dead relay');
});

// Robinhood Chain battery (2026-11-27): the EVM network dimension —
// robinhood-chain (chainId 4663) as a first-class network for the
// evm and watch types, per-network balance routing, ERC-20 reads for
// caller-named contracts, and the plain-words trade refusal. Runs
// against the exact handler the Worker ships, on real node:sqlite
// storage, with the chain RPC stubbed at the fetch seam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

// The architect's Phantom EVM address — public, and the wallet this
// lane registers as a watch wallet in production.
const HOUSE_EVM = '0xc53d5f05fb38c39ab87b6e5b4cab3694c7b1606c';
const TOKEN = '0x1111111111111111111111111111111111111111';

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
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: fetchFn ?? (fetch as typeof fetch),
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    },
    db,
  };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const [pathPart, queryPart] = path.split('?');
  const segments = pathPart.split('/').filter((s) => s !== '');
  const query: Record<string, string> = {};
  if (queryPart) for (const [k, v] of new URLSearchParams(queryPart)) query[k] = v;
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.2.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Robinhood'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

function word(n: bigint): string {
  return n.toString(16).padStart(64, '0');
}
function abiString(s: string): string {
  const bytes = new TextEncoder().encode(s);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return '0x' + word(32n) + word(BigInt(bytes.length)) + hex.padEnd(64, '0');
}

/** A Robinhood RPC stub: answers only on the chain's official host,
 *  native balance 0.0000773 ETH (the house address's real figure at
 *  audit time), and one ERC-20 with 1.5 units at 6 decimals. */
function robinhoodStub(seen: string[]) {
  return (async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    seen.push(url);
    assert.ok(url.startsWith('https://rpc.mainnet.chain.robinhood.com'), `read left the robinhood RPC: ${url}`);
    const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; params?: unknown[] };
    if (body.method === 'eth_getBalance') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x4645445f9ae0' }), { status: 200 });
    }
    if (body.method === 'eth_call') {
      const data = String((body.params?.[0] as { data: string }).data);
      if (data.startsWith('0x70a08231')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + word(1_500_000n) }), { status: 200 });
      if (data.startsWith('0x313ce567')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + word(6n) }), { status: 200 });
      if (data.startsWith('0x95d89b41')) return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: abiString('TEST') }), { status: 200 });
    }
    throw new Error(`unexpected RPC method ${body.method}`);
  }) as unknown as typeof fetch;
}

test('robinhood: evm create on robinhood-chain carries network + chain_id', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm', network: 'robinhood-chain', label: 'rh ops' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { chain: string; network: string; chain_id?: number; holds_secret: boolean; address: string };
  assert.equal(v.chain, 'ethereum');
  assert.equal(v.network, 'robinhood-chain');
  assert.equal(v.chain_id, 4663);
  assert.equal(v.holds_secret, true);
  assert.match(v.address, /^0x[0-9a-fA-F]{40}$/);
  // Export names the wallet's own network.
  const exp = await call(ctx, 'POST', `wallets/${(res.value as { id: string }).id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value));
  assert.equal((exp.value as { network: string; chain_id?: number }).network, 'robinhood-chain');
  assert.equal((exp.value as { chain_id?: number }).chain_id, 4663);
});

test('robinhood: watch registers an EVM address with no secret anywhere', async () => {
  const { ctx, db } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', network: 'robinhood-chain', address: HOUSE_EVM, label: 'phantom rh' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as { chain: string; network: string; chain_id?: number; holds_secret: boolean; watch_only?: boolean };
  assert.equal(v.chain, 'ethereum');
  assert.equal(v.network, 'robinhood-chain');
  assert.equal(v.chain_id, 4663);
  assert.equal(v.holds_secret, false);
  assert.equal(v.watch_only, true);
  const rows = db.prepare(`SELECT secretPacket FROM wallets`).all() as { secretPacket: string }[];
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].secretPacket, 'watch wallet stored secret material');
});

test('robinhood: wrong-family networks are guided 400s, mismatched addresses plain 400s', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const evmBad = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm', network: 'devnet' } });
  assert.equal(evmBad.status, 400);
  assert.equal((evmBad.value as { code?: string }).code, 'UNKNOWN_NETWORK');
  const solBad = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', network: 'robinhood-chain' } });
  assert.equal(solBad.status, 400);
  assert.equal((solBad.value as { code?: string }).code, 'UNKNOWN_NETWORK');
  const watchSolAddr = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', network: 'robinhood-chain', address: 'GmSzsrJTCLtXBNMCPYUmv8EMtPzgXCyeNtmecPNy8A1s' } });
  assert.equal(watchSolAddr.status, 400);
  const watchEvmAddrNoNet = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', address: HOUSE_EVM } });
  assert.equal(watchEvmAddrNoNet.status, 400);
});

test('robinhood: balance read routes to the robinhood RPC and parses wei exactly', async () => {
  const seen: string[] = [];
  const { ctx } = makeCtx(robinhoodStub(seen));
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', network: 'robinhood-chain', address: HOUSE_EVM } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as { wei: string; eth: number; network: string; chain_id?: number; tokens: unknown[]; note: string };
  assert.equal(v.wei, '77263313804000');
  assert.equal(v.eth, 0.000077263313804);
  assert.equal(v.network, 'robinhood-chain');
  assert.equal(v.chain_id, 4663);
  assert.deepEqual(v.tokens, []);
  assert.match(v.note, /Robinhood Chain \(chain 4663\)/);
  assert.ok(seen.length >= 1);
});

test('robinhood: ERC-20 reads answer for caller-named contracts only', async () => {
  const seen: string[] = [];
  const { ctx } = makeCtx(robinhoodStub(seen));
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', network: 'robinhood-chain', address: HOUSE_EVM } });
  const { id } = res.value as { id: string };
  const bal = await call(ctx, 'GET', `wallets/${id}/balance?tokens=${TOKEN}`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const v = bal.value as { tokens: { contract: string; symbol: string; decimals: number; balance: string; balance_formatted: string }[]; coverage: { mode: string } };
  assert.equal(v.coverage.mode, 'native+erc20');
  assert.equal(v.tokens.length, 1);
  assert.equal(v.tokens[0].contract, TOKEN);
  assert.equal(v.tokens[0].symbol, 'TEST');
  assert.equal(v.tokens[0].decimals, 6);
  assert.equal(v.tokens[0].balance, '1500000');
  assert.equal(v.tokens[0].balance_formatted, '1.5');
  const bad = await call(ctx, 'GET', `wallets/${id}/balance?tokens=notanaddress`, { bearer: key });
  assert.equal(bad.status, 400);
});

test('robinhood: list filter + services summary carry the network', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'watch', network: 'robinhood-chain', address: HOUSE_EVM, service: 'senda' } });
  await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm' } });
  const filtered = await call(ctx, 'GET', 'wallets?network=robinhood-chain', { bearer: key });
  assert.equal((filtered.value as { total: number }).total, 1);
  const services = await call(ctx, 'GET', 'services', { bearer: key });
  const senda = (services.value as { services: { service: string; by_network: Record<string, number> }[] }).services.find((s) => s.service === 'senda');
  assert.equal(senda?.by_network['robinhood-chain'], 1);
});

test('robinhood: trade on a robinhood wallet is refused in plain words', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'evm', network: 'robinhood-chain' } });
  const { id } = res.value as { id: string };
  const quote = await call(ctx, 'POST', `wallets/${id}/swap/quote`, { bearer: key, body: { token_in: 'ETH', token_out: 'USDC', amount: '1000' } });
  assert.equal(quote.status, 409, JSON.stringify(quote.value));
  assert.match(JSON.stringify(quote.value), /not available on robinhood-chain/);
});

test('robinhood: discovery serves the network beside the Solana networks', async () => {
  const { ctx } = makeCtx();
  const pricing = await call(ctx, 'GET', 'pricing', {});
  const nets = (pricing.value as { networks_catalog: { name: string; chain_id?: number }[] }).networks_catalog;
  const rh = nets.find((n) => n.name === 'robinhood-chain');
  assert.ok(rh, 'pricing networks_catalog missing robinhood-chain');
  assert.equal(rh?.chain_id, 4663);
  const well = await call(ctx, 'GET', '.well-known/coffer.json', {});
  const nets2 = (well.value as { networks_catalog: { name: string }[] }).networks_catalog;
  assert.ok(nets2.some((n) => n.name === 'robinhood-chain'), 'coffer.json networks_catalog missing robinhood-chain');
});

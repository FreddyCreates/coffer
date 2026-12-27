// Wallet expansion battery (2026-11-27): the transfer spend door
// (Solana native + SPL, EVM native + ERC-20 incl. Robinhood Chain)
// and wallet type #9 — the nested ("Russian doll") wallet: linkage
// rules, policy judging, balance rollup, derived audit history.
// Runs the EXACT handler the Worker ships against node:sqlite with
// a mock chain RPC (recorded/simulated chain state — the Robinhood
// leg is labeled simulated here exactly as its sandbox twin is:
// the chain is mainnet-only and no test mode is faked).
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
import {
  generateSolanaKeypair,
  generateEvmKeypair,
  TOKEN_PROGRAM_ID,
} from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';
const MINT = generateSolanaKeypair().address;

function mockFetch(): typeof fetch {
  return (async (_url: unknown, init: { body?: unknown } = {}) => {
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
          result = p[0] === MINT
            ? { value: { owner: TOKEN_PROGRAM_ID, data: { parsed: { info: { decimals: 6 } } } } }
            : { value: null };
          break;
        case 'eth_getBalance':
          result = '0xde0b6b3a7640000'; // 1 ETH
          break;
        case 'eth_gasPrice':
          result = '0x3b9aca00'; // 1 gwei
          break;
        case 'eth_estimateGas':
          result = '0x5208'; // 21000
          break;
        case 'eth_getTransactionCount':
          result = '0x2a';
          break;
        case 'eth_call': {
          const data = (p[0] as { data?: string } | undefined)?.data ?? '';
          result = data.startsWith('0x313ce567')
            ? '0x' + '0'.repeat(63) + '6' // decimals() = 6
            : '0x' + '0'.repeat(64);
          break;
        }
        default:
          result = null;
      }
      return { jsonrpc: '2.0', id: req.id ?? 1, result };
    };
    const payload = Array.isArray(parsed) ? parsed.map(answer) : answer((parsed ?? {}) as { method?: string });
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn: mockFetch(),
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

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'Expansion' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>) {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string; type: string };
}

test('nested wallet: create shape, policy validation, export refusal', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const n = await createWallet(ctx, key, { type: 'nested', label: 'Doll', policy: { allowed_types: ['operational', 'evm'], spend_cap_raw: '5000', max_depth: 3 } });
  assert.ok(n.address.startsWith('nested:'));
  const view = n as unknown as Record<string, unknown>;
  assert.equal(view.chain, 'multi');
  assert.equal(view.network, 'multi');
  assert.equal(view.holds_secret, false);
  const bad1 = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'nested', policy: { allowed_types: ['nope'] } } });
  assert.equal(bad1.status, 400);
  assert.equal((bad1.value as { code?: string }).code, 'BAD_POLICY');
  const bad2 = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'nested', policy: { spend_cap_raw: '1.5' } } });
  assert.equal(bad2.status, 400);
  const exp = await call(ctx, 'POST', `wallets/${n.id}/export`, { bearer: key, body: { confirm: 'EXPORT' } });
  assert.equal(exp.status, 400);
  assert.equal((exp.value as { code?: string }).code, 'EXPORT_NOT_APPLICABLE');
});

test('nested wallet: linkage rules — single parent, no cycles, depth cap, allowed_types', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'nested', label: 'P' });
  const other = await createWallet(ctx, key, { type: 'nested', label: 'Other' });
  const sol = await createWallet(ctx, key, { type: 'operational', label: 'SOL' });
  const link = await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: sol.id } });
  assert.equal(link.status, 201, JSON.stringify(link.value));
  // single-parent rule
  const again = await call(ctx, 'POST', `wallets/${other.id}/children`, { bearer: key, body: { wallet_id: sol.id } });
  assert.equal(again.status, 409);
  assert.equal((again.value as { code?: string }).code, 'ALREADY_NESTED');
  // cycle: parent cannot go inside its own descendant chain
  const mid = await createWallet(ctx, key, { type: 'nested', label: 'Mid' });
  assert.equal((await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: mid.id } })).status, 201);
  const cyc = await call(ctx, 'POST', `wallets/${mid.id}/children`, { bearer: key, body: { wallet_id: parent.id } });
  assert.equal(cyc.status, 400);
  // unlink frees the child for a new doll
  const un = await call(ctx, 'DELETE', `wallets/${parent.id}/children/${sol.id}`, { bearer: key });
  assert.equal(un.status, 200);
  assert.equal((await call(ctx, 'POST', `wallets/${other.id}/children`, { bearer: key, body: { wallet_id: sol.id } })).status, 201);
  // allowed_types gate at link time
  const strict = await createWallet(ctx, key, { type: 'nested', label: 'Strict', policy: { allowed_types: ['operational'] } });
  const evm = await createWallet(ctx, key, { type: 'evm', network: 'robinhood-chain' });
  const gated = await call(ctx, 'POST', `wallets/${strict.id}/children`, { bearer: key, body: { wallet_id: evm.id } });
  assert.equal(gated.status, 403);
  assert.equal((gated.value as { code?: string }).code, 'NESTED_POLICY_TYPE');
  // depth cap: chain of nested wallets, 5 edges ok, 6th refused
  const chain: string[] = [];
  for (let i = 0; i < 7; i++) chain.push((await createWallet(ctx, key, { type: 'nested', label: `D${i}` })).id);
  for (let i = 0; i < 5; i++) {
    const r = await call(ctx, 'POST', `wallets/${chain[i]}/children`, { bearer: key, body: { wallet_id: chain[i + 1] } });
    assert.equal(r.status, 201, `link ${i}: ${JSON.stringify(r.value)}`);
  }
  const tooDeep = await call(ctx, 'POST', `wallets/${chain[5]}/children`, { bearer: key, body: { wallet_id: chain[6] } });
  assert.equal(tooDeep.status, 400);
});

test('nested wallet: balance rollup across chains + derived audit history', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'nested', label: 'Rollup' });
  const sol = await createWallet(ctx, key, { type: 'operational' });
  const evm = await createWallet(ctx, key, { type: 'evm', network: 'robinhood-chain' });
  await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: sol.id } });
  await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: evm.id } });
  const bal = await call(ctx, 'GET', `wallets/${parent.id}/balance`, { bearer: key });
  assert.equal(bal.status, 200, JSON.stringify(bal.value));
  const rollup = (bal.value as { rollup: { solana: { lamports: number }[]; evm: { network: string; wei: string }[] } }).rollup;
  assert.equal(rollup.solana.length, 1);
  assert.equal(rollup.solana[0].lamports, 1_000_000_000);
  assert.equal(rollup.evm.length, 1);
  assert.equal(rollup.evm[0].network, 'robinhood-chain');
  assert.equal(rollup.evm[0].wei, '1000000000000000000');
  // a child build lands in the parent's derived history, labeled
  const dest = generateSolanaKeypair().address;
  const build = await call(ctx, 'POST', `wallets/${sol.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '1000' } });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const audit = await call(ctx, 'GET', `wallets/${parent.id}/audit`, { bearer: key });
  const trail = (audit.value as { trail: { wallet_id: string; event: string }[] }).trail;
  assert.ok(trail.some((e) => e.event === 'wallet.transfer_built' && e.wallet_id === sol.id));
  assert.ok(trail.some((e) => e.event === 'wallet.nested_linked' && e.wallet_id === parent.id));
});

test('nested policy: spend cap judges descendant transfer builds', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'nested', label: 'Capped', policy: { spend_cap_raw: '1000' } });
  const sol = await createWallet(ctx, key, { type: 'operational' });
  await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: sol.id } });
  const dest = generateSolanaKeypair().address;
  const over = await call(ctx, 'POST', `wallets/${sol.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '2000' } });
  assert.equal(over.status, 403);
  assert.equal((over.value as { code?: string }).code, 'NESTED_POLICY_CAP');
  const under = await call(ctx, 'POST', `wallets/${sol.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '500' } });
  assert.equal(under.status, 200, JSON.stringify(under.value));
  assert.deepEqual((under.value as { nested_policies_judged?: string[] }).nested_policies_judged, [parent.id]);
  // the refusal is audit-chained on the parent
  const audit = await call(ctx, 'GET', `wallets/${parent.id}/audit`, { bearer: key });
  const trail = (audit.value as { trail: { event: string }[] }).trail;
  assert.ok(trail.some((e) => e.event === 'wallet.nested_policy_refused'));
});

test('transfer: Solana native quote + build shape', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const sol = await createWallet(ctx, key, { type: 'operational' });
  const dest = generateSolanaKeypair().address;
  const quote = await call(ctx, 'POST', `wallets/${sol.id}/transfer/quote`, { bearer: key, body: { to: dest, amount: '12345' } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  assert.equal((quote.value as { fee: { lamports: number } }).fee.lamports, 5000);
  const build = await call(ctx, 'POST', `wallets/${sol.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '12345' } });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const tx = (build.value as { unsigned_transaction: string }).unsigned_transaction;
  const raw = Buffer.from(tx, 'base64');
  assert.equal(raw[0], 1); // one signature slot
  assert.ok(raw.subarray(1, 65).every((b) => b === 0)); // unsigned
  // lamports 12345 as u64le appears in the instruction data
  const needle = Buffer.from([2, 0, 0, 0, 0x39, 0x30, 0, 0, 0, 0, 0, 0]);
  assert.ok(raw.includes(needle));
});

test('transfer: SPL build creates the destination ATA when missing', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const sol = await createWallet(ctx, key, { type: 'token' });
  const dest = generateSolanaKeypair().address;
  const quote = await call(ctx, 'POST', `wallets/${sol.id}/transfer/quote`, { bearer: key, body: { to: dest, amount: '7000000', token: MINT } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  assert.equal((quote.value as { dest_ata_exists: boolean }).dest_ata_exists, false);
  assert.equal((quote.value as { fee: { lamports: number } }).fee.lamports, 5000 + 754475);
  const build = await call(ctx, 'POST', `wallets/${sol.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '7000000', token: MINT } });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const raw = Buffer.from((build.value as { unsigned_transaction: string }).unsigned_transaction, 'base64');
  assert.equal(raw[0], 1);
  assert.ok(raw.includes(Buffer.from([12, 0xc0, 0xcf, 0x6a, 0, 0, 0, 0, 0, 6]))); // transferChecked disc + amount 7000000 u64le + decimals
});

test('transfer: EVM on Robinhood Chain — quote + build against the chain RPC (simulated transport)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const evm = await createWallet(ctx, key, { type: 'evm', network: 'robinhood-chain' });
  const dest = generateEvmKeypair().address;
  const quote = await call(ctx, 'POST', `wallets/${evm.id}/transfer/quote`, { bearer: key, body: { to: dest, amount: '1000' } });
  assert.equal(quote.status, 200, JSON.stringify(quote.value));
  assert.equal((quote.value as { chain_id: number }).chain_id, 4663);
  assert.equal((quote.value as { fee: { wei: string } }).fee.wei, (21000n * 1_000_000_000n).toString());
  const build = await call(ctx, 'POST', `wallets/${evm.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '1000' } });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const tx = (build.value as { unsigned_transaction: { chainId: string; nonce: string; gas: string; value: string; to: string } }).unsigned_transaction;
  assert.equal(tx.chainId, '0x1237'); // 4663
  assert.equal(tx.nonce, '0x2a');
  assert.equal(tx.gas, '0x5208');
  assert.equal(tx.value, '0x3e8'); // 1000 wei
  assert.equal(tx.to.toLowerCase(), dest.toLowerCase());
});

test('transfer: ERC-20 build encodes transfer() calldata to the contract', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const evm = await createWallet(ctx, key, { type: 'evm', network: 'robinhood-chain' });
  const dest = generateEvmKeypair().address;
  const contract = generateEvmKeypair().address;
  const build = await call(ctx, 'POST', `wallets/${evm.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '2500000', token: contract } });
  assert.equal(build.status, 200, JSON.stringify(build.value));
  const tx = (build.value as { unsigned_transaction: { to: string; value: string; data: string } }).unsigned_transaction;
  assert.equal(tx.to.toLowerCase(), contract.toLowerCase());
  assert.equal(tx.value, '0x0');
  assert.ok(tx.data.startsWith('0xa9059cbb'));
  assert.ok(tx.data.includes(dest.slice(2).toLowerCase()));
});

test('transfer: nested + multisig refusals are plain and named', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'nested', label: 'NoFunds' });
  const dest = generateSolanaKeypair().address;
  const r = await call(ctx, 'POST', `wallets/${parent.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '1' } });
  assert.equal(r.status, 400);
  assert.equal((r.value as { code?: string }).code, 'NOT_APPLICABLE');
  const owners = [generateSolanaKeypair().address, generateSolanaKeypair().address];
  const ms = await createWallet(ctx, key, { type: 'multisig', owners, threshold: 2 });
  const r2 = await call(ctx, 'POST', `wallets/${ms.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '1' } });
  assert.equal(r2.status, 400);
  assert.equal((r2.value as { code?: string }).code, 'BUILD_NOT_APPLICABLE');
});

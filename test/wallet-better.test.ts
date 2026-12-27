// Wallet improvement pass battery (2026-11-27): the guided-error
// review of the new doors (transfer + nested containment), the
// children-tree shape contract the console consumes, and the
// sandbox catalog label the dashboard renders. Runs the EXACT
// handler the Worker ships against node:sqlite with the same mock
// chain RPC pattern as the wallet-expansion battery (recorded /
// simulated chain state; the Robinhood leg is simulated because the
// chain is mainnet-only and no test mode is faked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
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
    ip: `10.3.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'Better' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function createWallet(ctx: HandlerContext, key: string, body: Record<string, unknown>) {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { id: string; address: string; type: string };
}

type ErrBody = { error?: string; code?: string; hint?: string };

test('transfer door: malformed bodies are guided — code + hint, never a bare refusal', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const sol = await createWallet(ctx, key, { type: 'operational', label: 'SOL' });
  const dest = generateSolanaKeypair().address;

  // amount as a decimal string — the classic agent mistake
  const badAmt = await call(ctx, 'POST', `wallets/${sol.id}/transfer/quote`, { bearer: key, body: { to: dest, amount: '1.5' } });
  assert.equal(badAmt.status, 400);
  assert.equal((badAmt.value as ErrBody).code, 'BAD_AMOUNT');
  assert.ok((badAmt.value as ErrBody).hint?.includes('raw base units'), 'amount hint names the unit system');

  // an EVM address offered to a Solana wallet
  const badTo = await call(ctx, 'POST', `wallets/${sol.id}/transfer/quote`, { bearer: key, body: { to: '0x0000000000000000000000000000000000000001', amount: '1000' } });
  assert.equal(badTo.status, 400);
  assert.equal((badTo.value as ErrBody).code, 'BAD_ADDRESS');
  assert.ok((badTo.value as ErrBody).hint?.includes('base58'), 'Solana address hint names base58');

  // a non-address offered as the SPL mint
  const badMint = await call(ctx, 'POST', `wallets/${sol.id}/transfer/quote`, { bearer: key, body: { to: dest, amount: '1000', token: '0xZZZ' } });
  assert.equal(badMint.status, 400);
  assert.equal((badMint.value as ErrBody).code, 'BAD_TOKEN');
  assert.ok((badMint.value as ErrBody).hint, 'token hint present');

  // Robinhood Chain wallet: a base58 destination is guided, naming the network
  const rh = await createWallet(ctx, key, { type: 'evm', network: 'robinhood-chain', label: 'RH' });
  const badRh = await call(ctx, 'POST', `wallets/${rh.id}/transfer/quote`, { bearer: key, body: { to: dest, amount: '1000' } });
  assert.equal(badRh.status, 400);
  assert.equal((badRh.value as ErrBody).code, 'BAD_ADDRESS');
  assert.ok((badRh.value as ErrBody).hint?.includes('robinhood-chain'), 'EVM address hint names the wallet\u2019s network');

  // Robinhood wallet: a non-address offered as the ERC-20 contract
  const badContract = await call(ctx, 'POST', `wallets/${rh.id}/transfer/quote`, { bearer: key, body: { to: '0x0000000000000000000000000000000000000001', amount: '1000', token: 'USDC' } });
  assert.equal(badContract.status, 400);
  assert.equal((badContract.value as ErrBody).code, 'BAD_TOKEN');
  assert.ok((badContract.value as ErrBody).hint?.includes('ERC-20'), 'EVM token hint names ERC-20');

  // multisig record: the plain refusal now carries its next action too
  const owner = generateSolanaKeypair().address;
  const ms = await createWallet(ctx, key, { type: 'multisig', owners: [owner], threshold: 1 });
  const msT = await call(ctx, 'POST', `wallets/${ms.id}/transfer/build`, { bearer: key, body: { to: dest, amount: '1000' } });
  assert.equal(msT.status, 400);
  assert.equal((msT.value as ErrBody).code, 'BUILD_NOT_APPLICABLE');
  assert.ok((msT.value as ErrBody).hint?.includes('Squads'), 'multisig hint names the owners\u2019 flow');
});

test('nested doors: every refusal carries its next action', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'nested', label: 'P', policy: { spend_cap_raw: '5000' } });
  const mid = await createWallet(ctx, key, { type: 'nested', label: 'M' });
  const sol = await createWallet(ctx, key, { type: 'operational', label: 'SOL' });
  assert.equal((await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: mid.id } })).status, 201);
  assert.equal((await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: sol.id } })).status, 201);

  // self-link
  const self = await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: parent.id } });
  assert.equal(self.status, 400);
  assert.equal((self.value as ErrBody).code, 'NESTED_SELF');
  assert.ok((self.value as ErrBody).hint, 'self-link hint present');

  // cycle: the parent cannot be linked inside its own child
  const cyc = await call(ctx, 'POST', `wallets/${mid.id}/children`, { bearer: key, body: { wallet_id: parent.id } });
  assert.equal(cyc.status, 400);
  assert.equal((cyc.value as ErrBody).code, 'NESTED_CYCLE');
  assert.ok((cyc.value as ErrBody).hint, 'cycle hint present');

  // cap judged at build time, with the way out named
  const over = await call(ctx, 'POST', `wallets/${sol.id}/transfer/build`, { bearer: key, body: { to: generateSolanaKeypair().address, amount: '6000' } });
  assert.equal(over.status, 403);
  assert.equal((over.value as ErrBody).code, 'NESTED_POLICY_CAP');
  assert.ok((over.value as ErrBody).hint?.includes('Lower amount'), 'cap hint names the fix');

  // children read on a non-nested wallet is guided, not bare
  const notNested = await call(ctx, 'GET', `wallets/${sol.id}/children`, { bearer: key });
  assert.equal(notNested.status, 400);
  assert.equal((notNested.value as ErrBody).code, 'NOT_NESTED');
  assert.ok((notNested.value as ErrBody).hint, 'NOT_NESTED hint present');

  // depth cap: five edges fit, the sixth is refused with its code
  const chain: { id: string }[] = [];
  for (let i = 0; i < 7; i++) chain.push(await createWallet(ctx, key, { type: 'nested', label: 'D' + i }));
  for (let i = 0; i < 5; i++) {
    assert.equal((await call(ctx, 'POST', `wallets/${chain[i].id}/children`, { bearer: key, body: { wallet_id: chain[i + 1].id } })).status, 201);
  }
  const tooDeep = await call(ctx, 'POST', `wallets/${chain[5].id}/children`, { bearer: key, body: { wallet_id: chain[6].id } });
  assert.equal(tooDeep.status, 400);
  assert.equal((tooDeep.value as ErrBody).code, 'NESTED_DEPTH_CAP');
  assert.ok((tooDeep.value as ErrBody).hint, 'depth-cap hint present');
});

test('children tree: the shape the console consumes — wallet records, children on the node', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const parent = await createWallet(ctx, key, { type: 'nested', label: 'P' });
  const mid = await createWallet(ctx, key, { type: 'nested', label: 'M' });
  const leaf = await createWallet(ctx, key, { type: 'operational', label: 'L' });
  assert.equal((await call(ctx, 'POST', `wallets/${parent.id}/children`, { bearer: key, body: { wallet_id: mid.id } })).status, 201);
  assert.equal((await call(ctx, 'POST', `wallets/${mid.id}/children`, { bearer: key, body: { wallet_id: leaf.id } })).status, 201);

  const tree = await call(ctx, 'GET', `wallets/${parent.id}/children`, { bearer: key });
  assert.equal(tree.status, 200, JSON.stringify(tree.value));
  const root = tree.value as Record<string, unknown> & { children: Record<string, unknown>[] };
  // The node IS the wallet record — there is no {wallet: ...} wrapper.
  assert.equal(root.id, parent.id);
  assert.equal(root.type, 'nested');
  assert.ok(!('wallet' in root), 'tree nodes are wallet records, not wrappers');
  assert.equal(root.children.length, 1);
  const midNode = root.children[0] as Record<string, unknown> & { children: Record<string, unknown>[] };
  assert.equal(midNode.id, mid.id);
  assert.equal(midNode.children.length, 1);
  const leafNode = midNode.children[0];
  assert.equal(leafNode.id, leaf.id);
  assert.equal(leafNode.type, 'operational');
  assert.ok(!('children' in leafNode) || (leafNode as { children?: unknown[] }).children?.length === 0, 'a leaf carries no children');
});

test('sandbox catalog: the wallet service label the dashboard renders is real text', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  const wallet = services.find((s) => s.id === 'wallet') as Record<string, unknown>;
  assert.ok(wallet, 'wallet service in the catalog');
  assert.ok(String(wallet.summary).includes('9 types'), 'catalog summary names the 9 types');
  assert.ok(String(wallet.summary).includes('transfer'), 'catalog summary names the transfer door');
  const sandbox = wallet.sandbox as Record<string, unknown>;
  assert.equal(sandbox.battery_wired, true);
  assert.equal(sandbox.battery_suite, 'wallet types battery', 'battery_suite is a label, never null — the dashboard prints it verbatim');
});

test('pages: the console transfer flow + tree render are wired to the real doors', () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const read = (name: string) => readFileSync(join(SRC, name), 'utf8');
  const app = read('app.html');
  const docs = read('docs.html');
  const llms = read('llms.txt');
  // the guided transfer flow lives in the Move room and calls the real routes
  assert.ok(app.includes('transferPanel'), 'console has a transfer panel');
  assert.ok(app.includes("'/transfer/quote'") && app.includes("'/transfer/build'"), 'console calls the transfer routes');
  assert.ok(app.includes('mv-transfer-wallet'), 'transfer panel wallet select exists');
  assert.ok(app.includes('goTransfer'), 'wallet cards/detail route into the transfer flow');
  assert.ok(app.includes('robinhood chain · 4663'), 'Robinhood wallets carry their chain badge');
  // the nested tree consumes the API shape — nodes are wallet records
  assert.ok(!app.includes('n.wallet'), 'console does not walk a {wallet} wrapper that the API never sends');
  assert.ok(app.includes('tkids'), 'console renders the containment tree as a tree');
  assert.ok(app.includes('immediate parent') || app.includes('IMMEDIATE parent'), 'unlink targets the immediate parent');
  // docs + llms name the guided codes of the new doors
  assert.ok(docs.includes('NESTED_CYCLE') && docs.includes('BAD_AMOUNT'), 'docs name the guided error codes');
  assert.ok(llms.includes('nested_policies_judged'), 'llms names the build receipt');
  assert.ok(llms.includes('wallet-types'), 'llms names the wired wallet battery');
});

test('sandbox catalog: vault + treasury wired to the vault-treasury battery; instances carry the wiring', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  for (const id of ['vault', 'treasury']) {
    const s = services.find((x) => x.id === id) as Record<string, unknown>;
    assert.ok(s, `${id} service in the catalog`);
    assert.equal(s.family, 'Financial');
    const sandbox = s.sandbox as Record<string, unknown>;
    assert.equal(sandbox.battery_wired, true, `${id} battery_wired`);
    assert.equal(sandbox.battery_suite, 'vault & treasury verification battery');
  }
  // Every Financial service is now wired.
  const financial = services.filter((s) => s.family === 'Financial');
  assert.ok(financial.length >= 5 && financial.every((s) => (s.sandbox as Record<string, unknown>).battery_wired === true), 'Financial family fully wired');
  // The dashboard never offers a battery run the door cannot start:
  // it keys the button off the instance's own battery_wired flag.
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const dash = readFileSync(join(SRC, 'dashboard.html'), 'utf8');
  assert.ok(dash.includes('i.battery_wired'), 'dashboard gates the Run battery button on battery_wired');
  assert.ok(dash.includes('battery not yet wired — spec/seed only'), 'dashboard labels unwired instances in plain sight');
});

test('sandbox catalog: payout + bridge + card wired to the money-movement battery; card copy names the real doors', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  for (const id of ['payout', 'bridge', 'card']) {
    const s = services.find((x) => x.id === id) as Record<string, unknown>;
    assert.ok(s, `${id} service in the catalog`);
    assert.equal(s.family, 'Money Movement');
    const sandbox = s.sandbox as Record<string, unknown>;
    assert.equal(sandbox.battery_wired, true, `${id} battery_wired`);
    assert.equal(sandbox.battery_suite, 'money movement verification battery');
  }
  // Every Money Movement service is now wired.
  const mm = services.filter((s) => s.family === 'Money Movement');
  assert.ok(mm.length >= 5 && mm.every((s) => (s.sandbox as Record<string, unknown>).battery_wired === true), 'Money Movement family fully wired');
  // The card entry names the doors Coffer actually serves — rendered
  // cards — and never claims a spendable-card payments door.
  const card = services.find((x) => x.id === 'card') as Record<string, unknown>;
  assert.ok(String((card.live as Record<string, unknown>).door).includes('/v1/cards/'), 'card live door names the rendered card routes');
  assert.ok(!JSON.stringify(card).includes('Spendable cards issued'), 'card entry carries no spendable-card claim');
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const llms = readFileSync(join(SRC, 'llms.txt'), 'utf8');
  assert.ok(llms.includes('money-movement'), 'llms names the wired money-movement battery');
  // The dashboard services page leads with test readiness counted
  // from the catalog's own flags, per family and overall.
  const dash = readFileSync(join(SRC, 'dashboard.html'), 'utf8');
  assert.ok(dash.includes('Test readiness'), 'dashboard services page leads with a readiness strip');
  assert.ok(dash.includes('batteries wired'), 'dashboard counts wired batteries per family');
  // Every offered service card carries a one-click test path into a
  // pre-filled instance form, and the readiness strip stops claiming
  // unwired remainders once the catalog is fully wired.
  assert.ok(dash.includes('data-test-service'), 'dashboard service cards carry a direct test action');
  assert.ok(dash.includes('Test this service'), 'dashboard test action is labeled in plain sight');
  assert.ok(dash.includes('function testService'), 'dashboard wires the test action to context switch + pre-filled form');
  assert.ok(dash.includes('every offered service can be tested end to end'), 'readiness strip reads complete when fully wired');
  // Battery verdicts land on read-back, so the instances card carries
  // a one-click refresh instead of forcing a full page reload.
  assert.ok(dash.includes('id="iRefresh"'), 'instances card carries a refresh control');
  assert.ok(dash.includes('Refresh instances'), 'refresh control is labeled in plain sight');
  assert.ok(dash.includes('rf.onclick=()=>loadInstances()'), 'refresh control re-reads instances');
  assert.ok(dash.includes('verdict lands on read-back'), 'battery flash names the refresh path to the verdict');
});

test('sandbox catalog: agent-payment wired to the agent-payment battery; every offered Execution service wired', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  const ap = services.find((x) => x.id === 'agent-payment') as Record<string, unknown>;
  assert.ok(ap, 'agent-payment service in the catalog');
  assert.equal(ap.family, 'Execution');
  const sandbox = ap.sandbox as Record<string, unknown>;
  assert.equal(sandbox.battery_wired, true, 'agent-payment battery_wired');
  assert.equal(sandbox.battery_suite, 'agent payment verification battery');
  // Every OFFERED Execution service is now wired (webhook + failure
  // are not offered — no live service yet — and stay unlabeled as
  // runnable by construction: their sandbox block says not offered).
  const exec = services.filter((s) => s.family === 'Execution');
  const offered = exec.filter((s) => (s.sandbox as Record<string, unknown>).offered === true);
  assert.ok(offered.length >= 3 && offered.every((s) => (s.sandbox as Record<string, unknown>).battery_wired === true), 'Execution family fully wired (offered services)');
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const llms = readFileSync(join(SRC, 'llms.txt'), 'utf8');
  assert.ok(llms.includes('agent-payment'), 'llms names the wired agent-payment battery');
});

test('sandbox catalog: hire + key wired to the hire-key battery; every offered Verification & Proof service wired', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  for (const id of ['hire', 'key']) {
    const s = services.find((x) => x.id === id) as Record<string, unknown>;
    assert.ok(s, `${id} service in the catalog`);
    assert.equal(s.family, 'Verification & Proof');
    const sandbox = s.sandbox as Record<string, unknown>;
    assert.equal(sandbox.battery_wired, true, `${id} battery_wired`);
    assert.equal(sandbox.battery_suite, 'hire & key verification battery');
  }
  // Every OFFERED Verification & Proof service is now wired — this
  // was the last unwired family in the catalog.
  const vp = services.filter((s) => s.family === 'Verification & Proof');
  const offered = vp.filter((s) => (s.sandbox as Record<string, unknown>).offered === true);
  assert.ok(offered.length >= 4 && offered.every((s) => (s.sandbox as Record<string, unknown>).battery_wired === true), 'Verification & Proof family fully wired (offered services)');
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const llms = readFileSync(join(SRC, 'llms.txt'), 'utf8');
  assert.ok(llms.includes('hire-key'), 'llms names the wired hire-key battery');
});

test('sandbox catalog: swap + market wired to the trading battery; every offered Trading service wired', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 300));
  const services = (res.value as { services: Record<string, unknown>[] }).services;
  for (const id of ['swap', 'market']) {
    const s = services.find((x) => x.id === id) as Record<string, unknown>;
    assert.ok(s, `${id} service in the catalog`);
    assert.equal(s.family, 'Trading');
    const sandbox = s.sandbox as Record<string, unknown>;
    assert.equal(sandbox.battery_wired, true, `${id} battery_wired`);
    assert.equal(sandbox.battery_suite, 'trading verification battery');
  }
  // Every OFFERED Trading service is now wired (paper-trading +
  // predict are not offered — no live service yet).
  const trading = services.filter((s) => s.family === 'Trading');
  const offered = trading.filter((s) => (s.sandbox as Record<string, unknown>).offered === true);
  assert.ok(offered.length >= 3 && offered.every((s) => (s.sandbox as Record<string, unknown>).battery_wired === true), 'Trading family fully wired (offered services)');
  // The market entry names the read Coffer actually serves — the
  // balance/token scan — and carries no runner-recording claim.
  const market = services.find((x) => x.id === 'market') as Record<string, unknown>;
  assert.ok(String((market.live as Record<string, unknown>).door).includes('/v1/wallets/:id/balance'), 'market live door names the balance read');
  assert.ok(!JSON.stringify(market).includes('runner path'), 'market entry carries no runner-recording claim');
  const HERE = dirname(fileURLToPath(import.meta.url));
  const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
    .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
  const llms = readFileSync(join(SRC, 'llms.txt'), 'utf8');
  assert.ok(llms.includes('trading'), 'llms names the wired trading battery');
});

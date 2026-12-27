// THE REGISTRY OF RECORD — completeness pin (2026-12-24, the
// architect's structuring direction).
//
// TYPE_REGISTRY (src/registry.ts) is the ONE catalogue of every
// wallet/vault type that can be created inside Coffer. This suite
// is the enforcement: a type joins the registry in the same
// change that makes it creatable, or this battery goes red. It
// pins the registry against every surface that carries the
// catalogue — the creation gate itself, the pricing door, the
// discovery document, the network catalogue, the MCP create
// tool's prose, the docs, and llms.txt — and it proves the pin
// bites: a fixture type that is creatable-in-the-fixture but
// registered nowhere is reported by name on every surface, and a
// surface doctored to drop a real type is reported too. No real
// type is broken to prove any of this.
//
// Before this pin, the catalogue drifted in exactly the way it
// now forbids: networksDiscovery hand-kept per-network lists
// that silently omitted the production role types and deep, and
// llms.txt never named bitcoin at all. Both are fixed in this
// change; this suite is why they cannot quietly recur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  handleApi,
  initSchema,
  resetRpcPool,
  clearBalanceCache,
  PRICING,
  cofferDiscovery,
  pricingPayload,
  networksDiscovery,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import {
  TYPE_REGISTRY,
  WALLET_TYPE_INFO,
  LAUNCH_TYPES,
  launchFlavors,
  registryTypes,
  typesForNetwork,
  featuredTypes,
  registryCompleteness,
  type RegistrySurface,
  type WalletTypeRecord,
} from '../src/registry.js';

const MASTER = 'registry-test-master';
const OPERATOR = 'registry-test-operator';
const BLOCKHASH = '11111111111111111111111111111111';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
  .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
const ROOT = join(SRC, '..');
const readSrc = (name: string) => readFileSync(join(SRC, name), 'utf8');

function rpcResult(body: unknown): unknown {
  const resultFor = (method: string): unknown => {
    switch (method) {
      case 'getBalance': return { context: { slot: 1 }, value: 0 };
      case 'getTokenAccountsByOwner': return { context: { slot: 1 }, value: [] };
      case 'getLatestBlockhash': return { context: { slot: 1 }, value: { blockhash: BLOCKHASH, lastValidBlockHeight: 9999 } };
      case 'getSignaturesForAddress': return [];
      case 'getMultipleAccounts': return { context: { slot: 1 }, value: [] };
      case 'eth_getBalance': return '0xde0b6b3a7640000';
      case 'eth_chainId': return '0x1';
      default: return null;
    }
  };
  if (Array.isArray(body)) {
    return (body as Array<{ method: string; id?: unknown }>).map((r) => ({ jsonrpc: '2.0', id: r.id ?? 1, result: resultFor(r.method) }));
  }
  const req = body as { method?: string; id?: unknown };
  return { jsonrpc: '2.0', id: req.id ?? 1, result: resultFor(String(req.method ?? '')) };
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url.includes('/address/')) {
    return new Response(JSON.stringify({
      chain_stats: { funded_txo_sum: 0, spent_txo_sum: 0, funded_txo_count: 0, spent_txo_count: 0, tx_count: 0 },
      mempool_stats: { funded_txo_sum: 0, spent_txo_sum: 0, funded_txo_count: 0, spent_txo_count: 0, tx_count: 0 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  const bodyText = typeof init?.body === 'string' ? init.body : '';
  let parsed: unknown = null;
  try { parsed = JSON.parse(bodyText); } catch { /* not json */ }
  return new Response(JSON.stringify(rpcResult(parsed)), { status: 200, headers: { 'content-type': 'application/json' } });
}) as unknown as typeof fetch;

function makeCtx(): { ctx: HandlerContext; db: DatabaseSync } {
  resetRpcPool();
  clearBalanceCache();
  const db = new DatabaseSync(':memory:');
  const sql: SqlExec = {
    exec(statement: string, ...params: unknown[]) {
      const stmt = db.prepare(statement);
      const isRead = /^\s*(SELECT|WITH|PRAGMA)/i.test(statement);
      const rows = isRead || /\bRETURNING\b/i.test(statement)
        ? stmt.all(...(params as never[]))
        : (stmt.run(...(params as never[])), []);
      return { toArray: () => rows as Record<string, unknown>[] };
    },
  };
  initSchema(sql);
  return {
    ctx: {
      sql,
      masterSecret: MASTER,
      operatorKey: OPERATOR,
      fetchFn: stubFetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    } as HandlerContext,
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
    bearer: opts.bearer ?? null,
    ip: `10.9.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: 'Registry' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

/** The surfaces that carry the catalogue, built from the real
 *  served artifacts. Prose surfaces (MCP description, docs,
 *  llms) carry a type by naming it; the exact surfaces (pricing,
 *  discovery, the network union) must match the registry as a
 *  set. */
async function buildSurfaces(ctx: HandlerContext, key: string): Promise<RegistrySurface[]> {
  const types = registryTypes();
  const pricing = pricingPayload('');
  const pricingTypes = (pricing.wallet_types as Array<{ type: string }>).map((t) => t.type);
  const discovery = cofferDiscovery();
  const discoveryTypes = (discovery.wallet_types as Array<{ type: string }>).map((t) => t.type);
  const networkUnion = new Set<string>();
  for (const n of networksDiscovery()) for (const t of n.wallet_types as string[]) networkUnion.add(t);

  const list = await call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} } });
  const tools = (list.value as { result: { tools: Array<{ name: string; description: string }> } }).result.tools;
  const createTool = tools.find((t) => t.name === 'coffer_create_wallet');
  assert.ok(createTool, 'coffer_create_wallet is on the MCP surface');
  const mcpPresent = new Set(types.filter((t) => createTool.description.includes(t)));

  const docs = readSrc('docs.html');
  const llms = readSrc('llms.txt');
  return [
    { name: 'pricing door (GET /v1/pricing wallet_types)', present: new Set(pricingTypes), exact: true },
    { name: 'discovery document (/.well-known/coffer.json wallet_types)', present: new Set(discoveryTypes), exact: true },
    { name: 'network catalogue (networksDiscovery union)', present: networkUnion },
    { name: 'MCP coffer_create_wallet description', present: mcpPresent },
    { name: 'docs (/docs)', present: new Set(types.filter((t) => docs.includes(t))) },
    { name: 'llms.txt (/llms.txt)', present: new Set(types.filter((t) => llms.includes(t))) },
  ];
}

test('registry: the record is complete and self-consistent', () => {
  assert.equal(TYPE_REGISTRY.length, 27, 'the registry holds the 27 types of record');
  assert.equal(new Set(registryTypes()).size, 27, 'no duplicate type ids');
  assert.deepEqual(WALLET_TYPE_INFO, TYPE_REGISTRY, 'handler serves the registry itself, not a copy');
  for (const r of TYPE_REGISTRY) {
    assert.ok(r.summary.length > 20, `${r.type} carries its summary`);
    assert.ok(r.chain.length > 0, `${r.type} names its chain`);
  }
  // The two network-agnostic types, and only they, carry no networks.
  assert.deepEqual(TYPE_REGISTRY.filter((t) => t.networks.length === 0).map((t) => t.type), ['nested', 'paper']);
});

test('registry: every registered type passes the creation gate; an unregistered type does not', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  for (const type of registryTypes()) {
    const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type, label: 'registry pin' } });
    const code = (res.value as { code?: string }).code;
    assert.notEqual(code, 'UNKNOWN_WALLET_TYPE', `${type} is registered but the creation gate refuses it as unknown`);
  }
  const bogus = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'registry-fixture', label: 'pin' } });
  assert.equal(bogus.status, 400);
  assert.equal((bogus.value as { code?: string }).code, 'UNKNOWN_WALLET_TYPE', 'an unregistered type is not creatable');
});

/** The network catalogue's contract covers the networked types:
 *  nested and paper are network-agnostic by design and appear in
 *  no network's list (pinned separately below). Every other
 *  surface's contract is the whole registry. */
function completenessOver(surfaces: RegistrySurface[], registry: readonly WalletTypeRecord[]): string[] {
  return surfaces.flatMap((s) => s.name.startsWith('network catalogue')
    ? registryCompleteness(registry.filter((t) => t.networks.length > 0), [s])
    : registryCompleteness(registry, [s]));
}

test('registry: every surface carries the full registry (the completeness pin)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const surfaces = await buildSurfaces(ctx, key);
  assert.deepEqual(completenessOver(surfaces, TYPE_REGISTRY), [], 'no surface may drop or invent a type');
});

test('registry: the pin catches a creatable-but-unregistered fixture type, by name, on every surface', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const surfaces = await buildSurfaces(ctx, key);
  const fixture: WalletTypeRecord = {
    type: 'registry-fixture', chain: 'solana', secret: true,
    networks: ['mainnet-beta', 'devnet'], featured: false,
    summary: 'Fixture: a type the fixture change made creatable without registering it.',
  };
  const problems = completenessOver(surfaces, [...TYPE_REGISTRY, fixture]);
  assert.equal(problems.length, surfaces.length, 'the fixture is missing from every surface');
  for (const s of surfaces) {
    assert.ok(problems.some((p) => p.startsWith(s.name) && p.includes('"registry-fixture"')), `${s.name} reports the fixture by name`);
  }
  // And a surface doctored to drop a real type is reported too.
  const doctored = surfaces.map((s) => s.name.startsWith('pricing')
    ? { ...s, present: new Set([...s.present].filter((t) => t !== 'deep')) }
    : s);
  const dropped = registryCompleteness(TYPE_REGISTRY, doctored);
  assert.ok(dropped.some((p) => p.includes('"deep"')), 'a dropped type is reported by name');
});

test('registry: the network catalogue derives from the registry', () => {
  for (const n of networksDiscovery()) {
    assert.deepEqual(n.wallet_types, typesForNetwork(n.name as string), `${n.name} serves exactly the registry types creatable on it`);
  }
  // The drift this fixes, pinned by name: the production role
  // types and deep are creatable on Solana mainnet and the
  // catalogue must say so.
  const mainnet = networksDiscovery().find((n) => n.name === 'mainnet-beta');
  for (const t of ['trading', 'transfer', 'treasury', 'bank', 'neobank', 'fee-sponsor', 'deep']) {
    assert.ok((mainnet?.wallet_types as string[]).includes(t), `mainnet catalogue carries ${t}`);
  }
});

test('registry: the service layer carries the registry — catalog door, kit, SDK, locked pricing', () => {
  const catalog = JSON.parse(readSrc('agent-services.json'));
  const coffer = catalog.services.find((s: { id: string }) => s.id === 'coffer');
  assert.ok(coffer, 'the agent-services catalog carries Coffer');
  assert.equal(coffer.apiDiscovery, 'https://coffer.pocketnova.app/v1/pricing',
    'the catalog names the pricing door, which serves the registry live as wallet_types');
  const kit = readSrc('coffer-kit.txt');
  assert.ok(kit.includes('createWallet'), 'the kit creates through the same door (no list of its own)');
  const sdk = readFileSync(join(ROOT, 'sdk', 'src', 'index.ts'), 'utf8');
  assert.ok(sdk.includes('createWallet') && sdk.includes('wallet_types'),
    'the SDK creates generically and reads the registry from the pricing door');
  assert.equal(PRICING.freeRequestsPerMonth, 10000, 'locked pricing: 10,000 free requests/month');
  assert.equal(PRICING.usdcPer1000Requests, 0.25, 'locked pricing: $0.25 per 1,000 after');
  assert.equal(PRICING.liveCharging, false, 'locked pricing: liveCharging stays false');
  const discovery = cofferDiscovery();
  const reg = discovery.type_registry as { count: number; door: string };
  assert.equal(reg.count, TYPE_REGISTRY.length, 'the discovery document names the registry and its count');
  assert.ok(reg.door.includes('/v1/pricing'), 'the discovery document names the registry door');
});

test('registry: the launch types live in the registry of record, doors real on every surface', async () => {
  // The launch lane's registry, unioned into this module at the
  // ship merge: the flavors are types of record beside the
  // wallet types, in the same registry of record.
  assert.deepEqual(launchFlavors(), ['backed', 'easy', 'standard']);
  const pricing = pricingPayload('');
  assert.deepEqual(pricing.launch_types, LAUNCH_TYPES, 'the pricing door carries the launch registry verbatim');
  const discovery = cofferDiscovery();
  assert.deepEqual(discovery.launch_types, LAUNCH_TYPES, 'the discovery document carries the launch registry verbatim');
  // Every door the registry names for a flavor is a real door:
  // MCP tools on tools/list, kit methods in the kit, SDK methods
  // in the SDK.
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const list = await call(ctx, 'POST', 'mcp', { bearer: key, body: { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} } });
  const toolNames = new Set((list.value as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name));
  const kit = readSrc('coffer-kit.txt');
  const sdk = readFileSync(join(ROOT, 'sdk', 'src', 'index.ts'), 'utf8');
  const names = (s: string) => s.split(',').map((x) => x.trim().replace(/\(\)$/, '')).filter(Boolean);
  for (const t of LAUNCH_TYPES) {
    for (const m of names(t.doors.mcp)) assert.ok(toolNames.has(m), `${t.flavor}: MCP door ${m} exists`);
    for (const m of names(t.doors.kit)) assert.ok(kit.includes(`${m}(`), `${t.flavor}: kit door ${m} exists`);
    for (const m of names(t.doors.sdk)) assert.ok(sdk.includes(`${m}(`), `${t.flavor}: SDK door ${m} exists`);
  }
});

test('registry: the landing stays curated — featured subset only, no catalogue poured in', () => {
  const landing = readSrc('landing.html');
  // The curation of record: every type except operational is
  // featured on the landing wall, in editorial form.
  assert.deepEqual(featuredTypes(), registryTypes().filter((t) => t !== 'operational'),
    'the featured set is the registry minus operational');
  assert.ok(!landing.includes('WALLET_TYPE_INFO') && !landing.includes('TYPE_REGISTRY'),
    'the landing does not embed the registry');
  for (const r of TYPE_REGISTRY) {
    assert.ok(!landing.includes(r.summary.slice(0, 48)),
      `the landing must not pour the catalogue in: ${r.type}'s registry summary appears verbatim`);
  }
});

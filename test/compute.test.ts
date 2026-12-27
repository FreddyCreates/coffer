// Coffer Compute (2026-11-27): the catalog, the mode pair (test keys
// get SIMULATED instances, live keys get the real fleet door), the
// hash-chained receipt ledger, guided refusals, and the honest
// no-door-configured live refusal. Runs the exact handler the Worker
// ships against node:sqlite; the compute door is a fetch stub whose
// calls are recorded, so the live path is proven against the door
// contract without touching the fleet.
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

function makeCtx(opts: { fetchFn?: typeof fetch; computeDoor?: boolean } = {}): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn: opts.fetchFn ?? (fetch as typeof fetch),
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
      ...(opts.computeDoor ? { computeDoorUrl: 'https://compute.door.test', computeDoorKey: 'door-key-test' } : {}),
    },
    db,
  };
}

let ipCounter = 0;
async function call(
  ctx: HandlerContext,
  method: string,
  path: string,
  opts: { bearer?: string | null; body?: unknown } = {},
) {
  const segments = path.split('/').filter((s) => s !== '').map((s) => decodeURIComponent(s));
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer ?? null,
    ip: `10.2.0.${(ipCounter++ % 200) + 1}`,
    query: {},
    idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Compute Co'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function mintPairKey(ctx: HandlerContext, master: string, mode: 'test' | 'live', kind: 'secret' | 'publishable' = 'secret'): Promise<string> {
  const res = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'k', kind, mode } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

type InstView = { id: string; mode: string; simulated: boolean; status: string; chain: { head: string | null; receipts: number } };

test('compute: catalog names the fleet, the tiers, and the unconfigured door honestly', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'compute/catalog', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { sizes: { id: string }[]; regions: { id: string }[]; provisioner: { door_configured: boolean; kind: string } };
  assert.deepEqual(v.sizes.map((s) => s.id), ['nano', 'micro', 'standard', 'large']);
  assert.deepEqual(v.regions.map((r) => r.id), ['iron-01'], 'own iron is the only region — no rented cloud');
  assert.equal(v.provisioner.kind, 'kiln-compute-plane');
  assert.equal(v.provisioner.door_configured, false);
});

test('compute: the pair catalog carries the Compute service with its battery wired', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200);
  const services = (res.value as { services: { id: string; family: string; sandbox: { offered: boolean; battery_wired: boolean } }[] }).services;
  assert.equal(services.length, 27);
  const compute = services.find((s) => s.id === 'compute');
  assert.ok(compute, 'compute is in the catalog');
  assert.equal(compute!.family, 'Compute');
  assert.equal(compute!.sandbox.offered, true);
  assert.equal(compute!.sandbox.battery_wired, true);
});

test('compute: test key spins a SIMULATED instance — labeled, chained, nothing executed', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');

  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'sim-1', size: 'standard', image: 'wasm-kernel' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const inst = (created.value as { instance: InstView }).instance;
  assert.equal(inst.mode, 'sandbox');
  assert.equal(inst.simulated, true);
  assert.equal(inst.status, 'running');
  assert.equal(inst.chain.receipts, 1, 'genesis receipt exists at create');

  const run = await call(ctx, 'POST', `compute/instances/${inst.id}/run`, { bearer: testKey, body: { workload: 'hash-kernel', args: { seed: 42, rounds: 1000 } } });
  assert.equal(run.status, 200, JSON.stringify(run.value));
  const rv = run.value as { simulated: boolean; executed: boolean };
  assert.equal(rv.simulated, true);
  assert.equal(rv.executed, false, 'a sandbox run executes nothing');

  const chain = await call(ctx, 'GET', `compute/instances/${inst.id}/chain`, { bearer: testKey });
  assert.equal(chain.status, 200);
  const cv = chain.value as { chain_valid: boolean; receipts: { kind: string }[] };
  assert.equal(cv.chain_valid, true, 'the hash chain recomputes clean');
  assert.deepEqual(cv.receipts.map((r) => r.kind), ['created', 'run']);
});

test('compute: spec validation refuses with guided codes', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');
  for (const [body, code] of [
    [{ name: 'x', size: 'huge' }, 'BAD_COMPUTE_SIZE'],
    [{ name: 'x', image: 'windows-95' }, 'BAD_COMPUTE_IMAGE'],
    [{ name: 'x', region: 'us-east-1' }, 'BAD_COMPUTE_REGION'],
  ] as const) {
    const res = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body });
    assert.equal(res.status, 400, JSON.stringify(res.value));
    assert.equal((res.value as { code?: string }).code, code);
    assert.ok((res.value as { hint?: string }).hint, 'every refusal carries a next action');
  }
  const mismatch = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'mm', image: 'node-20' } });
  const mmId = (mismatch.value as { instance: InstView }).instance.id;
  const badRun = await call(ctx, 'POST', `compute/instances/${mmId}/run`, { bearer: testKey, body: { workload: 'hash-kernel' } });
  assert.equal(badRun.status, 400);
  assert.equal((badRun.value as { code?: string }).code, 'WORKLOAD_IMAGE_MISMATCH');
});

test('compute: destroy is confirm-gated and the chain survives it', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'doomed' } });
  const id = (created.value as { instance: InstView }).instance.id;

  const noConfirm = await call(ctx, 'DELETE', `compute/instances/${id}`, { bearer: testKey, body: {} });
  assert.equal(noConfirm.status, 400);
  assert.equal((noConfirm.value as { code?: string }).code, 'CONFIRM_REQUIRED');

  const destroyed = await call(ctx, 'DELETE', `compute/instances/${id}`, { bearer: testKey, body: { confirm: 'DELETE' } });
  assert.equal(destroyed.status, 200, JSON.stringify(destroyed.value));

  const runAfter = await call(ctx, 'POST', `compute/instances/${id}/run`, { bearer: testKey, body: {} });
  assert.equal(runAfter.status, 409);
  const chain = await call(ctx, 'GET', `compute/instances/${id}/chain`, { bearer: testKey });
  const cv = chain.value as { chain_valid: boolean; receipts: { kind: string }[] };
  assert.equal(cv.chain_valid, true);
  assert.equal(cv.receipts[cv.receipts.length - 1].kind, 'destroyed');
});

test('compute: live create with no door configured refuses by name — never a fake machine', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'compute/instances', { bearer: master, body: { name: 'live-1' } });
  assert.equal(res.status, 503, JSON.stringify(res.value));
  assert.equal((res.value as { code?: string }).code, 'COMPUTE_DOOR_NOT_CONFIGURED');
  const list = await call(ctx, 'GET', 'compute/instances', { bearer: master });
  assert.equal((list.value as { instances: unknown[] }).instances.length, 0, 'nothing was created');
});

test('compute: live path runs through the door and chains the real receipt', async () => {
  const doorCalls: { method: string; url: string; body: unknown }[] = [];
  const stubFetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    doorCalls.push({ method: init?.method ?? 'GET', url, body: init?.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/v1/instances')) {
      return new Response(JSON.stringify({ instance: { status: 'running' }, chain_head: 'door-genesis' }), { status: 201 });
    }
    if (url.includes('/run')) {
      return new Response(JSON.stringify({ result: { kernel: 'wasm-hash-lcg', result: '-5791875089800858850' }, metrics: { wallMs: 30 }, kiln_invocation: 'inv_test1', chain_hash: 'door-run-hash' }), { status: 200 });
    }
    if (init?.method === 'DELETE') return new Response(JSON.stringify({ destroyed: true }), { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx({ fetchFn: stubFetch, computeDoor: true });
  const master = await mintAccount(ctx);

  const created = await call(ctx, 'POST', 'compute/instances', { bearer: master, body: { name: 'live-1', size: 'nano', image: 'wasm-kernel' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const inst = (created.value as { instance: InstView }).instance;
  assert.equal(inst.mode, 'live');
  assert.equal(inst.simulated, false);
  assert.equal(doorCalls.length, 1, 'the door registered the instance');

  const run = await call(ctx, 'POST', `compute/instances/${inst.id}/run`, { bearer: master, body: { workload: 'hash-kernel', args: { seed: 42, rounds: 1000 } } });
  assert.equal(run.status, 200, JSON.stringify(run.value));
  const rv = run.value as { executed: boolean; result: { result: string }; receipt: { detail: { kiln_invocation: string } } };
  assert.equal(rv.executed, true);
  assert.equal(rv.result.result, '-5791875089800858850');
  assert.equal(rv.receipt.detail.kiln_invocation, 'inv_test1');

  const chain = await call(ctx, 'GET', `compute/instances/${inst.id}/chain`, { bearer: master });
  assert.equal((chain.value as { chain_valid: boolean }).chain_valid, true);
});

test('compute: scheduled ticks fired at the door mirror into the Coffer ledger — once, keyed by door hash', async () => {
  const stubFetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/v1/instances')) {
      return new Response(JSON.stringify({ instance: { status: 'running' }, chain_head: 'door-genesis' }), { status: 201 });
    }
    if (url.endsWith('/chain')) {
      return new Response(JSON.stringify({ instance: 'x', chain: [
        { seq: 0, kind: 'created', at: 1000, prev: 'genesis', hash: 'door-h0', detail: {} },
        { seq: 1, kind: 'scheduled', at: 2000, prev: 'door-h0', hash: 'door-h1', detail: { every_seconds: 20 } },
        { seq: 2, kind: 'run', at: 3000, prev: 'door-h1', hash: 'door-h2', detail: { workload: 'matrix-kernel', kiln_invocation: 'inv_tick1', state_hash: 'sh1', scheduled: true } },
        { seq: 3, kind: 'run', at: 4000, prev: 'door-h2', hash: 'door-h3', detail: { workload: 'matrix-kernel', kiln_invocation: 'inv_tick2', state_hash: 'sh1', scheduled: true } },
      ] }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected ' + method + ' ' + url }), { status: 500 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx({ fetchFn: stubFetch, computeDoor: true });
  const master = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: master, body: { name: 'mirror-me' } });
  const id = (created.value as { instance: InstView }).instance.id;

  const chain1 = await call(ctx, 'GET', `compute/instances/${id}/chain`, { bearer: master });
  const cv1 = chain1.value as { chain_valid: boolean; receipts: { kind: string; detail: { mirrored?: boolean; kiln_invocation?: string; door_chain_hash?: string } }[] };
  assert.equal(cv1.chain_valid, true, 'the mirrored ledger still recomputes valid');
  const mirrored = cv1.receipts.filter((r) => r.detail.mirrored === true);
  assert.equal(mirrored.length, 2, 'both door ticks mirrored');
  assert.deepEqual(mirrored.map((r) => r.detail.kiln_invocation), ['inv_tick1', 'inv_tick2']);
  assert.deepEqual(mirrored.map((r) => r.detail.door_chain_hash), ['door-h2', 'door-h3']);

  const chain2 = await call(ctx, 'GET', `compute/instances/${id}/chain`, { bearer: master });
  const cv2 = chain2.value as { receipts: unknown[] };
  assert.equal(cv2.receipts.length, cv1.receipts.length, 'a second read mirrors nothing twice');
});

test('compute: instances are private to their account; publishable keys read the catalog only', async () => {
  const { ctx } = makeCtx();
  const a = await mintAccount(ctx, 'A');
  const b = await mintAccount(ctx, 'B');
  const aTest = await mintPairKey(ctx, a, 'test');
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: aTest, body: { name: 'a-vm' } });
  const id = (created.value as { instance: InstView }).instance.id;
  const stranger = await call(ctx, 'GET', `compute/instances/${id}`, { bearer: b });
  assert.equal(stranger.status, 404, 'another account cannot see the instance');

  const pub = await mintPairKey(ctx, a, 'live', 'publishable');
  const catalog = await call(ctx, 'GET', 'compute/catalog', { bearer: pub });
  assert.equal(catalog.status, 200);
  const pubCreate = await call(ctx, 'POST', 'compute/instances', { bearer: pub, body: { name: 'nope' } });
  assert.equal(pubCreate.status, 403);
});

test('compute: MCP carries the compute tools', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'mcp', {
    bearer: master,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const tools = (res.value as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  for (const name of ['coffer_compute_catalog', 'coffer_create_compute_instance', 'coffer_list_compute_instances', 'coffer_get_compute_instance', 'coffer_run_compute', 'coffer_get_compute_chain', 'coffer_destroy_compute_instance', 'coffer_start_compute_instance', 'coffer_stop_compute_instance', 'coffer_restart_compute_instance', 'coffer_get_compute_state', 'coffer_get_compute_logs', 'coffer_set_compute_schedule', 'coffer_clear_compute_schedule']) {
    assert.ok(tools.includes(name), `MCP tool ${name} present`);
  }
  assert.equal(tools.length, 147);});

// ——— Long-lived lifecycle (2026-11-27 upgrade) ———

test('compute: sandbox lifecycle — stop refuses runs, start resumes, restart chains, state + logs read back', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'life-1' } });
  const id = (created.value as { instance: InstView }).instance.id;

  const stopped = await call(ctx, 'POST', `compute/instances/${id}/stop`, { bearer: testKey, body: {} });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.value));
  assert.equal((stopped.value as { instance: InstView }).instance.status, 'stopped');
  const stopAgain = await call(ctx, 'POST', `compute/instances/${id}/stop`, { bearer: testKey, body: {} });
  assert.equal(stopAgain.status, 409);
  assert.equal((stopAgain.value as { code?: string }).code, 'ALREADY_STOPPED');

  const refused = await call(ctx, 'POST', `compute/instances/${id}/run`, { bearer: testKey, body: { workload: 'matrix-kernel' } });
  assert.equal(refused.status, 409, 'a stopped instance refuses runs — never a fake run');
  assert.equal((refused.value as { code?: string }).code, 'INSTANCE_STOPPED');

  const started = await call(ctx, 'POST', `compute/instances/${id}/start`, { bearer: testKey, body: {} });
  assert.equal(started.status, 200);
  assert.equal((started.value as { instance: InstView }).instance.status, 'running');
  const run = await call(ctx, 'POST', `compute/instances/${id}/run`, { bearer: testKey, body: { workload: 'matrix-kernel', args: { n: 8, seed: 1 } } });
  assert.equal(run.status, 200, JSON.stringify(run.value));

  const restarted = await call(ctx, 'POST', `compute/instances/${id}/restart`, { bearer: testKey, body: {} });
  assert.equal(restarted.status, 200);
  const rv = restarted.value as { instance: InstView & { version: number } };
  assert.equal(rv.instance.version, 5, 'version bumps on every committed event (create, stop, start, run, restart)');

  const state = await call(ctx, 'GET', `compute/instances/${id}/state`, { bearer: testKey });
  assert.equal(state.status, 200);
  const sv = state.value as { version: number; state_hash: string; note?: string };
  assert.equal(sv.version, 5);
  assert.ok(sv.state_hash, 'state carries its hash');
  assert.ok(sv.note?.includes('SIMULATED'), 'sandbox state read is labeled');

  const logs = await call(ctx, 'GET', `compute/instances/${id}/logs`, { bearer: testKey });
  assert.equal(logs.status, 200);
  const lv = logs.value as { source: string; lines: string[] };
  assert.equal(lv.source, 'receipt-ledger');
  assert.ok(lv.lines.length >= 5, 'every lifecycle event renders as a log line');

  const chain = await call(ctx, 'GET', `compute/instances/${id}/chain`, { bearer: testKey });
  const cv = chain.value as { chain_valid: boolean; receipts: { kind: string }[] };
  assert.equal(cv.chain_valid, true);
  assert.deepEqual(cv.receipts.map((r) => r.kind), ['created', 'stopped', 'started', 'run', 'restarted']);
});

test('compute: sandbox schedule is recorded and chained (no ticks fire — labeled), and clears', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'sched-1' } });
  const id = (created.value as { instance: InstView }).instance.id;

  const tooFast = await call(ctx, 'POST', `compute/instances/${id}/schedule`, { bearer: testKey, body: { every_seconds: 5, workload: 'matrix-kernel' } });
  assert.equal(tooFast.status, 400);
  assert.equal((tooFast.value as { code?: string }).code, 'BAD_SCHEDULE');

  const set = await call(ctx, 'POST', `compute/instances/${id}/schedule`, { bearer: testKey, body: { every_seconds: 30, workload: 'matrix-kernel', args: { n: 4 } } });
  assert.equal(set.status, 200, JSON.stringify(set.value));
  const sv = set.value as { instance: InstView & { schedule: { every_seconds: number; simulated: boolean } | null }; note?: string };
  assert.equal(sv.instance.schedule?.every_seconds, 30);
  assert.equal(sv.instance.schedule?.simulated, true, 'the simulated schedule is labeled — no tick will ever fire');
  assert.ok(sv.note?.includes('no ticks fire'));

  const cleared = await call(ctx, 'DELETE', `compute/instances/${id}/schedule`, { bearer: testKey, body: {} });
  assert.equal(cleared.status, 200);
  assert.equal((cleared.value as { instance: { schedule: unknown } }).instance.schedule, null);
  const clearAgain = await call(ctx, 'DELETE', `compute/instances/${id}/schedule`, { bearer: testKey, body: {} });
  assert.equal(clearAgain.status, 409);
  assert.equal((clearAgain.value as { code?: string }).code, 'NO_SCHEDULE');

  const chain = await call(ctx, 'GET', `compute/instances/${id}/chain`, { bearer: testKey });
  const cv = chain.value as { chain_valid: boolean; receipts: { kind: string }[] };
  assert.equal(cv.chain_valid, true);
  assert.deepEqual(cv.receipts.map((r) => r.kind), ['created', 'scheduled', 'unscheduled']);
});

test('compute: daemon-node spec — config validated, runtime kind named, schedule refused by name', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');

  const badTarget = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'x', image: 'node-20', daemon: { interval_ms: 3000 } } });
  assert.equal(badTarget.status, 400);
  assert.equal((badTarget.value as { code?: string }).code, 'BAD_DAEMON_CONFIG');
  const badInterval = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'x', image: 'daemon-node', daemon: { interval_ms: 50 } } });
  assert.equal(badInterval.status, 400);
  assert.equal((badInterval.value as { code?: string }).code, 'BAD_DAEMON_CONFIG');

  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'watcher', image: 'daemon-node', daemon: { interval_ms: 3000, label: 'proof daemon' } } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const inst = (created.value as { instance: InstView & { runtime_kind: string; daemon: { interval_ms: number; label: string } } }).instance;
  assert.equal(inst.runtime_kind, 'daemon');
  assert.equal(inst.daemon.interval_ms, 3000);
  assert.equal(inst.daemon.label, 'proof daemon');

  const sched = await call(ctx, 'POST', `compute/instances/${inst.id}/schedule`, { bearer: testKey, body: { every_seconds: 30, workload: 'matrix-kernel' } });
  assert.equal(sched.status, 400);
  assert.equal((sched.value as { code?: string }).code, 'DAEMON_NO_SCHEDULE');
});

test('compute: live lifecycle rides the door — receipts cross-stamp the door chain, reads merge live truth', async () => {
  const stubFetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/v1/instances')) {
      return new Response(JSON.stringify({ instance: { status: 'running' }, chain_head: 'door-genesis' }), { status: 201 });
    }
    if (url.endsWith('/stop')) return new Response(JSON.stringify({ instance: { status: 'stopped' }, chain_hash: 'door-stop-hash', state_hash: 'state-hash-1' }), { status: 200 });
    if (url.endsWith('/start')) return new Response(JSON.stringify({ instance: { status: 'running' }, chain_hash: 'door-start-hash', state_hash: 'state-hash-1' }), { status: 200 });
    if (url.endsWith('/state')) return new Response(JSON.stringify({ state: { beats: 7 }, state_hash: 'state-hash-1', version: 3 }), { status: 200 });
    if (url.includes('/logs')) return new Response(JSON.stringify({ lines: ['beat 1', 'beat 2'], source: 'daemon-log', total: 2 }), { status: 200 });
    if (url.endsWith('/schedule') && method === 'POST') return new Response(JSON.stringify({ instance: { status: 'running' }, schedule: { every_seconds: 30, workload: 'matrix-kernel' }, chain_hash: 'door-sched-hash' }), { status: 200 });
    if (url.endsWith('/schedule') && method === 'DELETE') return new Response(JSON.stringify({ schedule: null, chain_hash: 'door-unsched-hash' }), { status: 200 });
    if (method === 'GET' && /\/v1\/instances\/[^/]+$/.test(url)) {
      return new Response(JSON.stringify({ instance: { status: 'running', runtime: null, state: { beats: 7 }, state_hash: 'state-hash-1', schedule: null, version: 3 }, chain_head: 'door-head' }), { status: 200 });
    }
    if (method === 'DELETE') return new Response(JSON.stringify({ destroyed: true }), { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected ' + method + ' ' + url }), { status: 500 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx({ fetchFn: stubFetch, computeDoor: true });
  const master = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: master, body: { name: 'live-life' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const id = (created.value as { instance: InstView }).instance.id;

  const stopped = await call(ctx, 'POST', `compute/instances/${id}/stop`, { bearer: master, body: {} });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.value));
  const sv = stopped.value as { instance: InstView; receipt: { kind: string; detail: { door_chain_hash: string; state_hash: string } } };
  assert.equal(sv.instance.status, 'stopped');
  assert.equal(sv.receipt.kind, 'stopped');
  assert.equal(sv.receipt.detail.door_chain_hash, 'door-stop-hash', 'the Coffer receipt cross-stamps the door chain');
  assert.equal(sv.receipt.detail.state_hash, 'state-hash-1');

  const state = await call(ctx, 'GET', `compute/instances/${id}/state`, { bearer: master });
  assert.equal(state.status, 200, JSON.stringify(state.value));
  assert.deepEqual((state.value as { state: unknown }).state, { beats: 7 });

  const logs = await call(ctx, 'GET', `compute/instances/${id}/logs`, { bearer: master });
  assert.equal((logs.value as { source: string }).source, 'daemon-log');

  const sched = await call(ctx, 'POST', `compute/instances/${id}/schedule`, { bearer: master, body: { every_seconds: 30, workload: 'matrix-kernel' } });
  assert.equal(sched.status, 200, JSON.stringify(sched.value));
  const unsched = await call(ctx, 'DELETE', `compute/instances/${id}/schedule`, { bearer: master, body: {} });
  assert.equal(unsched.status, 200, JSON.stringify(unsched.value));

  const chain = await call(ctx, 'GET', `compute/instances/${id}/chain`, { bearer: master });
  const cv = chain.value as { chain_valid: boolean; receipts: { kind: string }[] };
  assert.equal(cv.chain_valid, true);
  assert.deepEqual(cv.receipts.map((r) => r.kind), ['created', 'stopped', 'scheduled', 'unscheduled']);
});

test('compute: daemon profiles — the five uses validate and shape the create', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');

  const cat = await call(ctx, 'GET', 'compute/catalog', { bearer: testKey });
  const profiles = (cat.value as { profiles: { id: string }[] }).profiles;
  assert.deepEqual(profiles.map((p) => p.id), ['agent-worker', 'trader', 'app-backend', 'watcher', 'chain-infra']);

  const badProfile = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'x', profile: 'nope' } });
  assert.equal(badProfile.status, 400);
  assert.equal((badProfile.value as { code?: string }).code, 'BAD_PROFILE');

  const noEnvelope = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 't', profile: 'trader' } });
  assert.equal(noEnvelope.status, 400);
  assert.equal((noEnvelope.value as { code?: string }).code, 'ENVELOPE_REQUIRED');

  const trader = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 't', profile: 'trader', envelope: { size_cap: 100, exposure_cap: 500, day_loss_stop: 25 } } });
  assert.equal(trader.status, 201, JSON.stringify(trader.value));
  const tv = (trader.value as { instance: { profile: string; envelope: { day_loss_stop: number } } }).instance;
  assert.equal(tv.profile, 'trader');
  assert.equal(tv.envelope.day_loss_stop, 25);

  const noSchedule = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'w', profile: 'watcher' } });
  assert.equal(noSchedule.status, 400);
  assert.equal((noSchedule.value as { code?: string }).code, 'SCHEDULE_REQUIRED');

  const watcher = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'w', profile: 'watcher', schedule: { every_seconds: 60, workload: 'matrix-kernel' } } });
  assert.equal(watcher.status, 201, JSON.stringify(watcher.value));
  const wv = (watcher.value as { instance: { profile: string; schedule: { every_seconds: number; simulated?: boolean } } }).instance;
  assert.equal(wv.profile, 'watcher');
  assert.equal(wv.schedule.every_seconds, 60);
  assert.equal(wv.schedule.simulated, true, 'the sandbox twin records the schedule labeled simulated');
  const wchain = await call(ctx, 'GET', `compute/instances/${(watcher.value as { instance: InstView }).instance.id}/chain`, { bearer: testKey });
  assert.deepEqual((wchain.value as { receipts: { kind: string }[] }).receipts.map((r) => r.kind), ['created', 'scheduled']);
});

test('compute: daemon brain policy rides the create and reads back', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'brainy', image: 'daemon-node', profile: 'agent-worker', daemon: { interval_ms: 2000, policy: { load_threshold: 8, max_interval_x: 4, restart_after_beats: 500 } } } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const inst = (created.value as { instance: { daemon: { policy: { load_threshold: number } }; profile: string } }).instance;
  assert.equal(inst.profile, 'agent-worker');
  assert.equal(inst.daemon.policy.load_threshold, 8);
});

test('keeper: sandbox status, episodes and the receipted check', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'kept', image: 'daemon-node', profile: 'agent-worker' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));

  const status = await call(ctx, 'GET', 'keeper/status', { bearer: testKey });
  assert.equal(status.status, 200, JSON.stringify(status.value));
  const sv = status.value as { counts: Record<string, number>; daemons: { instance: string; class: string; simulated: boolean }[] };
  assert.equal(sv.daemons.length, 1);
  assert.equal(sv.daemons[0].class, 'up');
  assert.equal(sv.daemons[0].simulated, true);
  assert.equal(sv.counts.up, 1);

  const episodes = await call(ctx, 'GET', 'keeper/episodes', { bearer: testKey });
  assert.equal(episodes.status, 200);
  const kinds = (episodes.value as { episodes: { kind: string }[] }).episodes.map((e) => e.kind);
  assert.ok(kinds.includes('created'), 'the creation event is in the episode record');

  const check = await call(ctx, 'POST', 'keeper/check', { bearer: testKey, body: {} });
  assert.equal(check.status, 200, JSON.stringify(check.value));
  assert.ok((check.value as { receipt: string }).receipt.includes('audit trail'), 'the check names its own receipt');

  const pub = await mintPairKey(ctx, master, 'live', 'publishable');
  const refused = await call(ctx, 'GET', 'keeper/status', { bearer: pub });
  assert.equal(refused.status, 403, 'publishable keys do not read keeper state');
});

test('keeper: live classes come from the heart — fresh is up, stale is hung', async () => {
  let heartAge = 0; // ms subtracted from now for last_tick_at
  const stubFetch = (async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.endsWith('/v1/instances') && method === 'POST') {
      return new Response(JSON.stringify({ instance: { status: 'running' }, chain_head: 'g' }), { status: 201 });
    }
    if (method === 'GET' && /\/v1\/instances\/[^/]+$/.test(url)) {
      return new Response(JSON.stringify({ instance: {
        status: 'running', version: 4, state: {}, state_hash: 'h',
        runtime: { kind: 'daemon', alive: true, status: 'running', beats: 9 },
        heart: { alive: true, last_tick_at: Date.now() - heartAge, tick_count: 9, state_hash: 'h', last_decision: 'backoff', keeper_page: false, interval_ms: 1000 },
        brain: { policy: { load_threshold: 24 }, last_decision: { action: 'backoff', reason: 'load' }, decisions: [] },
        schedule: null,
      } }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'unexpected ' + method + ' ' + url }), { status: 500 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx({ fetchFn: stubFetch, computeDoor: true });
  const master = await mintAccount(ctx);
  const created = await call(ctx, 'POST', 'compute/instances', { bearer: master, body: { name: 'live-kept', image: 'daemon-node', profile: 'agent-worker' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));

  const fresh = await call(ctx, 'GET', 'keeper/status', { bearer: master });
  const fv = fresh.value as { daemons: { class: string; heart: { tick_count: number }; brain: { last_decision: { action: string } } }[] };
  assert.equal(fv.daemons[0].class, 'up');
  assert.equal(fv.daemons[0].heart.tick_count, 9);
  assert.equal(fv.daemons[0].brain.last_decision.action, 'backoff', 'the brain\u2019s last decision rides the keeper read');

  heartAge = 120000; // heart frozen two minutes ago on a 1s beat
  const stale = await call(ctx, 'GET', 'keeper/status', { bearer: master });
  const sv2 = stale.value as { daemons: { class: string; note: string }[] };
  assert.equal(sv2.daemons[0].class, 'hung');
  assert.ok(sv2.daemons[0].note.includes('heart stale'));
});

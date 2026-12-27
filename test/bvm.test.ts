// Blockchain Virtual Machines as a Coffer service (2026-12-01):
// BVM is one module beside Compute — a machine is a compute
// instance with purpose 'blockchain-vm', created / run / chained /
// destroyed through the Compute machinery under the caller's own
// Coffer account. These tests pin: the catalog (brain44 + chains),
// the pair-catalog entry (#27), the purpose scoping (the BVM door
// serves only BVM machines; the compute door sees the same ledger),
// the simulated twin, and replay verification — refused by name in
// sandbox, resolved through the door's chain hash and receipted in
// live mode. The live path runs against a recorded door stub, the
// compute battery's pattern.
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
    ip: `10.3.0.${(ipCounter++ % 200) + 1}`,
    query: {},
    idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'BVM Co'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function mintPairKey(ctx: HandlerContext, master: string, mode: 'test' | 'live', kind: 'secret' | 'publishable' = 'secret'): Promise<string> {
  const res = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { name: 'k', kind, mode } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

type MachineView = { id: string; purpose?: string; mode: string; simulated: boolean; status: string };

test('bvm: catalog names the chains, the brain44 workload, and the unconfigured door honestly', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'bvm/catalog', { bearer: key });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { service: string; workloads: { id: string }[]; chains: { id: string }[]; capabilities: string[]; provisioner: { door_configured: boolean; kind: string } };
  assert.equal(v.service, 'blockchain-vms');
  assert.ok(v.workloads.some((w) => w.id === 'brain44'), 'brain44 is in the workload catalog');
  assert.deepEqual(v.chains.map((c) => c.id), ['solana', 'ethereum', 'robinhood', 'base']);
  assert.ok(v.capabilities.includes('replay-verification'));
  assert.equal(v.provisioner.kind, 'kiln-compute-plane');
  assert.equal(v.provisioner.door_configured, false);
});

test('bvm: the pair catalog carries Blockchain VMs as service 27, battery wired', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'GET', 'sandbox/services', { bearer: key });
  assert.equal(res.status, 200);
  const services = (res.value as { services: { id: string; family: string; sandbox: { offered: boolean; battery_wired: boolean } }[] }).services;
  assert.equal(services.length, 27);
  const bvm = services.find((s) => s.id === 'blockchain-vms');
  assert.ok(bvm, 'blockchain-vms is in the catalog');
  assert.equal(bvm!.family, 'Compute');
  assert.equal(bvm!.sandbox.offered, true);
  assert.equal(bvm!.sandbox.battery_wired, true);
});

test('bvm: test key creates a SIMULATED machine stamped blockchain-vm — one ledger, purpose-scoped doors', async () => {
  const { ctx } = makeCtx();
  const master = await mintAccount(ctx);
  const testKey = await mintPairKey(ctx, master, 'test');

  const created = await call(ctx, 'POST', 'bvm/machines', { bearer: testKey, body: { name: 'sim-vm', size: 'nano', image: 'wasm-kernel' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const machine = (created.value as { machine: MachineView }).machine;
  assert.equal(machine.purpose, 'blockchain-vm');
  assert.equal(machine.simulated, true);
  assert.equal(machine.mode, 'sandbox');

  // A plain compute instance under the same account is NOT a BVM machine.
  const plain = await call(ctx, 'POST', 'compute/instances', { bearer: testKey, body: { name: 'plain-unit' } });
  assert.equal(plain.status, 201);
  const plainId = (plain.value as { instance: MachineView }).instance.id;

  const bvmList = await call(ctx, 'GET', 'bvm/machines', { bearer: testKey });
  const machines = (bvmList.value as { machines: MachineView[] }).machines;
  assert.deepEqual(machines.map((m) => m.id), [machine.id], 'the BVM door lists only BVM machines');

  const computeList = await call(ctx, 'GET', 'compute/instances', { bearer: testKey });
  assert.equal((computeList.value as { instances: MachineView[] }).instances.length, 2, 'one ledger: the compute door sees both');

  const wrongDoor = await call(ctx, 'GET', `bvm/machines/${plainId}`, { bearer: testKey });
  assert.equal(wrongDoor.status, 404, 'a non-BVM compute instance does not resolve at the BVM door');

  const run = await call(ctx, 'POST', `bvm/machines/${machine.id}/run`, { bearer: testKey, body: { workload: 'hash-kernel', args: { seed: 42, rounds: 1000 } } });
  assert.equal(run.status, 200, JSON.stringify(run.value));
  assert.equal((run.value as { simulated: boolean; executed: boolean }).simulated, true);
  assert.equal((run.value as { executed: boolean }).executed, false);

  const verify = await call(ctx, 'POST', `bvm/machines/${machine.id}/verify-run`, { bearer: testKey, body: { seq: 1 } });
  assert.equal(verify.status, 409, JSON.stringify(verify.value));
  assert.equal((verify.value as { code?: string }).code, 'SIMULATED_NO_VERIFY');

  const other = await mintAccount(ctx, 'Other Co');
  const foreign = await call(ctx, 'GET', `bvm/machines/${machine.id}`, { bearer: other });
  assert.equal(foreign.status, 404, 'another account cannot read the machine');
});

test('bvm: live path registers at the door, runs brain44, and replay-verifies through the door chain hash', async () => {
  const doorCalls: { method: string; url: string; body: unknown }[] = [];
  const stubFetch = (async (input: unknown, init?: { method?: string; body?: string }) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    doorCalls.push({ method, url, body: init?.body ? JSON.parse(init.body) : null });
    if (url.endsWith('/v1/instances')) {
      return new Response(JSON.stringify({ instance: { status: 'running' }, chain_head: 'door-h0' }), { status: 201 });
    }
    if (url.endsWith('/run')) {
      return new Response(JSON.stringify({ result: { engine: 'brain44', regions: 44 }, metrics: { wallMs: 12 }, kiln_invocation: 'inv_b44', chain_hash: 'door-h1', version: 2, state: {}, state_hash: 'sh1' }), { status: 200 });
    }
    if (url.endsWith('/chain')) {
      return new Response(JSON.stringify({ instance: 'x', chain: [
        { seq: 0, kind: 'created', at: 1000, prev: 'genesis', hash: 'door-h0', detail: {} },
        { seq: 1, kind: 'run', at: 2000, prev: 'door-h0', hash: 'door-h1', detail: { workload: 'brain44' } },
      ] }), { status: 200 });
    }
    if (url.endsWith('/verify-run')) {
      return new Response(JSON.stringify({ instance: 'x', seq: 1, verified: true, result_match: true, state_match: true, expected: { result_hash: 'rh', state_hash: 'sh' }, replay_invocation: 'inv_replay', replay_result_hash: 'rh', replay_state_hash: 'sh', chain_head: 'door-h2' }), { status: 200 });
    }
    if (method === 'DELETE') return new Response(JSON.stringify({ destroyed: true }), { status: 200 });
    return new Response(JSON.stringify({ error: 'unexpected ' + method + ' ' + url }), { status: 500 });
  }) as unknown as typeof fetch;
  const { ctx } = makeCtx({ fetchFn: stubFetch, computeDoor: true });
  const master = await mintAccount(ctx);

  const created = await call(ctx, 'POST', 'bvm/machines', { bearer: master, body: { name: 'live-vm', size: 'nano', image: 'node-20' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const machine = (created.value as { machine: MachineView }).machine;
  assert.equal(machine.mode, 'live');
  assert.equal(machine.simulated, false);
  assert.equal(machine.purpose, 'blockchain-vm');
  const createCall = doorCalls.find((c) => c.url.endsWith('/v1/instances'));
  assert.ok(createCall, 'the door registered the machine');
  assert.equal((createCall!.body as { account: string }).account.length > 0, true, 'the door registration carries the Coffer account stamp');

  const run = await call(ctx, 'POST', `bvm/machines/${machine.id}/run`, { bearer: master, body: { workload: 'brain44', args: {} } });
  assert.equal(run.status, 200, JSON.stringify(run.value));
  assert.equal((run.value as { executed: boolean }).executed, true);

  // The run is Coffer receipt seq 1 (created is seq 0); verify-run
  // resolves it to door chain position 1 via the recorded door hash.
  const verify = await call(ctx, 'POST', `bvm/machines/${machine.id}/verify-run`, { bearer: master, body: { seq: 1 } });
  assert.equal(verify.status, 200, JSON.stringify(verify.value));
  const vv = verify.value as { verified: boolean; door_seq: number; receipt: { kind: string } };
  assert.equal(vv.verified, true);
  assert.equal(vv.door_seq, 1);
  assert.equal(vv.receipt.kind, 'run_verified');
  const verifyCall = doorCalls.find((c) => c.url.endsWith('/verify-run'));
  assert.deepEqual(verifyCall!.body, { seq: 1 }, 'the door was asked to replay its own chain position 1');

  const chain = await call(ctx, 'GET', `bvm/machines/${machine.id}/chain`, { bearer: master });
  const cv = chain.value as { chain_valid: boolean; receipts: { kind: string }[] };
  assert.equal(cv.chain_valid, true);
  assert.deepEqual(cv.receipts.map((r) => r.kind), ['created', 'run', 'run_verified']);

  const badSeq = await call(ctx, 'POST', `bvm/machines/${machine.id}/verify-run`, { bearer: master, body: { seq: 0 } });
  assert.equal(badSeq.status, 400, 'a non-run receipt cannot be replay-verified');
  assert.equal((badSeq.value as { code?: string }).code, 'BAD_SEQ');
});

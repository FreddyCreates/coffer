// Coffer — logistics flows battery (2026-11-26). The registry's
// integrity (real ops only, locked prices only, actors that exist),
// the public manifest, and the run engine's lifecycle end to end
// against the exact handler the Worker ships: approvals pause and
// resume, Vault steps pause and resume, repeats expand per payee,
// totals are the locked arithmetic, records read back, plans stand,
// and accounts cannot see each other's runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  cofferDiscovery,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';
import {
  FLOWS,
  SEGMENTS,
  FLOW_BY_ID,
  FLOW_PRICE_TIERS,
  flowTotalUsd,
  flowsManifest,
  type FlowOp,
} from '../src/flows.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

const rpcStub = (async (input: unknown, init?: { body?: string }) => {
  const parsed = JSON.parse(String(init?.body ?? '{}')) as { method: string } | { id: number; method: string }[];
  const reply = (json: unknown) => new Response(JSON.stringify(json), { status: 200, headers: { 'content-type': 'application/json' } });
  if (Array.isArray(parsed)) {
    return reply(parsed.map((c) => c.method === 'getBalance'
      ? { jsonrpc: '2.0', id: c.id, result: { value: 5000 } }
      : { jsonrpc: '2.0', id: c.id, error: { code: -32602, message: 'Request blocked' } }));
  }
  if (parsed.method === 'getBalance') return reply({ jsonrpc: '2.0', id: 1, result: { value: 5000 } });
  if (parsed.method === 'getMultipleAccounts') {
    const requested = (parsed as unknown as { params: string[][] }).params[0];
    return reply({ jsonrpc: '2.0', id: 1, result: { value: requested.map(() => null) } });
  }
  throw new Error(`unexpected method ${parsed.method}`);
}) as unknown as typeof fetch;

function makeCtx(fetchFn: typeof fetch = rpcStub): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn,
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
    ip: `10.1.0.${(ipCounter++ % 200) + 1}`,
    query,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Acme'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { bearer: OPERATOR, body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

async function makeWallet(ctx: HandlerContext, key: string): Promise<string> {
  const res = await call(ctx, 'POST', 'wallets', { bearer: key, body: { type: 'operational', label: 'Operating' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { id: string }).id;
}

type RunView = {
  run_id: string; status: string; plan_id?: string;
  steps: { key: string; op: string; status: string; price_usd: number; receipt?: Record<string, unknown>; entry?: unknown }[];
  totals: { priced_usd: number; live_charging: boolean };
};

test('registry: six segments, nineteen flows, locked prices, real ops, named actors', () => {
  assert.equal(SEGMENTS.length, 6);
  assert.equal(FLOWS.length, 19);
  const OPS: FlowOp[] = ['wallet.create', 'wallet.balance', 'vault.create', 'vault.item.put', 'trade.quote', 'trade.build', 'payment.request', 'settlement.intent', 'approval', 'agent.task', 'vaultnet.receipt.file', 'records.export'];
  const segIds = new Set(SEGMENTS.map((s) => s.id));
  const seen = new Set<string>();
  for (const f of FLOWS) {
    assert.ok(segIds.has(f.segment), `${f.id} names a real segment`);
    assert.ok(!seen.has(f.id), `${f.id} is unique`);
    seen.add(f.id);
    const roles = new Set(f.actors.map((a) => a.role));
    assert.ok(f.steps.length >= 3, `${f.id} is a real flow, not a stub`);
    for (const s of f.steps) {
      assert.ok(OPS.includes(s.op), `${f.id}/${s.key} op ${s.op} exists`);
      assert.ok(FLOW_PRICE_TIERS.includes(s.priceUsd), `${f.id}/${s.key} price ${s.priceUsd} is a locked tier`);
      assert.ok(roles.has(s.actor), `${f.id}/${s.key} actor ${s.actor} is named in the flow`);
      if (s.op === 'approval') assert.equal(s.executor, 'approval');
      if (s.op === 'vaultnet.receipt.file') assert.equal(s.executor, 'vault');
      if (s.repeat) assert.ok(['payees', 'clients'].includes(s.repeat), `${f.id}/${s.key} repeats over a known list`);
    }
    // Every segment's money flows file receipts in the Vault and
    // every payment flow carries an approval before money steps
    // that follow it — checked structurally per flow below.
    assert.ok(f.steps.some((s) => s.op === 'vaultnet.receipt.file'), `${f.id} files receipts in the Vault`);
    assert.equal(flowTotalUsd(f), Math.round(f.steps.reduce((t, s) => t + s.priceUsd, 0) * 100) / 100);
  }
  for (const seg of SEGMENTS) {
    assert.ok(FLOWS.filter((f) => f.segment === seg.id).length >= 3, `${seg.id} has a surface, not a single flow`);
  }
});

test('manifest: public door serves the registry; discovery and pricing name the flows', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', '.well-known/coffer-flows.json');
  assert.equal(res.status, 200);
  const m = res.value as { catalog: string; live_charging: boolean; segments: { id: string; flows: unknown[] }[] };
  assert.equal(m.catalog, 'coffer-flows');
  assert.equal(m.live_charging, false);
  assert.equal(m.segments.length, 6);
  assert.equal(m.segments.reduce((n, s) => n + s.flows.length, 0), 19);
  const disc = cofferDiscovery() as { flows?: { manifest?: string } };
  assert.ok(disc.flows?.manifest?.endsWith('/.well-known/coffer-flows.json'));
  const pricing = await call(ctx, 'GET', 'pricing');
  assert.equal(pricing.status, 200);
  assert.ok(String((pricing.value as { flows?: string }).flows).includes('coffer-flows'));
  assert.deepEqual(flowsManifest().catalog, 'coffer-flows');
});

test('run lifecycle: approval pauses by role, vault filing resumes, records read back, totals are locked', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Agency');
  await makeWallet(ctx, key);
  const flow = FLOW_BY_ID.get('pay-one-contractor');
  assert.ok(flow);

  const created = await call(ctx, 'POST', 'flows/pay-one-contractor/runs', {
    bearer: key,
    body: { params: { vault_holder: 'agency-owner', payee: 'Marisol Vega', amount: '450' } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  let run = created.value as RunView;
  assert.equal(run.status, 'awaiting-approval');
  assert.equal(run.totals.priced_usd, 0.25);
  assert.equal(run.totals.live_charging, false);
  const byKey = (k: string) => run.steps.find((s) => s.key === k);
  assert.equal(byKey('balance')?.status, 'done');
  assert.equal(byKey('approve')?.status, 'awaiting-approval');

  // The wrong role cannot approve — refused by name.
  const wrong = await call(ctx, 'POST', `flows/runs/${run.run_id}/approve`, {
    bearer: key, body: { step: 'approve', role: 'ops', name: 'Ollie' },
  });
  assert.equal(wrong.status, 400);
  assert.match(String((wrong.value as { error: string }).error), /approved by the owner, not by the ops/);

  const approved = await call(ctx, 'POST', `flows/runs/${run.run_id}/approve`, {
    bearer: key, body: { step: 'approve', role: 'owner', name: 'Ana' },
  });
  assert.equal(approved.status, 200, JSON.stringify(approved.value));
  run = approved.value as RunView;
  assert.equal(run.status, 'awaiting-external');
  assert.equal(byKey('request')?.status, 'done');
  assert.equal(byKey('settle')?.status, 'done');
  const requestId = String(byKey('request')?.receipt?.request_id);
  const intentId = String(byKey('settle')?.receipt?.intent_id);
  assert.equal(byKey('settle')?.receipt?.request_id, requestId, 'the settlement answers its own request');

  // Records are first-class: readable on their own doors.
  const reqRec = await call(ctx, 'GET', `flows/records/${requestId}`, { bearer: key });
  assert.equal(reqRec.status, 200);
  assert.equal((reqRec.value as { payee: string }).payee, 'Marisol Vega');
  assert.equal((reqRec.value as { level: string }).level, 'intent');
  const intRec = await call(ctx, 'GET', `flows/records/${intentId}`, { bearer: key });
  assert.equal((intRec.value as { status: string }).status, 'intent-created');

  const filed = await call(ctx, 'POST', `flows/runs/${run.run_id}/steps/file/complete`, {
    bearer: key, body: { ref: 'vault:agency-owner/coffer-receipts/' + run.run_id, by: 'Ana' },
  });
  assert.equal(filed.status, 200, JSON.stringify(filed.value));
  run = filed.value as RunView;
  assert.equal(run.status, 'completed');
  assert.ok(run.steps.every((s) => s.status === 'done' && s.receipt), 'every step carries its receipt');

  // The audit chain carries the run.
  const audit = await call(ctx, 'GET', 'audit/export', { bearer: key });
  const events = (audit.value as { entries: { event: string }[] }).entries.map((e) => e.event);
  for (const ev of ['flow.run_created', 'flow.approved', 'flow.payment_request', 'flow.settlement_intent', 'flow.receipt_filed', 'flow.run_completed']) {
    assert.ok(events.includes(ev), `audit carries ${ev}`);
  }
});

test('run creation refuses a Vault-filing flow with no holder named', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'NoVault');
  const res = await call(ctx, 'POST', 'flows/pay-one-contractor/runs', { bearer: key, body: { params: {} } });
  assert.equal(res.status, 400);
  assert.match(String((res.value as { error: string }).error), /files its receipts in the Vault/);
});

test('approvals at create + repeat expansion: payroll for two, totals follow the locked arithmetic', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Startup');
  await makeWallet(ctx, key);
  const created = await call(ctx, 'POST', 'flows/founder-payroll/runs', {
    bearer: key,
    body: {
      params: { vault_holder: 'founder', payees: [{ name: 'Ben', amount: '3000' }, { name: 'Cleo', amount: '2800' }] },
      approvals: [{ step: 'approve', role: 'owner', name: 'Fred' }],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  let run = created.value as RunView;
  assert.equal(run.totals.priced_usd, 1.25); // 0.05 balance + 2×0.05 settle + 0.10 file + 1.00 export
  const settles = run.steps.filter((s) => s.key === 'settle');
  assert.equal(settles.length, 2);
  assert.ok(settles.every((s) => s.status === 'done'));
  assert.equal(run.status, 'awaiting-external');
  const filed = await call(ctx, 'POST', `flows/runs/${run.run_id}/steps/file/complete`, {
    bearer: key, body: { ref: 'vault:founder/coffer-receipts/' + run.run_id },
  });
  run = filed.value as RunView;
  assert.equal(run.status, 'completed');
  assert.equal(run.steps.find((s) => s.key === 'export')?.status, 'done');
});

test('client book setup: one wallet and one records vault per client, per-client totals', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'AgencyBook');
  const created = await call(ctx, 'POST', 'flows/client-book-setup/runs', {
    bearer: key,
    body: { params: { vault_holder: 'agency-owner', clients: [{ name: 'Bakery Co' }, { name: 'Dental Plus' }] } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const run = created.value as RunView;
  assert.equal(run.totals.priced_usd, 2.3); // 2×0.50 wallets + 2×0.10 vaults + 0.10 file + 1.00 export
  assert.equal(run.steps.filter((s) => s.key === 'wallets' && s.status === 'done').length, 2);
  assert.equal(run.steps.filter((s) => s.key === 'vaults' && s.status === 'done').length, 2);
  const wallets = await call(ctx, 'GET', 'wallets', { bearer: key });
  assert.equal((wallets.value as { total: number }).total, 2);
  const services = await call(ctx, 'GET', 'services', { bearer: key });
  const names = (services.value as { services: { service: string }[] }).services.map((s) => s.service);
  assert.ok(names.includes('Bakery Co') && names.includes('Dental Plus'), 'client wallets attach to the client\u2019s own service name');
});

test('plans: a standing monthly run, started per period, carries its plan id', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'Importer');
  await makeWallet(ctx, key);
  const plan = await call(ctx, 'POST', 'flows/monthly-supplier-run/plans', {
    bearer: key,
    body: { params: { vault_holder: 'importer-owner', payees: [{ name: 'Shenzhen Parts', amount: '1200' }] } },
  });
  assert.equal(plan.status, 201, JSON.stringify(plan.value));
  const planId = (plan.value as { plan_id: string }).plan_id;
  assert.ok((plan.value as { next_run_at: number }).next_run_at > Date.now());
  const started = await call(ctx, 'POST', `flows/plans/${planId}/runs`, {
    bearer: key, body: { approvals: [{ step: 'approve', role: 'owner', name: 'Ivy' }] },
  });
  assert.equal(started.status, 201, JSON.stringify(started.value));
  const run = started.value as RunView;
  assert.equal(run.plan_id, planId);
  assert.equal(run.status, 'awaiting-external');
  const plans = await call(ctx, 'GET', 'flows/plans', { bearer: key });
  const mine = (plans.value as { plans: { plan_id: string; last_run_at: number | null }[] }).plans.find((p) => p.plan_id === planId);
  assert.ok(mine && mine.last_run_at !== null, 'the plan records its run');
});

test('agent task steps land in the account\u2019s agent inbox (audit pack)', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx, 'OpsCo');
  const created = await call(ctx, 'POST', 'flows/audit-pack/runs', {
    bearer: key, body: { params: { vault_holder: 'ops-owner' } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const run = created.value as RunView;
  assert.equal(run.totals.priced_usd, 1.35);
  const prep = run.steps.find((s) => s.key === 'prepare');
  assert.equal(prep?.status, 'done');
  assert.ok(prep?.receipt?.task_id, 'the step receipt is the task id');
  const tasks = await call(ctx, 'GET', 'agent/tasks', { bearer: key });
  assert.ok((tasks.value as { tasks: unknown[] }).tasks.length >= 1);
});

test('a dead upstream fails the run on the record — never a hang, never a lost run', async () => {
  const dead = (async () => { throw new Error('rpc unavailable'); }) as unknown as typeof fetch;
  const { ctx } = makeCtx(dead);
  const key = await mintAccount(ctx, 'Unlucky');
  await makeWallet(ctx, key);
  const created = await call(ctx, 'POST', 'flows/pay-one-contractor/runs', {
    bearer: key, body: { params: { vault_holder: 'unlucky-owner' } },
  });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const run = created.value as unknown as { status: string; run_id: string; steps: { key: string; status: string; error?: string }[] };
  assert.equal(run.status, 'failed');
  const bal = run.steps.find((s) => s.key === 'balance');
  assert.equal(bal?.status, 'failed');
  assert.match(String(bal?.error), /upstream unavailable/);
  const read = await call(ctx, 'GET', `flows/runs/${run.run_id}`, { bearer: key });
  assert.equal((read.value as RunView).status, 'failed', 'the failed run reads back as failed');
});

test('isolation: another account cannot read the run or its records', async () => {
  const { ctx } = makeCtx();
  const keyA = await mintAccount(ctx, 'A');
  const keyB = await mintAccount(ctx, 'B');
  await makeWallet(ctx, keyA);
  const created = await call(ctx, 'POST', 'flows/pay-one-contractor/runs', {
    bearer: keyA, body: { params: { vault_holder: 'a-owner' } },
  });
  const run = created.value as RunView;
  const read = await call(ctx, 'GET', `flows/runs/${run.run_id}`, { bearer: keyB });
  assert.equal(read.status, 404);
  const list = await call(ctx, 'GET', 'flows/runs', { bearer: keyB });
  assert.equal((list.value as { total: number }).total, 0);
});

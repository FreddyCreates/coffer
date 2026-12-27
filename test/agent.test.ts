// Coffer — the in-Coffer agent battery (Lane E, 2026-11-25). Runs
// the EXACT handler the Worker ships against real node:sqlite.
// Covers: the task inbox (submit/list/get, cross-account 404), the
// claim door (service key only), the task-token delegation
// primitive (token → task → account, nothing else), the execute
// allowlist + named refusals (trailed, no op performed), terminal
// writes, claim-lease reclaim, and the operator platform doors.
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
const AGENT = 'sk_agt_test-service-key-not-production';

function makeCtx(agentKey: string = AGENT): { ctx: HandlerContext; db: DatabaseSync } {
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
      fetchFn: fetch as typeof fetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
      agentKey,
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

async function signup(ctx: HandlerContext, name: string): Promise<{ account_id: string; api_key: string }> {
  const res = await call(ctx, 'POST', 'signup', { body: { name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { account_id: string; api_key: string };
}

async function submitTask(ctx: HandlerContext, apiKey: string, instruction: string): Promise<string> {
  const res = await call(ctx, 'POST', 'agent/tasks', { bearer: apiKey, body: { instruction } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { task_id: string }).task_id;
}

async function claim(ctx: HandlerContext): Promise<{ task_id: string; task_token: string } | null> {
  const res = await call(ctx, 'POST', 'agent/claim', { bearer: AGENT });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const task = (res.value as { task: { task_id: string; task_token: string } | null }).task;
  return task;
}

test('agent tasks: submit/list/get under the caller account only; strangers get 404', async () => {
  const { ctx } = makeCtx();
  const a = await signup(ctx, 'Alice');
  const b = await signup(ctx, 'Bob');

  const noKey = await call(ctx, 'POST', 'agent/tasks', { body: { instruction: 'list my wallets' } });
  assert.equal(noKey.status, 401);

  const taskId = await submitTask(ctx, a.api_key, 'list my wallets');
  assert.match(taskId, /^tsk_/);

  const listA = await call(ctx, 'GET', 'agent/tasks', { bearer: a.api_key });
  assert.equal(listA.status, 200);
  assert.equal((listA.value as { total: number }).total, 1);
  const listB = await call(ctx, 'GET', 'agent/tasks', { bearer: b.api_key });
  assert.equal((listB.value as { total: number }).total, 0, 'Bob must not see Alice\u2019s tasks');

  const getA = await call(ctx, 'GET', `agent/tasks/${taskId}`, { bearer: a.api_key });
  assert.equal(getA.status, 200);
  assert.equal((getA.value as { status: string }).status, 'queued');
  const getB = await call(ctx, 'GET', `agent/tasks/${taskId}`, { bearer: b.api_key });
  assert.equal(getB.status, 404, 'cross-account task read answers 404, never a hint');
});

test('agent claim: service key only; the raw token is shown once, at claim', async () => {
  const { ctx, db } = makeCtx();
  const a = await signup(ctx, 'Alice');
  const taskId = await submitTask(ctx, a.api_key, 'create a wallet called One');

  assert.equal((await call(ctx, 'POST', 'agent/claim', {})).status, 401);
  assert.equal((await call(ctx, 'POST', 'agent/claim', { bearer: 'sk_agt_wrong' })).status, 401);
  assert.equal((await call(ctx, 'POST', 'agent/claim', { bearer: a.api_key })).status, 401, 'an account key cannot claim');
  assert.equal((await call(ctx, 'POST', 'agent/claim', { bearer: OPERATOR })).status, 401, 'the operator key cannot claim either');

  const claimed = await claim(ctx);
  assert.ok(claimed);
  assert.equal(claimed.task_id, taskId);
  assert.match(claimed.task_token, /^tok_agt_/);

  const rows = db.prepare(`SELECT tokenHash FROM agent_tasks WHERE id = ?`).all(taskId) as { tokenHash: string }[];
  assert.ok(rows[0].tokenHash && rows[0].tokenHash !== claimed.task_token, 'only the token hash is stored');
  assert.ok(!JSON.stringify(rows).includes(claimed.task_token), 'the raw token is nowhere in storage');

  const second = await claim(ctx);
  assert.equal(second, null, 'a claimed task cannot be claimed twice');
});

test('agent execute: the token acts inside its own task\u2019s account — and nowhere else', async () => {
  const { ctx } = makeCtx();
  const a = await signup(ctx, 'Alice');
  const b = await signup(ctx, 'Bob');
  const taskA = await submitTask(ctx, a.api_key, 'create a wallet called Agent Test');
  const taskB = await submitTask(ctx, b.api_key, 'create a wallet called Bob Wallet');

  const claimA = await claim(ctx);
  assert.equal(claimA?.task_id, taskA, 'oldest queued task claims first');

  const exec = await call(ctx, 'POST', 'agent/execute', {
    bearer: claimA?.task_token,
    body: { op: 'create_wallet', params: { body: { type: 'operational', label: 'Agent Test' } } },
  });
  assert.equal(exec.status, 200, JSON.stringify(exec.value));
  const ev = exec.value as { ok: boolean; result: { id: string; address: string } };
  assert.equal(ev.ok, true);
  assert.match(ev.result.id, /^wal_/);
  assert.ok(ev.result.address.length >= 32);

  const walletsA = await call(ctx, 'GET', 'wallets', { bearer: a.api_key });
  assert.equal((walletsA.value as { total: number }).total, 1, 'the wallet landed in Alice\u2019s account');
  const walletsB = await call(ctx, 'GET', 'wallets', { bearer: b.api_key });
  assert.equal((walletsB.value as { total: number }).total, 0, 'nothing landed in Bob\u2019s account');

  // Alice's token cannot finish Bob's task, and Bob's token cannot
  // be used before Bob's task is even claimed.
  const cross = await call(ctx, 'POST', `agent/tasks/${taskB}/complete`, {
    bearer: claimA?.task_token, body: { result: 'done' },
  });
  assert.equal(cross.status, 401, 'a token completes only its own task');

  const view = await call(ctx, 'GET', `agent/tasks/${taskA}`, { bearer: a.api_key });
  const ops = (view.value as { ops: { op: string; ok: boolean; result_id?: string }[] }).ops;
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'create_wallet');
  assert.equal(ops[0].ok, true);
  assert.equal(ops[0].result_id, ev.result.id, 'the trail carries the created wallet id');

  // Completing with the token closes the task and kills the token.
  const done = await call(ctx, 'POST', `agent/tasks/${taskA}/complete`, {
    bearer: claimA?.task_token, body: { result: 'Created wallet Agent Test.', agent: { loop: 'kiln/full (step driver)', planner: 'grammar-v1' } },
  });
  assert.equal(done.status, 200);
  assert.equal((done.value as { status: string }).status, 'done');
  const after = await call(ctx, 'POST', 'agent/execute', {
    bearer: claimA?.task_token, body: { op: 'list_wallets', params: {} },
  });
  assert.equal(after.status, 401, 'a completed task\u2019s token is dead');
});

test('agent execute: forbidden ops are refused BY NAME, trailed, and perform nothing', async () => {
  const { ctx } = makeCtx();
  const a = await signup(ctx, 'Alice');
  const taskId = await submitTask(ctx, a.api_key, 'export my private key');
  const claimed = await claim(ctx);
  assert.equal(claimed?.task_id, taskId);

  const res = await call(ctx, 'POST', 'agent/execute', {
    bearer: claimed?.task_token, body: { op: 'export_wallet', params: { wallet_id: 'wal_whatever' } },
  });
  assert.equal(res.status, 403);
  const rv = res.value as { error: string; code?: string };
  assert.equal(rv.code, 'AGENT_OP_REFUSED');
  assert.match(rv.error, /owner-only/);
  assert.ok(!JSON.stringify(res.value).includes('secret'), 'no secret material in the refusal');

  const sign = await call(ctx, 'POST', 'agent/execute', {
    bearer: claimed?.task_token, body: { op: 'sign_transaction', params: {} },
  });
  assert.equal(sign.status, 403);
  assert.match((sign.value as { error: string }).error, /never signs/);

  const unknown = await call(ctx, 'POST', 'agent/execute', {
    bearer: claimed?.task_token, body: { op: 'teleport_funds', params: {} },
  });
  assert.equal(unknown.status, 403, 'an op outside the allowlist is refused, not improvised');

  const fake = await call(ctx, 'POST', 'agent/execute', {
    bearer: 'tok_agt_forged', body: { op: 'list_wallets', params: {} },
  });
  assert.equal(fake.status, 401);
  const acctKey = await call(ctx, 'POST', 'agent/execute', {
    bearer: a.api_key, body: { op: 'list_wallets', params: {} },
  });
  assert.equal(acctKey.status, 401, 'an account key is not a task token');

  const view = await call(ctx, 'GET', `agent/tasks/${taskId}`, { bearer: a.api_key });
  const ops = (view.value as { ops: { op: string; ok: boolean; refused?: boolean }[] }).ops;
  assert.equal(ops.length, 3, 'every refused attempt is in the trail');
  assert.ok(ops.every((o) => o.refused === true && o.ok === false));

  const refused = await call(ctx, 'POST', `agent/tasks/${taskId}/complete`, {
    bearer: claimed?.task_token, body: { refusal: 'key export is owner-only — refused by the Worker (AGENT_OP_REFUSED)' },
  });
  assert.equal((refused.value as { status: string }).status, 'refused');
  const final = await call(ctx, 'GET', `agent/tasks/${taskId}`, { bearer: a.api_key });
  assert.match((final.value as { refusal: string }).refusal, /owner-only/);
});

test('agent claim lease: an expired claim requeues and re-mints; the old token dies', async () => {
  const { ctx, db } = makeCtx();
  const a = await signup(ctx, 'Alice');
  const taskId = await submitTask(ctx, a.api_key, 'list my wallets');
  const first = await claim(ctx);
  assert.ok(first?.task_token);

  db.prepare(`UPDATE agent_tasks SET claimExpiresAt = 0 WHERE id = ?`).run(taskId);
  const second = await claim(ctx);
  assert.ok(second?.task_token);
  assert.notEqual(second.task_token, first.task_token, 'reclaim mints a fresh token');

  const stale = await call(ctx, 'POST', 'agent/execute', {
    bearer: first.task_token, body: { op: 'list_wallets', params: {} },
  });
  assert.equal(stale.status, 401, 'the expired claim\u2019s token no longer resolves');
  const fresh = await call(ctx, 'POST', 'agent/execute', {
    bearer: second.task_token, body: { op: 'list_wallets', params: {} },
  });
  assert.equal(fresh.status, 200);
  assert.equal((fresh.value as { ok: boolean }).ok, true);
});

test('agent platform tasks: operator-only creation, agent execution, operator-readable result', async () => {
  const { ctx } = makeCtx();
  const a = await signup(ctx, 'Alice');
  await submitTask(ctx, a.api_key, 'create a wallet called Seed'); // counts exist for the digest

  const byUser = await call(ctx, 'POST', 'agent/platform-tasks', { bearer: a.api_key, body: { job: 'fleet-digest' } });
  assert.equal(byUser.status, 401, 'an account key cannot create platform work');
  const badJob = await call(ctx, 'POST', 'agent/platform-tasks', { bearer: OPERATOR, body: { job: 'nonsense' } });
  assert.equal(badJob.status, 400);
  assert.match((badJob.value as { error: string }).error, /fleet-digest/);

  const created = await call(ctx, 'POST', 'agent/platform-tasks', { bearer: OPERATOR, body: { job: 'fleet-digest' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const platId = (created.value as { task_id: string }).task_id;

  // Drain Alice's user task first (oldest first), then the platform task claims.
  const c1 = await claim(ctx);
  assert.equal(c1?.task_id !== platId, true);
  await call(ctx, 'POST', `agent/tasks/${c1?.task_id}/complete`, { bearer: c1?.task_token, body: { result: 'seeded' } });
  const c2 = await claim(ctx);
  assert.equal(c2?.task_id, platId);

  const userOp = await call(ctx, 'POST', 'agent/execute', {
    bearer: c2?.task_token, body: { op: 'list_wallets', params: {} },
  });
  assert.equal(userOp.status, 403, 'user ops are not in the platform allowlist');

  const digest = await call(ctx, 'POST', 'agent/execute', {
    bearer: c2?.task_token, body: { op: 'admin_overview', params: {} },
  });
  assert.equal(digest.status, 200, JSON.stringify(digest.value));
  const dv = digest.value as { ok: boolean; result: { accounts: number } };
  assert.equal(dv.ok, true);
  assert.ok(dv.result.accounts >= 1, 'the digest carries real counts');

  const done = await call(ctx, 'POST', `agent/tasks/${platId}/complete`, {
    bearer: c2?.task_token, body: { result: { accounts: dv.result.accounts } },
  });
  assert.equal((done.value as { status: string }).status, 'done');

  const readBack = await call(ctx, 'GET', `agent/platform-tasks/${platId}`, { bearer: OPERATOR });
  assert.equal(readBack.status, 200);
  assert.equal(((readBack.value as { result: { accounts: number } }).result.accounts), dv.result.accounts);
  const readByUser = await call(ctx, 'GET', `agent/platform-tasks/${platId}`, { bearer: a.api_key });
  assert.equal(readByUser.status, 401, 'platform results are operator-readable only');
});

test('agent doors: an unconfigured service key answers 503, never open', async () => {
  const { ctx } = makeCtx('');
  const res = await call(ctx, 'POST', 'agent/claim', { bearer: AGENT });
  assert.equal(res.status, 503);
  assert.match((res.value as { error: string }).error, /not configured/);
});

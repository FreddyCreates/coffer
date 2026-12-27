// Coffer — the model gateway battery (Lane H, 2026-11-25). Runs
// the EXACT handler the Worker ships against real node:sqlite,
// with the upstream fetch stubbed at the ctx seam. Covers:
// account-key auth (401 without), the named 503 while OUR
// provider key is unstaged (never an open relay), the allowlist
// refusal by name, the streaming refusal by name, the happy path
// (forwarded under OUR key, completion passed through untouched,
// tokens + attribution recorded, the request counted), the
// monthly token cap, upstream-error passthrough, and the proof
// that prompt bodies are stored NOWHERE (metadata only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  MODEL_GATEWAY,
  type HandlerContext,
  type SqlExec,
  type ApiRequest,
} from '../src/handler.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';
const OR_KEY = 'sk-or-test-upstream-key-not-production';

interface UpstreamCall { url: string; body: Record<string, unknown>; auth: string | null }

function stubFetch(handler: (url: string) => { status: number; json: unknown }) {
  const calls: UpstreamCall[] = [];
  const fn = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, body, auth: headers.authorization ?? null });
    const r = handler(url);
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

function makeCtx(openRouterKey: string, fetchFn: typeof fetch): { ctx: HandlerContext; db: DatabaseSync } {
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
      agentKey: '',
      openRouterKey,
    },
    db,
  };
}

let ipCounter = 0;
async function call(ctx: HandlerContext, method: string, path: string, opts: { bearer?: string | null; body?: unknown } = {}) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: `10.2.0.${(ipCounter++ % 200) + 1}`,
    query: {},
  };
  return handleApi(ctx, req);
}

async function signup(ctx: HandlerContext, name: string): Promise<{ account_id: string; api_key: string }> {
  const res = await call(ctx, 'POST', 'signup', { body: { name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { account_id: string; api_key: string };
}

const COMPLETION = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  model: 'openai/gpt-4o-mini',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Made a payroll vault and a disbursements wallet.' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
};

test('models gateway: the door is account-key only — 401 without one, 401 for the operator key', async () => {
  const { fn } = stubFetch(() => ({ status: 200, json: COMPLETION }));
  const { ctx } = makeCtx(OR_KEY, fn);
  const body = { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal((await call(ctx, 'POST', 'models/chat/completions', { body })).status, 401);
  assert.equal((await call(ctx, 'POST', 'models/chat/completions', { bearer: OPERATOR, body })).status, 401);
  assert.equal((await call(ctx, 'POST', 'models/chat/completions', { bearer: 'sk_wal_forged', body })).status, 401);
  assert.equal((await call(ctx, 'GET', 'models', {})).status, 401, 'the model list is account-key only too');
});

test('models gateway: unconfigured answers the named 503 and forwards nothing', async () => {
  const { fn, calls } = stubFetch(() => ({ status: 200, json: COMPLETION }));
  const { ctx } = makeCtx('', fn);
  const a = await signup(ctx, 'Alice');
  const res = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key,
    body: { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 503);
  const v = res.value as { error: string; code?: string };
  assert.equal(v.error, 'model gateway not configured');
  assert.equal(v.code, 'MODEL_GATEWAY_NOT_CONFIGURED');
  assert.equal(calls.length, 0, 'an unconfigured door forwards nothing — never an open relay');
});

test('models gateway: off-allowlist and streaming requests are refused BY NAME, nothing forwarded', async () => {
  const { fn, calls } = stubFetch(() => ({ status: 200, json: COMPLETION }));
  const { ctx } = makeCtx(OR_KEY, fn);
  const a = await signup(ctx, 'Alice');

  const off = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key,
    body: { model: 'openai/gpt-5-ultra', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(off.status, 400);
  const ov = off.value as { error: string; code?: string };
  assert.equal(ov.code, 'MODEL_NOT_ALLOWED');
  assert.match(ov.error, /gpt-5-ultra/);
  assert.match(ov.error, /not available through Coffer/);
  for (const id of MODEL_GATEWAY.allowlist) assert.ok(ov.error.includes(id), 'the refusal names the available models');

  const stream = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key,
    body: { model: 'openai/gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(stream.status, 400);
  assert.equal((stream.value as { code?: string }).code, 'MODEL_STREAMING_UNSUPPORTED');

  const malformed = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key, body: { model: 'openai/gpt-4o-mini' },
  });
  assert.equal(malformed.status, 400, 'a completion needs messages');

  assert.equal(calls.length, 0, 'refusals never reach the provider');
});

test('models gateway: happy path — forwarded under OUR key, passed through, metered, metadata only', async () => {
  const { fn, calls } = stubFetch(() => ({ status: 200, json: COMPLETION }));
  const { ctx, db } = makeCtx(OR_KEY, fn);
  const a = await signup(ctx, 'Alice');
  const SENTINEL = 'SENTINEL-PROMPT-BODY-9f3c';

  const res = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key,
    body: {
      model: 'openai/gpt-4o-mini',
      messages: [{ role: 'user', content: SENTINEL }],
      user: 'coffer-agent',
    },
  });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  assert.deepEqual(res.value, COMPLETION, 'the completion passes through untouched');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(calls[0].auth, `Bearer ${OR_KEY}`, 'the upstream sees OUR key — the caller\u2019s key never leaves Coffer');
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.model, 'openai/gpt-4o-mini');

  assert.equal(res.headers?.['x-coffer-model'], 'openai/gpt-4o-mini');
  assert.equal(res.headers?.['x-coffer-tokens-used'], '165');
  assert.equal(res.headers?.['x-coffer-tokens-cap'], String(MODEL_GATEWAY.monthlyTokenCapPerAccount));
  assert.equal(res.headers?.['x-coffer-tokens-remaining'], String(MODEL_GATEWAY.monthlyTokenCapPerAccount - 165));

  const rows = db.prepare(`SELECT * FROM model_usage WHERE accountId = ?`).all(a.account_id) as Record<string, unknown>[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].model, 'openai/gpt-4o-mini');
  assert.equal(rows[0].attribution, 'coffer-agent', 'attribution rides the standard `user` field');
  assert.equal(rows[0].promptTokens, 120);
  assert.equal(rows[0].completionTokens, 45);
  assert.equal(rows[0].totalTokens, 165);

  // Metadata only: the prompt body is in NO table and NO audit row.
  const muDump = JSON.stringify(db.prepare(`SELECT * FROM model_usage`).all());
  const auditDump = JSON.stringify(db.prepare(`SELECT * FROM audit`).all());
  assert.ok(!muDump.includes(SENTINEL), 'the prompt body is not in model_usage');
  assert.ok(!auditDump.includes(SENTINEL), 'the prompt body is not in the audit chain');
  assert.ok(auditDump.includes('model.chat_completion'), 'the audit chain carries the call as metadata');

  // Metering: the call counted against the monthly request
  // allotment like any other request, and the token totals read
  // back on the usage door.
  const usage = await call(ctx, 'GET', 'usage', { bearer: a.api_key });
  assert.equal(usage.status, 200);
  const uv = usage.value as { requests: number; models: { calls: number; total_tokens: number; monthly_token_cap: number } };
  assert.ok(uv.requests >= 1, 'the gateway call counted as a request');
  assert.equal(uv.models.calls, 1);
  assert.equal(uv.models.total_tokens, 165);
  assert.equal(uv.models.monthly_token_cap, MODEL_GATEWAY.monthlyTokenCapPerAccount);
});

test('models gateway: the monthly token cap refuses 429 by name and forwards nothing', async () => {
  const { fn, calls } = stubFetch(() => ({ status: 200, json: COMPLETION }));
  const { ctx, db } = makeCtx(OR_KEY, fn);
  const a = await signup(ctx, 'Alice');
  const d = new Date();
  const period = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  db.prepare(
    `INSERT INTO model_usage(accountId, period, model, attribution, promptTokens, completionTokens, totalTokens, ts) VALUES(?, ?, ?, NULL, ?, 0, ?, ?)`,
  ).run(a.account_id, period, 'openai/gpt-4o', MODEL_GATEWAY.monthlyTokenCapPerAccount, MODEL_GATEWAY.monthlyTokenCapPerAccount, Date.now());

  const res = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key,
    body: { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 429);
  const v = res.value as { error: string; code?: string };
  assert.equal(v.code, 'MODEL_TOKEN_CAP');
  assert.match(v.error, /token cap reached/);
  assert.equal(calls.length, 0, 'a capped account never reaches the provider');

  // The cap is per-account: Bob is untouched by Alice's cap.
  const b = await signup(ctx, 'Bob');
  const ok = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: b.api_key,
    body: { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(ok.status, 200);
});

test('models gateway: an upstream error passes through with its own status', async () => {
  const { fn } = stubFetch(() => ({ status: 429, json: { error: { message: 'provider rate limited', code: 429 } } }));
  const { ctx } = makeCtx(OR_KEY, fn);
  const a = await signup(ctx, 'Alice');
  const res = await call(ctx, 'POST', 'models/chat/completions', {
    bearer: a.api_key,
    body: { model: 'deepseek/deepseek-chat', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 429);
  assert.equal((res.value as { error: { message: string } }).error.message, 'provider rate limited');
});

test('models gateway: GET /v1/models lists exactly the allowlist', async () => {
  const { fn } = stubFetch(() => ({ status: 200, json: COMPLETION }));
  const { ctx } = makeCtx(OR_KEY, fn);
  const a = await signup(ctx, 'Alice');
  const res = await call(ctx, 'GET', 'models', { bearer: a.api_key });
  assert.equal(res.status, 200);
  const v = res.value as { object: string; data: { id: string }[]; monthly_token_cap: number; streaming: boolean };
  assert.equal(v.object, 'list');
  assert.deepEqual(v.data.map((m) => m.id), [...MODEL_GATEWAY.allowlist]);
  assert.equal(v.monthly_token_cap, MODEL_GATEWAY.monthlyTokenCapPerAccount);
  assert.equal(v.streaming, false);
});

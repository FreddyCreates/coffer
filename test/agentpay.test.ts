// Agent-pay (x402) door: the pay-per-request door for outside
// agents. Terms name price / network / destination when the door
// is configured and answer not_live (missing pieces named) until
// then; a request without proof answers 402 with the x402
// requirement; a settled proof serves exactly once and lands a
// witnessed receipt; a replayed proof is refused with no second
// settle and no second serve; the daily cap refuses BEFORE any
// payment moves; a facilitator-invalid proof answers 402 and
// records nothing. The facilitator is a local mock — no real
// funds, no real facilitator accounts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  handleApi,
  initSchema,
  type ApiRequest,
  type HandlerContext,
} from '../src/handler.js';

const OPERATOR = 'test-operator-token';
const FACILITATOR_URL = 'https://facilitator.test';
const PAYTO = '0x2222222222222222222222222222222222222222';
const ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const NETWORK = 'base';
const PRICE = '5000';
const BAD_NONCE = '0xbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbadbad0';

const facilitator = { verifyCalls: 0, settleCalls: 0 };

function jsonRes(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

const stubFetch = (async (input: unknown, init?: { body?: unknown }) => {
  const url = String(input);
  if (url.startsWith(FACILITATOR_URL)) {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      paymentPayload?: { payload?: { authorization?: { nonce?: string; from?: string } } };
    };
    const nonce = body.paymentPayload?.payload?.authorization?.nonce ?? '';
    if (url.endsWith('/verify')) {
      facilitator.verifyCalls += 1;
      if (nonce === BAD_NONCE) return jsonRes(200, { isValid: false, invalidReason: 'invalid_signature' });
      return jsonRes(200, { isValid: true, payer: body.paymentPayload?.payload?.authorization?.from ?? null });
    }
    if (url.endsWith('/settle')) {
      facilitator.settleCalls += 1;
      return jsonRes(200, {
        success: true, transaction: '0xSETTLED', network: NETWORK,
        payer: body.paymentPayload?.payload?.authorization?.from ?? null,
        screening: { result: 'clear', provider: 'mock-facilitator' },
      });
    }
    return jsonRes(404, { error: 'unknown facilitator door' });
  }
  return jsonRes(404, { error: 'unstubbed fetch', url });
}) as unknown as typeof fetch;

function makeCtx(extra: Partial<HandlerContext> = {}): { ctx: HandlerContext; db: DatabaseSync } {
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
    sql, masterSecret: 'agentpay-test-master', operatorKey: OPERATOR,
    fetchFn: stubFetch, dekCache: new Map(), purseSecret: '', relayUrl: 'https://relay.test',
    ...extra,
  };
  return { ctx, db };
}

function configuredCtx(extra: Partial<HandlerContext> = {}): { ctx: HandlerContext; db: DatabaseSync } {
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  return makeCtx({
    agentPayFacilitatorUrl: FACILITATOR_URL,
    agentPayFacilitatorAuth: 'Bearer test-facilitator-credential',
    agentPayFacilitatorLabel: 'Mock Facilitator',
    agentPayTo: PAYTO,
    agentPayPriceRaw: PRICE,
    agentPayAsset: ASSET,
    agentPayNetwork: NETWORK,
    ...extra,
  });
}

async function call(ctx: HandlerContext, method: string, path: string, opts: { body?: unknown; bearer?: string | null; query?: Record<string, string>; payment?: string | null } = {}) {
  const req: ApiRequest = {
    method, segments: path.split('/').filter(Boolean),
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? OPERATOR : opts.bearer,
    ip: '203.0.113.10', query: opts.query ?? {}, idempotencyKey: null,
    paymentHeader: opts.payment ?? null,
  };
  return handleApi(ctx, req);
}

async function mintAccount(ctx: HandlerContext, name = 'Agent Pay Test'): Promise<string> {
  const res = await call(ctx, 'POST', 'keys', { body: { account: name } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

function evmPayment(nonce: string): string {
  const payload = {
    x402Version: 1, scheme: 'exact', network: NETWORK,
    payload: {
      signature: `0x${'ab'.repeat(65)}`,
      authorization: {
        from: '0x1111111111111111111111111111111111111111', to: PAYTO, value: PRICE,
        validAfter: '0', validBefore: '9999999999', nonce,
      },
    },
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

let nonceCounter = 0;
function freshNonce(): string {
  nonceCounter += 1;
  return `0x${nonceCounter.toString(16).padStart(64, '0')}`;
}

const INNER = { method: 'GET', path: '/v1/account' };

test('agentpay: terms answer not_live with the missing pieces named until configured', async () => {
  const { ctx } = makeCtx();
  const res = await call(ctx, 'GET', 'agent-pay/terms', { bearer: null });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as { status: string; live: boolean; missing: string[]; live_charging: boolean; ap2: string };
  assert.equal(v.status, 'not_live');
  assert.equal(v.live, false);
  assert.equal(v.live_charging, false);
  assert.equal(v.missing.length, 5);
  assert.ok(v.missing.some((m) => m.includes('facilitator')));
  assert.ok(v.missing.some((m) => m.includes('receiving wallet')));
  assert.ok(v.missing.some((m) => m.includes('price')));
  assert.ok(v.ap2.includes('pre-1.0 design language'));
  assert.ok(v.ap2.includes('not a live rail'));
});

test('agentpay: terms name price, network and destination when configured', async () => {
  const { ctx } = configuredCtx();
  const res = await call(ctx, 'GET', 'agent-pay/terms', { bearer: null });
  assert.equal(res.status, 200, JSON.stringify(res.value));
  const v = res.value as {
    status: string; live: boolean; pay_to: string; facilitator: string;
    supported_networks: string[]; per_account_daily_cap: number; daily_cap_source: string;
    accepts: { maxAmountRequired: string; network: string; payTo: string; asset: string }[];
    price: { amount_raw: string; asset: string; network: string };
  };
  assert.equal(v.status, 'live');
  assert.equal(v.live, true);
  assert.equal(v.pay_to, PAYTO);
  assert.equal(v.facilitator, 'Mock Facilitator');
  assert.deepEqual(v.supported_networks, [NETWORK]);
  assert.equal(v.price.amount_raw, PRICE);
  assert.equal(v.price.asset, ASSET);
  assert.equal(v.price.network, NETWORK);
  assert.equal(v.accepts[0].maxAmountRequired, PRICE);
  assert.equal(v.accepts[0].network, NETWORK);
  assert.equal(v.accepts[0].payTo, PAYTO);
  assert.equal(v.accepts[0].asset, ASSET);
  assert.equal(v.per_account_daily_cap, 100);
  assert.ok(v.daily_cap_source.includes('built-in default'));
});

test('agentpay: unconfigured door refuses the paid request by name', async () => {
  const { ctx } = makeCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER });
  assert.equal(res.status, 503, JSON.stringify(res.value));
  assert.equal((res.value as { code: string }).code, 'AGENTPAY_NOT_CONFIGURED');
});

test('agentpay: the paid door requires an account key', async () => {
  const { ctx } = configuredCtx();
  const res = await call(ctx, 'POST', 'agent-pay/requests', { bearer: null, body: INNER });
  assert.equal(res.status, 401, JSON.stringify(res.value));
});

test('agentpay: no proof answers 402 with the requirement naming price, network, destination', async () => {
  const { ctx } = configuredCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER });
  assert.equal(res.status, 402, JSON.stringify(res.value));
  const v = res.value as { x402Version: number; code: string; accepts: { maxAmountRequired: string; network: string; payTo: string; asset: string }[] };
  assert.equal(v.x402Version, 1);
  assert.equal(v.code, 'PAYMENT_REQUIRED');
  assert.equal(v.accepts[0].maxAmountRequired, PRICE);
  assert.equal(v.accepts[0].network, NETWORK);
  assert.equal(v.accepts[0].payTo, PAYTO);
  assert.equal(v.accepts[0].asset, ASSET);
  assert.equal(facilitator.verifyCalls, 0);
  assert.equal(facilitator.settleCalls, 0);
});

test('agentpay: settled proof serves exactly once and lands a complete witnessed receipt', async () => {
  const { ctx, db } = configuredCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: evmPayment(freshNonce()) });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  const v = res.value as {
    receipt: {
      id: string; proof_id: string; amount_raw: string; asset: string; network: string;
      pay_to: string; facilitator: string;
      facilitator_result: { settle: { success: boolean; transaction: string } };
      screening: { result: string } | null;
      request: { method: string; path: string }; served_status: number; audit_ref: string;
    };
    served: { status: number; body: { account_id: string } };
  };
  assert.equal(v.receipt.amount_raw, PRICE);
  assert.equal(v.receipt.asset, ASSET);
  assert.equal(v.receipt.network, NETWORK);
  assert.equal(v.receipt.pay_to, PAYTO);
  assert.equal(v.receipt.facilitator, 'Mock Facilitator');
  assert.equal(v.receipt.facilitator_result.settle.success, true);
  assert.equal(v.receipt.facilitator_result.settle.transaction, '0xSETTLED');
  assert.equal(v.receipt.screening?.result, 'clear');
  assert.deepEqual(v.receipt.request, { method: 'GET', path: '/v1/account' });
  assert.equal(v.receipt.served_status, 200);
  assert.equal(v.served.status, 200);
  assert.ok(v.receipt.audit_ref.length >= 64);
  assert.equal(facilitator.verifyCalls, 1);
  assert.equal(facilitator.settleCalls, 1);
  // The audit chain carries the serve, and the receipt's audit
  // reference is that entry's hash.
  const audit = db.prepare(`SELECT hash FROM audit WHERE event = 'agentpay.served'`).all() as unknown as { hash: string }[];
  assert.equal(audit.length, 1);
  assert.equal(audit[0].hash, v.receipt.audit_ref);
  // The receipt reads back through the receipts doors.
  const list = await call(ctx, 'GET', 'agent-pay/receipts', { bearer: key });
  assert.equal(list.status, 200, JSON.stringify(list.value));
  assert.equal((list.value as { receipts: { id: string }[] }).receipts.length, 1);
  const one = await call(ctx, 'GET', `agent-pay/receipts/${v.receipt.id}`, { bearer: key });
  assert.equal(one.status, 200, JSON.stringify(one.value));
  assert.equal((one.value as { receipt: { id: string } }).receipt.id, v.receipt.id);
});

test('agentpay: replayed proof is refused — no second settle, no second serve', async () => {
  const { ctx, db } = configuredCtx();
  const key = await mintAccount(ctx);
  const header = evmPayment(freshNonce());
  const first = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: header });
  assert.equal(first.status, 201, JSON.stringify(first.value));
  const accountId = (first.value as { served: { body: { account_id: string } } }).served.body.account_id;
  const usageAfterServe = (db.prepare(`SELECT count FROM usage WHERE accountId = ?`).all(accountId) as unknown as { count: number }[])[0].count;
  const replay = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: header });
  assert.equal(replay.status, 409, JSON.stringify(replay.value));
  assert.equal((replay.value as { code: string }).code, 'PAYMENT_PROOF_SPENT');
  assert.equal(facilitator.settleCalls, 1);
  assert.equal(facilitator.verifyCalls, 1);
  const receipts = (db.prepare(`SELECT COUNT(*) AS c FROM agent_pay_receipts`).all() as unknown as { c: number }[])[0];
  assert.equal(receipts.c, 1);
  // The replay attempt itself is one metered API request; the
  // served inner request did NOT run again (that would be +2).
  const usageAfterReplay = (db.prepare(`SELECT count FROM usage WHERE accountId = ?`).all(accountId) as unknown as { count: number }[])[0].count;
  assert.equal(usageAfterReplay, usageAfterServe + 1);
});

test('agentpay: facilitator-invalid proof answers 402 and records nothing', async () => {
  const { ctx, db } = configuredCtx();
  const key = await mintAccount(ctx);
  const res = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: evmPayment(BAD_NONCE) });
  assert.equal(res.status, 402, JSON.stringify(res.value));
  const v = res.value as { code: string; invalid_reason: string };
  assert.equal(v.code, 'PAYMENT_INVALID');
  assert.equal(v.invalid_reason, 'invalid_signature');
  assert.equal(facilitator.verifyCalls, 1);
  assert.equal(facilitator.settleCalls, 0);
  const receipts = (db.prepare(`SELECT COUNT(*) AS c FROM agent_pay_receipts`).all() as unknown as { c: number }[])[0];
  assert.equal(receipts.c, 0);
  const served = (db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE event = 'agentpay.served'`).all() as unknown as { c: number }[])[0];
  assert.equal(served.c, 0);
});

test('agentpay: over the daily cap refuses with a plain reason before any payment moves', async () => {
  const { ctx, db } = configuredCtx({ agentPayDailyCap: 1 });
  const key = await mintAccount(ctx);
  const first = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: evmPayment(freshNonce()) });
  assert.equal(first.status, 201, JSON.stringify(first.value));
  const second = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: evmPayment(freshNonce()) });
  assert.equal(second.status, 403, JSON.stringify(second.value));
  const v = second.value as { code: string; error: string };
  assert.equal(v.code, 'AGENTPAY_DAILY_CAP');
  assert.ok(v.error.includes('daily agent-pay cap reached'));
  // The second payment was never verified or settled.
  assert.equal(facilitator.verifyCalls, 1);
  assert.equal(facilitator.settleCalls, 1);
  const refused = (db.prepare(`SELECT COUNT(*) AS c FROM audit WHERE event = 'agentpay.refused'`).all() as unknown as { c: number }[])[0];
  assert.equal(refused.c, 1);
});

test('agentpay: denied inner paths refuse before payment — no recursion, no operator doors', async () => {
  const { ctx } = configuredCtx();
  const key = await mintAccount(ctx);
  for (const path of ['/v1/agent-pay/requests', '/v1/admin/overview', '/v1/keys', '/v1/signup', '/v1/mcp']) {
    const res = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: { method: 'GET', path }, payment: evmPayment(freshNonce()) });
    assert.equal(res.status, 403, `${path}: ${JSON.stringify(res.value)}`);
    assert.equal((res.value as { code: string }).code, 'AGENTPAY_INNER_PATH_DENIED');
  }
  assert.equal(facilitator.verifyCalls, 0);
  assert.equal(facilitator.settleCalls, 0);
});

test('agentpay: receipts are per-account — a foreign id answers 404', async () => {
  const { ctx } = configuredCtx();
  const keyA = await mintAccount(ctx, 'Account A');
  const keyB = await mintAccount(ctx, 'Account B');
  const served = await call(ctx, 'POST', 'agent-pay/requests', { bearer: keyA, body: INNER, payment: evmPayment(freshNonce()) });
  assert.equal(served.status, 201, JSON.stringify(served.value));
  const receiptId = (served.value as { receipt: { id: string } }).receipt.id;
  const foreign = await call(ctx, 'GET', `agent-pay/receipts/${receiptId}`, { bearer: keyB });
  assert.equal(foreign.status, 404, JSON.stringify(foreign.value));
  const listB = await call(ctx, 'GET', 'agent-pay/receipts', { bearer: keyB });
  assert.equal((listB.value as { receipts: unknown[] }).receipts.length, 0);
});

test('agentpay: a Solana transaction proof spends by its hash and cannot replay', async () => {
  facilitator.verifyCalls = 0;
  facilitator.settleCalls = 0;
  const { ctx } = makeCtx({
    agentPayFacilitatorUrl: FACILITATOR_URL,
    agentPayFacilitatorLabel: 'Mock Facilitator',
    agentPayTo: 'CofferPayTo1111111111111111111111111111111111',
    agentPayPriceRaw: '5000',
    agentPayAsset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    agentPayNetwork: 'solana',
  });
  const key = await mintAccount(ctx);
  // The mock facilitator judges EVM-shaped payloads; for the
  // Solana shape it still answers valid (nonce absent → not the
  // bad nonce), which is all this leg needs: the proof identity
  // under test is Coffer's own derivation.
  const payload = {
    x402Version: 1, scheme: 'exact', network: 'solana',
    payload: { transaction: 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=' },
  };
  const header = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const first = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: header });
  assert.equal(first.status, 201, JSON.stringify(first.value));
  const v = first.value as { receipt: { proof_id: string; network: string } };
  assert.equal(v.receipt.network, 'solana');
  assert.ok(v.receipt.proof_id.startsWith('sol:solana:'));
  const replay = await call(ctx, 'POST', 'agent-pay/requests', { bearer: key, body: INNER, payment: header });
  assert.equal(replay.status, 409, JSON.stringify(replay.value));
  assert.equal((replay.value as { code: string }).code, 'PAYMENT_PROOF_SPENT');
});

test('agentpay: discovery carries the agent_payments block with the AP2 label', async () => {
  const { ctx } = configuredCtx();
  const res = await call(ctx, 'GET', '.well-known/coffer.json', { bearer: null });
  assert.equal(res.status, 200, JSON.stringify(res.value).slice(0, 200));
  const v = res.value as { agent_payments: { ap2: string; live_charging: boolean; terms: string } };
  assert.ok(v.agent_payments, 'agent_payments block present');
  assert.ok(v.agent_payments.ap2.includes('pre-1.0 design language'));
  assert.ok(v.agent_payments.ap2.includes('not a live rail'));
  assert.equal(v.agent_payments.live_charging, false);
  assert.ok(v.agent_payments.terms.includes('/v1/agent-pay/terms'));
});

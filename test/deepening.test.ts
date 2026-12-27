// Coffer — deepening battery (2026-11-27). Pins the pass that took
// the wallet identity model account-wide: purpose on vaults, HD
// families, sandboxes, sandbox instances and compute instances (with
// PATCH doors and ?q=/?purpose= find), bulk wallet identity edits,
// per-object audit trails (vault + family + paged wallet), the
// one-call account export + wallets CSV, overview purpose/family
// groupings, the HD family card, the 1,000-wallet cap, and MCP
// parity at 49 tools.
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
import { base58Encode } from '../src/crypto.js';

const MASTER = 'test-master-secret-not-production';
const OPERATOR = 'test-operator-key-not-production';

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
      fetchFn: fetch as typeof fetch,
      dekCache: new Map(),
      purseSecret: '',
      relayUrl: 'https://relay.test',
    },
    db,
  };
}

async function call(
  ctx: HandlerContext,
  method: string,
  path: string,
  opts: { bearer?: string | null; body?: unknown; ip?: string; query?: Record<string, string> } = {},
) {
  const segments = path.split('/').filter((s) => s !== '');
  const req: ApiRequest = {
    method,
    segments,
    body: opts.body ?? null,
    bearer: opts.bearer === undefined ? null : opts.bearer,
    ip: opts.ip ?? '203.0.113.10',
    query: opts.query ?? {},
    idempotencyKey: null,
  };
  return handleApi(ctx, req);
}

async function signup(ctx: HandlerContext, ip: string) {
  const res = await call(ctx, 'POST', 'signup', { body: { name: 'Deepening Agent' }, ip });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return res.value as { account_id: string; api_key: string };
}

async function testKey(ctx: HandlerContext, master: string): Promise<string> {
  const res = await call(ctx, 'POST', 'api-keys', { bearer: master, body: { kind: 'secret', mode: 'test', name: 'test key' } });
  assert.equal(res.status, 201, JSON.stringify(res.value));
  return (res.value as { api_key: string }).api_key;
}

function watchAddress(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base58Encode(bytes);
}

test('vaults: purpose at create, PATCH identity, find, item notes, per-vault audit', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.31');
  const created = await call(ctx, 'POST', 'vaults', { bearer: v.api_key, body: { name: 'Keeper', purpose: 'holds the deploy keys' } });
  assert.equal(created.status, 201, JSON.stringify(created.value));
  const vault = created.value as { id: string; name: string; purpose?: string };
  assert.equal(vault.purpose, 'holds the deploy keys');

  const patched = await call(ctx, 'PATCH', `vaults/${vault.id}`, { bearer: v.api_key, body: { name: 'Keeper 2', purpose: 'holds the program keys' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  assert.equal((patched.value as { name: string; purpose?: string }).purpose, 'holds the program keys');

  const cleared = await call(ctx, 'PATCH', `vaults/${vault.id}`, { bearer: v.api_key, body: { purpose: '' } });
  assert.equal(cleared.status, 200);
  assert.equal((cleared.value as { purpose?: string }).purpose, undefined);

  const byQ = await call(ctx, 'GET', 'vaults', { bearer: v.api_key, query: { q: 'Keeper 2' } });
  assert.equal(((byQ.value as { vaults: unknown[] }).vaults).length, 1);
  const byPurpose = await call(ctx, 'GET', 'vaults', { bearer: v.api_key, query: { purpose: 'program keys' } });
  assert.equal(((byPurpose.value as { vaults: unknown[] }).vaults).length, 0, 'cleared purpose no longer matches');

  // Item notes: unsealed metadata rides the listing; absent note on
  // update keeps the old one.
  const put1 = await call(ctx, 'PUT', `vaults/${vault.id}/items/api-key`, { bearer: v.api_key, body: { value: 'sk-secret', note: 'rotates monthly' } });
  assert.equal(put1.status, 200, JSON.stringify(put1.value));
  assert.equal((put1.value as { note?: string }).note, 'rotates monthly');
  const put2 = await call(ctx, 'PUT', `vaults/${vault.id}/items/api-key`, { bearer: v.api_key, body: { value: 'sk-secret-2' } });
  assert.equal((put2.value as { note?: string }).note, 'rotates monthly', 'absent note keeps the existing note');
  const items = await call(ctx, 'GET', `vaults/${vault.id}/items`, { bearer: v.api_key });
  const item = (items.value as { items: { name: string; note?: string }[] }).items.find((i) => i.name === 'api-key');
  assert.equal(item?.note, 'rotates monthly');

  const audit = await call(ctx, 'GET', `vaults/${vault.id}/audit`, { bearer: v.api_key });
  assert.equal(audit.status, 200, JSON.stringify(audit.value));
  const trail = (audit.value as { trail: { event: string }[]; total: number }).trail;
  const events = trail.map((e) => e.event);
  assert.ok(events.includes('vault.created'), JSON.stringify(events));
  assert.ok(events.includes('vault.updated'), JSON.stringify(events));
  assert.ok(events.includes('vault.item_put'), JSON.stringify(events));
  assert.ok(events.every((e) => e.startsWith('vault.')), 'the vault trail is the vault\'s own story only');
});

test('hd families: purpose, PATCH, find, family audit unions child events, family card', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.32');
  const fam = await call(ctx, 'POST', 'hd-families', { bearer: v.api_key, body: { label: 'Senda ops', purpose: 'program deploy wallets' } });
  assert.equal(fam.status, 201, JSON.stringify(fam.value));
  const family = fam.value as { id: string; label: string; purpose?: string };
  assert.equal(family.purpose, 'program deploy wallets');

  const patched = await call(ctx, 'PATCH', `hd-families/${family.id}`, { bearer: v.api_key, body: { purpose: 'treasury children' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  assert.equal((patched.value as { purpose?: string }).purpose, 'treasury children');

  const found = await call(ctx, 'GET', 'hd-families', { bearer: v.api_key, query: { q: 'treasury' } });
  assert.equal(((found.value as { families: unknown[] }).families).length, 1);

  const child = await call(ctx, 'POST', `hd-families/${family.id}/children`, { bearer: v.api_key, body: { label: 'child one', purpose: 'deploy signer' } });
  assert.equal(child.status, 201, JSON.stringify(child.value));
  const childWallet = child.value as { id: string; purpose?: string };
  assert.equal(childWallet.purpose, 'deploy signer');

  const audit = await call(ctx, 'GET', `hd-families/${family.id}/audit`, { bearer: v.api_key });
  assert.equal(audit.status, 200, JSON.stringify(audit.value));
  const a = audit.value as { trail: { event: string; wallet_id: string | null }[]; children: string[] };
  assert.deepEqual(a.children, [childWallet.id]);
  assert.ok(a.trail.some((e) => e.event === 'hd.family_created'), 'family events ride the trail');
  assert.ok(a.trail.some((e) => e.wallet_id === childWallet.id), 'child wallet events ride the same trail, labeled');

  // Family card: live key renders, test key gets the guided 404.
  const card = await call(ctx, 'GET', `cards/family/${family.id}.png`, { bearer: v.api_key });
  assert.equal(card.status, 200, JSON.stringify(card.value).slice(0, 200));
  assert.ok(card.rawBody && card.rawBody.length > 1000, 'a real PNG rides the door');
  assert.equal((card.value as { card: string }).card, 'family');
  const tk = await testKey(ctx, v.api_key);
  const testCard = await call(ctx, 'GET', `cards/family/${family.id}.png`, { bearer: tk });
  assert.equal(testCard.status, 404);
});

test('sandboxes + instances: purpose everywhere, PATCH doors, paged lists', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.33');
  const tk = await testKey(ctx, v.api_key);
  const sb = await call(ctx, 'POST', 'sandbox/sandboxes', { bearer: tk, body: { name: 'staging', purpose: 'pre-prod twins' } });
  assert.equal(sb.status, 201, JSON.stringify(sb.value));
  const sandbox = (sb.value as { sandbox: { id: string; purpose?: string } }).sandbox;
  assert.equal(sandbox.purpose, 'pre-prod twins');

  const patched = await call(ctx, 'PATCH', `sandbox/sandboxes/${sandbox.id}`, { bearer: tk, body: { purpose: 'release rehearsal' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  assert.equal((patched.value as { sandbox: { purpose?: string } }).sandbox.purpose, 'release rehearsal');

  const inst = await call(ctx, 'POST', `sandbox/sandboxes/${sandbox.id}/instances`, { bearer: tk, body: { service: 'ledger', name: 'ledger twin', purpose: 'books rehearsal' } });
  assert.equal(inst.status, 201, JSON.stringify(inst.value));
  const instance = (inst.value as { instance: { id: string; purpose?: string } }).instance;
  assert.equal(instance.purpose, 'books rehearsal');

  const instPatched = await call(ctx, 'PATCH', `sandbox/sandboxes/${sandbox.id}/instances/${instance.id}`, { bearer: tk, body: { name: 'ledger twin 2' } });
  assert.equal(instPatched.status, 200, JSON.stringify(instPatched.value));
  assert.equal((instPatched.value as { instance: { name: string; purpose?: string } }).instance.purpose, 'books rehearsal', 'name-only patch keeps purpose');

  const list = await call(ctx, 'GET', 'sandbox/sandboxes', { bearer: tk, query: { q: 'rehearsal' } });
  const l = list.value as { sandboxes: unknown[]; total: number };
  assert.equal(l.total, 1);
  assert.equal(l.sandboxes.length, 1);
  const instList = await call(ctx, 'GET', `sandbox/sandboxes/${sandbox.id}/instances`, { bearer: tk });
  assert.equal((instList.value as { total: number }).total, 1);
});

test('compute: purpose at create, PATCH identity, find + paging', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.34');
  const tk = await testKey(ctx, v.api_key);
  const inst = await call(ctx, 'POST', 'compute/instances', { bearer: tk, body: { name: 'worker-1', size: 'nano', image: 'wasm-kernel', region: 'iron-01', purpose: 'hash jobs' } });
  assert.equal(inst.status, 201, JSON.stringify(inst.value));
  const ci = (inst.value as { instance: { id: string; purpose?: string } }).instance;
  assert.equal(ci.purpose, 'hash jobs');

  const patched = await call(ctx, 'PATCH', `compute/instances/${ci.id}`, { bearer: tk, body: { purpose: 'receipt sealing' } });
  assert.equal(patched.status, 200, JSON.stringify(patched.value));
  assert.equal((patched.value as { instance: { purpose?: string } }).instance.purpose, 'receipt sealing');

  const list = await call(ctx, 'GET', 'compute/instances', { bearer: tk, query: { q: 'sealing' } });
  const l = list.value as { instances: unknown[]; total: number };
  assert.equal(l.total, 1);
  assert.equal(l.instances.length, 1);
});

test('bulk identity: batch-update stamps many wallets in one call, audited per wallet', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.35');
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const w = await call(ctx, 'POST', 'wallets', { bearer: v.api_key, body: { type: 'watch', address: watchAddress(), label: `watch ${i}` } });
    assert.equal(w.status, 201, JSON.stringify(w.value));
    ids.push((w.value as { id: string }).id);
  }
  const bulk = await call(ctx, 'POST', 'wallets/batch-update', { bearer: v.api_key, body: { ids, purpose: 'market watch set' } });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.value));
  const b = bulk.value as { updated: number; wallets: { purpose?: string }[] };
  assert.equal(b.updated, 3);
  assert.ok(b.wallets.every((w) => w.purpose === 'market watch set'));

  const audit = await call(ctx, 'GET', `wallets/${ids[0]}/audit`, { bearer: v.api_key });
  const trail = (audit.value as { trail: { event: string; detail: { bulk?: boolean } }[] }).trail;
  assert.ok(trail.some((e) => e.event === 'wallet.updated' && e.detail.bulk === true), 'the bulk edit is on the wallet\'s own trail, flagged');

  const bad = await call(ctx, 'POST', 'wallets/batch-update', { bearer: v.api_key, body: { ids } });
  assert.equal(bad.status, 400, 'nothing to update is refused');
});

test('wallet audit trail pages without breaking the default read', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.36');
  const w = await call(ctx, 'POST', 'wallets', { bearer: v.api_key, body: { type: 'watch', address: watchAddress(), label: 'paged' } });
  const wid = (w.value as { id: string }).id;
  for (let i = 0; i < 3; i++) {
    await call(ctx, 'PATCH', `wallets/${wid}`, { bearer: v.api_key, body: { purpose: `note ${i}` } });
  }
  const all = await call(ctx, 'GET', `wallets/${wid}/audit`, { bearer: v.api_key });
  const a = all.value as { trail: unknown[]; total: number };
  assert.ok(a.total >= 4, JSON.stringify(a));
  const page = await call(ctx, 'GET', `wallets/${wid}/audit`, { bearer: v.api_key, query: { limit: '2', offset: '0' } });
  const p = page.value as { trail: unknown[]; total: number; limit: number };
  assert.equal(p.trail.length, 2);
  assert.equal(p.total, a.total);
  assert.equal(p.limit, 2);
});

test('overview groups wallets by purpose and by family', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.37');
  const fam = await call(ctx, 'POST', 'hd-families', { bearer: v.api_key, body: { label: 'Ops family' } });
  const family = fam.value as { id: string };
  await call(ctx, 'POST', `hd-families/${family.id}/children`, { bearer: v.api_key, body: { purpose: 'child duty' } });
  await call(ctx, 'POST', 'wallets', { bearer: v.api_key, body: { type: 'watch', address: watchAddress(), purpose: 'child duty' } });
  await call(ctx, 'POST', 'wallets', { bearer: v.api_key, body: { type: 'watch', address: watchAddress() } });
  const ov = await call(ctx, 'GET', 'account/overview', { bearer: v.api_key });
  assert.equal(ov.status, 200, JSON.stringify(ov.value));
  const wallets = (ov.value as { wallets: { by_purpose: { purpose: string; count: number }[]; without_purpose: number; by_family: { family_id: string; label: string; count: number }[] } }).wallets;
  const duty = wallets.by_purpose.find((p) => p.purpose === 'child duty');
  assert.equal(duty?.count, 2, JSON.stringify(wallets.by_purpose));
  assert.equal(wallets.without_purpose, 1);
  const famRow = wallets.by_family.find((f) => f.family_id === family.id);
  assert.equal(famRow?.count, 1);
  assert.equal(famRow?.label, 'Ops family');
});

test('account export: one JSON picture, vault values never ride, CSV for wallets', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.38');
  const vault = await call(ctx, 'POST', 'vaults', { bearer: v.api_key, body: { name: 'Secrets', purpose: 'api keys' } });
  const vaultId = (vault.value as { id: string }).id;
  await call(ctx, 'PUT', `vaults/${vaultId}/items/stripe`, { bearer: v.api_key, body: { value: 'sk-live-SECRET', note: 'billing' } });
  await call(ctx, 'POST', 'wallets', { bearer: v.api_key, body: { type: 'watch', address: watchAddress(), label: 'csv row', purpose: 'reporting' } });

  const exp = await call(ctx, 'GET', 'account/export', { bearer: v.api_key, query: { audit_limit: '2' } });
  assert.equal(exp.status, 200, JSON.stringify(exp.value).slice(0, 300));
  const e = exp.value as {
    kind: string; wallets: unknown[]; vaults: { items: { name: string; note?: string }[] }[];
    audit: { total: number; returned: number; truncated: boolean };
  };
  assert.equal(e.kind, 'coffer-account-export');
  assert.equal(e.wallets.length, 1);
  assert.equal(e.vaults[0].items[0].name, 'stripe');
  assert.equal(e.vaults[0].items[0].note, 'billing');
  assert.ok(!JSON.stringify(e).includes('sk-live-SECRET'), 'vault values are never exported');
  assert.equal(e.audit.returned, 2);
  assert.equal(e.audit.truncated, e.audit.total > 2);

  const csv = await call(ctx, 'GET', 'wallets/export.csv', { bearer: v.api_key });
  assert.equal(csv.status, 200);
  assert.ok(csv.rawBody, 'CSV rides rawBody');
  const text = new TextDecoder().decode(csv.rawBody as Uint8Array);
  const lines = text.trim().split('\n');
  assert.equal(lines[0], 'id,label,purpose,type,chain,network,network_label,address,service,status,created_at');
  assert.equal(lines.length, 2, 'header + the one wallet');
  assert.ok(lines[1].includes('csv row') && lines[1].includes('reporting'), lines[1]);
});

test('scale: the 1,000-wallet cap holds past 100 — batch create + paged find at 120', async () => {
  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.39');
  let created = 0;
  for (let batch = 0; batch < 6; batch++) {
    const items = Array.from({ length: 20 }, (_, i) => ({ type: 'watch', address: watchAddress(), label: `scale ${batch * 20 + i}`, purpose: batch % 2 ? 'odd batch' : 'even batch' }));
    const res = await call(ctx, 'POST', 'wallets/batch', { bearer: v.api_key, body: { items } });
    assert.equal(res.status, 201, JSON.stringify(res.value).slice(0, 200));
    created += (res.value as { created: number }).created;
  }
  assert.equal(created, 120);
  const page = await call(ctx, 'GET', 'wallets', { bearer: v.api_key, query: { limit: '50', offset: '100' } });
  const p = page.value as { wallets: unknown[]; total: number };
  assert.equal(p.total, 120);
  assert.equal(p.wallets.length, 20);
  const odds = await call(ctx, 'GET', 'wallets', { bearer: v.api_key, query: { purpose: 'odd batch' } });
  assert.equal((odds.value as { total: number }).total, 60);
});

test('mcp parity: 147 tools, the new doors callable through tools/call', async () => {  const { ctx } = makeCtx();
  const v = await signup(ctx, '203.0.113.40');
  const rpc = async (method: string, params: unknown) => {
    const res = await call(ctx, 'POST', 'mcp', { bearer: v.api_key, body: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(res.status, 200, JSON.stringify(res.value));
    return (res.value as { result: Record<string, unknown> }).result;
  };
  const list = await rpc('tools/list', {});
  const tools = (list.tools as { name: string }[]).map((t) => t.name);
  assert.equal(tools.length, 147, tools.join(','));  for (const name of ['coffer_update_vault', 'coffer_vault_audit', 'coffer_list_families', 'coffer_create_family', 'coffer_create_hd_child', 'coffer_update_family', 'coffer_family_audit', 'coffer_family_card', 'coffer_update_sandbox', 'coffer_update_compute_instance', 'coffer_batch_update_wallets', 'coffer_account_export', 'coffer_sign_message', 'coffer_sign_transaction', 'coffer_pay_quote', 'coffer_pay_execute', 'coffer_list_payments', 'coffer_pay_mandates', 'coffer_pay_mandate_create', 'coffer_pay_mandate_revoke']) {
    assert.ok(tools.includes(name), `MCP tool ${name} present`);
  }
  const callTool = async (name: string, args: Record<string, unknown>) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const content = r.content as { type: string; text?: string }[];
    const text = content.find((c) => c.type === 'text')?.text ?? '';
    return JSON.parse(text) as Record<string, unknown>;
  };
  const vaultRes = await callTool('coffer_create_vault', { name: 'MCP vault', purpose: 'via tools' });
  const vaultId = (vaultRes as { id: string }).id;
  const upd = await callTool('coffer_update_vault', { vault_id: vaultId, purpose: 'via tools, edited' });
  assert.equal((upd as { purpose?: string }).purpose, 'via tools, edited');
  const audit = await callTool('coffer_vault_audit', { vault_id: vaultId });
  assert.ok((audit.total as number) >= 2, JSON.stringify(audit).slice(0, 200));
  const exported = await callTool('coffer_account_export', {});
  assert.equal(exported.kind, 'coffer-account-export');
});

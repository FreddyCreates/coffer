// Coffer logistics flows — LIVE end-to-end proof (2026-11-26).
//
// Drives the real doors the way an agent would: read the public
// manifest, sign up a fresh business account, register a fresh
// Vault holder identity with the relay's own served register tool,
// link the two, then run EVERY flow in the manifest end to end —
// approving approval steps in their named roles, and for every
// Vault receipt step, actually sealing the run's receipt bundle
// into the holder's Vault (AES-256-GCM section, holder-signed door
// proof), reading it back open, and only then posting the filing
// reference to the run. Totals are checked against the manifest's
// own locked arithmetic. Nothing here is charged: liveCharging is
// false and every payment/settlement receipt is intent-level.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createPrivateKey, sign as nodeSign, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const COFFER = 'https://coffer.pocketnova.app';
const VAULT = 'https://vault.pocketnova.app';
const STATE_PATH = join(process.cwd(), '..', 'coffer-logistics', 'proof-state.json');
const saved = (() => { try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { return null; } })();
const stamp = saved?.stamp ?? Date.now().toString(36);
const HOLDER = saved?.holder ?? `coffer-proof-${stamp}`;
const DIR = join(homedir(), '.vault-identity');
const results = [];
let failures = 0;
const ok = (name, cond, extra = '') => {
  results.push(`${cond ? 'ok' : 'FAIL'} - ${name}${extra ? ` :: ${extra}` : ''}`);
  if (!cond) failures++;
  console.log(`${cond ? 'ok' : 'FAIL'} - ${name}${extra ? ` :: ${extra}` : ''}`);
};

async function call(base, method, path, { bearer, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  return { status: res.status, json };
}

// ---- 1. the manifest, as an agent reads it ----
const manifestRes = await call(COFFER, 'GET', '/.well-known/coffer-flows.json');
ok('manifest serves', manifestRes.status === 200 && manifestRes.json?.catalog === 'coffer-flows');
const manifest = manifestRes.json;
const flows = manifest.segments.flatMap((s) => s.flows.map((f) => ({ ...f, segment: s.id })));

// ---- 2. a fresh Vault holder identity, via the served tool ----
const toolRes = await fetch(`${VAULT}/vault-register.mjs`, { signal: AbortSignal.timeout(60_000) });
ok('register tool serves from the Vault door', toolRes.status === 200);
const toolPath = `/tmp/vault-register-${stamp}.mjs`;
writeFileSync(toolPath, await toolRes.text());
execFileSync('node', [toolPath, '--id', HOLDER, '--relay', VAULT, '--dir', DIR], { stdio: 'pipe', timeout: 180_000 });
const vstate = JSON.parse(readFileSync(join(DIR, `${HOLDER}.json`), 'utf8'));
const relayKey = vstate.apiKey;
const edKey = createPrivateKey({ key: vstate.identity.ed25519SecretJwk, format: 'jwk' });
const edSign = (text) => nodeSign(null, new TextEncoder().encode(text), edKey).toString('base64');
ok('vault holder registered', typeof relayKey === 'string' && relayKey.length > 10, HOLDER);
const resolved = await call(VAULT, 'GET', `/net/resolve/${HOLDER}`, { bearer: relayKey });
ok('holder resolves on the production relay', resolved.status === 200 && resolved.json?.userId === HOLDER);

// ---- 3. a fresh Coffer business account + the family link ----
let accountId = saved?.account_id ?? null;
let key = saved?.api_key ?? null;
if (!key) {
  const signup = await call(COFFER, 'POST', '/v1/signup', { body: { name: `Flows proof ${stamp}` } });
  ok('coffer signup', signup.status === 201, JSON.stringify(signup.json?.account_id));
  accountId = signup.json.account_id;
  key = signup.json.api_key;
  const linkSig = edSign(`vaultnet-family-link/v1\n${HOLDER}\ncoffer\n${accountId}`);
  const link = await call(COFFER, 'POST', '/v1/link', { bearer: key, body: { userId: HOLDER, sig: linkSig } });
  ok('account linked to the vault holder', link.status === 200 && link.json?.identity?.linked === true, `purse ${link.json?.purse?.purseId ?? 'n/a'}`);
  const wallet = await call(COFFER, 'POST', '/v1/wallets', { bearer: key, body: { type: 'operational', label: 'Operating' } });
  ok('operating wallet created', wallet.status === 201, wallet.json?.address);
  mkdirSync(join(process.cwd(), '..', 'coffer-logistics'), { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify({ stamp, holder: HOLDER, account_id: accountId, api_key: key, sectionKeys: {}, runs: [] }, null, 2), { mode: 0o600 });
} else {
  ok('resumed saved proof identity', true, `account ${accountId}, holder ${HOLDER}`);
}

// ---- vault receipt filing (the holder's own tooling role) ----
const sectionKeys = saved?.sectionKeys ?? {};
function persistProgress(runReports) {
  writeFileSync(STATE_PATH, JSON.stringify({
    stamp, holder: HOLDER, account_id: accountId, api_key: key, sectionKeys, runs: runReports, at: Date.now(),
  }, null, 2), { mode: 0o600 });
}
function sealSection(sectionKey, data) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sectionKey, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64'), ct: ct.toString('base64'), tag: tag.toString('base64') };
}
function openSection(sectionKey, blob) {
  const decipher = createDecipheriv('aes-256-gcm', sectionKey, Buffer.from(blob.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(blob.tag, 'base64'));
  const pt = Buffer.concat([decipher.update(Buffer.from(blob.ct, 'base64')), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}
async function fileReceiptInVault(run) {
  const section = `coffer-run-${run.run_id.replace(/^run_/, '').slice(0, 20)}`;
  const sectionKey = randomBytes(32);
  sectionKeys[run.run_id] = { section, key: sectionKey.toString('base64') };
  const bundle = {
    kind: 'coffer-flow-receipt', run_id: run.run_id, flow: run.flow, segment: run.segment,
    steps: run.steps, totals: run.totals, filed_at: Date.now(),
  };
  const blob = sealSection(sectionKey, bundle);
  const ts = Date.now();
  const put = await call(VAULT, 'PUT', `/v1/sections/${HOLDER}/${section}`, {
    bearer: relayKey, body: { blob },
    headers: { 'x-vn-ts': String(ts), 'x-vn-sig': edSign(`vaultnet-relay-proof-v1\n${HOLDER}\n${ts}`) },
  });
  if (put.status !== 200) throw new Error(`section PUT ${put.status} ${JSON.stringify(put.json)}`);
  const got = await call(VAULT, 'GET', `/v1/sections/${HOLDER}/${section}?by=coffer-flows-proof`, { bearer: relayKey });
  if (got.status !== 200) throw new Error(`section GET ${got.status}`);
  const opened = openSection(sectionKey, got.json);
  if (opened.run_id !== run.run_id) throw new Error('sealed bundle read-back mismatch');
  return `vault:${HOLDER}/${section}`;
}

// ---- 4. run every flow in the manifest ----
const PARAMS = {
  'pay-overseas-supplier': { payee: 'Proof Supplier Co', amount: '2400' },
  'monthly-supplier-run': { payees: [{ name: 'Proof Supplier A', amount: '1200' }, { name: 'Proof Supplier B', amount: '850' }] },
  'receive-export-payment': { payee: 'Proof Buyer Ltd', amount: '3100' },
  'freight-and-duty-payment': { payee: 'Proof Forwarder', amount: '640' },
  'monthly-contractor-payroll': { payees: [{ name: 'Proof Contractor A', amount: '2200' }, { name: 'Proof Contractor B', amount: '1800' }] },
  'pay-one-contractor': { payee: 'Proof Contractor', amount: '450' },
  'contractor-onboarding': {},
  'receive-international-sale': { payee: 'Proof Customer', amount: '129' },
  'weekly-payout-run': { payee: 'Proof Payout', amount: '975' },
  'refund-a-customer': { payee: 'Proof Customer', amount: '129' },
  'vendor-payment-run': { payees: [{ name: 'Proof Vendor A', amount: '1500' }, { name: 'Proof Vendor B', amount: '975' }] },
  'team-reimbursement-run': { payees: [{ name: 'Proof Employee A', amount: '210' }, { name: 'Proof Employee B', amount: '145' }] },
  'audit-pack': {},
  'founder-payroll': { payees: [{ name: 'Proof Member A', amount: '3000' }, { name: 'Proof Member B', amount: '2800' }] },
  'pay-for-work': { payee: 'Proof Provider', amount: '900' },
  'investor-records-pack': {},
  'client-book-setup': { clients: [{ name: 'Proof Bakery' }, { name: 'Proof Dental' }] },
  'monthly-client-run': { clients: [{ name: 'Proof Bakery' }, { name: 'Proof Dental' }] },
  'client-payout-passthrough': { payee: 'Proof Customer', amount: '260' },
};

const ONLY = (process.env.PROOF_ONLY ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const runReports = saved?.runs ?? [];
const doneBefore = new Set(runReports.filter((r) => r.status === 'completed').map((r) => r.flow));
for (const flow of flows) {
  if (ONLY.length && !ONLY.includes(flow.id)) continue;
  if (doneBefore.has(flow.id)) { console.log(`skip - flow ${flow.id} (proven in an earlier run)`); continue; }
  const params = { vault_holder: HOLDER, ...(PARAMS[flow.id] ?? {}) };
  const expected = flow.steps.reduce((t, s) => {
    const n = s.repeat ? (Array.isArray(params[s.repeat]) ? params[s.repeat].length : 1) : 1;
    return t + s.price_usd * n;
  }, 0);
  const created = await call(COFFER, 'POST', `/v1/flows/${flow.id}/runs`, { bearer: key, body: { params } });
  if (created.status !== 201) { ok(`flow ${flow.id} starts`, false, `${created.status} ${JSON.stringify(created.json).slice(0, 200)}`); continue; }
  let run = created.json;
  let guard = 0;
  while (!['completed', 'failed'].includes(run.status) && guard++ < 10) {
    if (run.status === 'awaiting-approval') {
      const step = run.steps.find((s) => s.status === 'awaiting-approval');
      const r = await call(COFFER, 'POST', `/v1/flows/runs/${run.run_id}/approve`, {
        bearer: key, body: { step: step.key, role: step.actor, name: 'Proof Approver' },
      });
      if (r.status !== 200) { ok(`flow ${flow.id} approve ${step.key}`, false, `${r.status} ${JSON.stringify(r.json).slice(0, 160)}`); break; }
      run = r.json;
    } else if (run.status === 'awaiting-external') {
      const step = run.steps.find((s) => s.status === 'awaiting-external');
      try {
        const ref = await fileReceiptInVault(run);
        const r = await call(COFFER, 'POST', `/v1/flows/runs/${run.run_id}/steps/${step.key}/complete`, {
          bearer: key, body: { ref, by: 'coffer-flows-proof' },
        });
        if (r.status !== 200) { ok(`flow ${flow.id} complete ${step.key}`, false, `${r.status}`); break; }
        run = r.json;
      } catch (e) {
        ok(`flow ${flow.id} vault filing`, false, e.message);
        break;
      }
    } else {
      ok(`flow ${flow.id} unexpected status`, false, run.status);
      break;
    }
  }
  const allReceipts = run.steps.every((s) => s.status === 'done' && s.receipt);
  const totalsOk = Math.abs(run.totals.priced_usd - Math.round(expected * 100) / 100) < 0.001;
  ok(`flow ${flow.id} completes`, run.status === 'completed', `run ${run.run_id} · ${run.steps.length} steps · $${run.totals.priced_usd}`);
  ok(`flow ${flow.id} receipts + totals`, allReceipts && totalsOk, `expected $${Math.round(expected * 100) / 100}`);
  runReports.push({ flow: flow.id, run_id: run.run_id, status: run.status, steps: run.steps.length, total_usd: run.totals.priced_usd });
  persistProgress(runReports);
}

// ---- 5. read-backs: the runs list, the audit chain, the Vault trail ----
const proven = runReports.filter((r) => r.status === 'completed').length;
const runs = await call(COFFER, 'GET', '/v1/flows/runs?limit=100', { bearer: key });
ok('runs read back from the account', runs.status === 200 && runs.json.total >= proven, `${runs.json?.total} runs`);
const audit = await call(COFFER, 'GET', '/v1/audit/export', { bearer: key });
const flowEvents = (audit.json?.entries ?? []).filter((e) => String(e.event).startsWith('flow.'));
ok('audit chain carries the flow events', flowEvents.length >= proven * 3, `${flowEvents.length} flow events`);
const vaudit = await call(VAULT, 'GET', `/v1/sections/${HOLDER}/_audit`, { bearer: relayKey });
const filed = (vaudit.json?.fetches ?? []).filter((f) => String(f.section ?? f.label ?? '').startsWith('coffer-run-'));
ok('vault fetch-receipt trail shows the filings', filed.length >= proven, `${filed.length} filed sections read back`);

persistProgress(runReports);

console.log(`\nFLOWS PROOF: ${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`} — account ${accountId}, holder ${HOLDER}`);
process.exit(failures === 0 ? 0 : 1);

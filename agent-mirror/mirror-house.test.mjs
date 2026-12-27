// Agent Mirror — house view battery (house admin screen, 2026-12-23).
// Seeds snapshots directly into a temp store and proves
// GET /v1/house + the `house` CLI verb serve the registry-shaped
// picture: freshest-source balances labeled with source + age, an
// unread wallet claiming NO balance, totals covering only read
// wallets, burners marked ephemeral, and the deposits feed.
// Run: node --test agent-mirror/
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIRROR = join(HERE, 'mirror.mjs');
const store = mkdtempSync(join(tmpdir(), 'coffer-mirror-house-'));
const houseFile = join(store, 'house.json');
writeFileSync(houseFile, JSON.stringify({ account_id: 'acc_house', api_key: 'sk_test_house_key' }));

const NOW = Date.now();
function snap(wallet, extra = {}) {
  return {
    wallet,
    balance_coffer: null, balance_chain: null,
    deposits: [], pending_attestations: [], audit_tail: [],
    sources: { coffer: { ok: false, at: null, transport: null, error: 'down' }, chain: { ok: false, at: null, endpoint: null, error: 'down' } },
    created_locally_at: NOW, synced_at: NOW,
    ...extra,
  };
}
// Wallet A: chain-read 2 SOL + 5 USDC, one confirmed deposit, policy.
writeFileSync(join(store, 'wal_houseA.json'), JSON.stringify(snap(
  { id: 'wal_houseA', type: 'trading', label: 'Rails test', address: 'AddrA', chain: 'solana', network: 'mainnet-beta', status: 'active', holds_secret: true, policy: { spend_cap_raw: '25000000' }, backup: { status: 'account_recovery', via: ['account_recovery_wallet'] } },
  {
    balance_chain: { lamports: 2000000000, usdc: { mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '5000000', decimals: 6, uiAmount: 5 }, at: NOW - 60000 },
    deposits: [{ signature: 'sigA', asset: 'SOL', amount: '2000000000', ts: NOW - 30000 }],
    sources: { coffer: { ok: false, at: null, transport: null, error: 'down' }, chain: { ok: true, at: NOW - 60000, endpoint: 'https://api.mainnet-beta.solana.com', error: null } },
  },
)));
// Wallet B: a burner neither source has read — must claim nothing.
writeFileSync(join(store, 'wal_houseB.json'), JSON.stringify(snap(
  { id: 'wal_houseB', type: 'burner', label: 'Burner', address: 'AddrB', chain: 'solana', network: 'mainnet-beta', status: 'active', holds_secret: true },
)));

const env = () => {
  const e = { ...process.env, COFFER_MIRROR_DIR: store, COFFER_HOUSE_FILE: houseFile, COFFER_MIRROR_PORT: '18974', NO_PROXY: '127.0.0.1' };
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy']) delete e[k];
  return e;
};
const cli = async (...args) => (await execFileP('node', [MIRROR, ...args], { env: env(), encoding: 'utf8' })).stdout;

test('house view: registry shape, honest balances, coverage, feed', async () => {
  const out = JSON.parse(await cli('house'));
  assert.equal(out.wallets.length, 2);
  const a = out.wallets.find((w) => w.id === 'wal_houseA');
  const b = out.wallets.find((w) => w.id === 'wal_houseB');
  assert.equal(a.balance.source, 'chain');
  assert.equal(a.balance.sol, 2);
  assert.equal(a.balance.age_seconds >= 59, true);
  assert.equal(a.policy_summary.present, true);
  assert.equal(a.policy_summary.spend_cap_raw, '25000000');
  assert.equal(a.recovery.status, 'account_recovery');
  assert.equal(a.last_deposit.signature, 'sigA');
  // The unread burner claims no balance and is marked ephemeral.
  assert.equal(b.balance.status, 'unread');
  assert.equal(b.balance.sol, null);
  assert.equal(b.ephemeral, true);
  // Totals cover only the read wallet; coverage names the gap.
  const sol = out.totals.find((t) => t.asset === 'SOL');
  assert.equal(sol.raw, '2000000000');
  const usdc = out.totals.find((t) => t.asset === 'USDC');
  assert.equal(usdc.raw, '5000000');
  assert.equal(out.coverage.wallets, 2);
  assert.equal(out.coverage.chain_read, 1);
  assert.equal(out.coverage.unread, 1);
  assert.equal(out.coverage.burners, 1);
  assert.equal(out.deposits_feed.length, 1);
  assert.equal(out.deposits_feed[0].signature, 'sigA');
});

let proc;
before(async () => {
  proc = spawn('node', [MIRROR, 'serve'], { env: env(), stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch('http://127.0.0.1:18974/health'); if (r.ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('mirror did not come up');
});
after(() => { if (proc) proc.kill('SIGKILL'); });

test('house view: the HTTP door serves it behind the house key only', async () => {
  const unauth = await fetch('http://127.0.0.1:18974/v1/house');
  assert.equal(unauth.status, 401);
  const res = await fetch('http://127.0.0.1:18974/v1/house', { headers: { authorization: 'Bearer sk_test_house_key' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.wallets.length, 2);
  assert.equal(body.door, 'coffer-agent-mirror (local, read-only)');
});

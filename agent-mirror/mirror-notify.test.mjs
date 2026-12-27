// Agent Mirror notification battery: a confirmed deposit must
// TELL the agent, exactly once, durably. Proves: a deposit newly
// landing in Coffer's records notifies (source 'coffer'); an
// attestation promoted by chain evidence notifies (source
// 'chain', via 'attestation-promoted'); repeat syncs and fresh
// processes (every CLI call IS a fresh process — the restart case)
// never re-notify; the HTTP door serves the inbox behind the
// house key only. Run: node --test agent-mirror/mirror-notify.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
const execFileP = promisify(execFile);
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIRROR = join(HERE, 'mirror.mjs');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const W = { id: 'wal_testnotify1', type: 'trading', label: 'notify test', address: 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7', chain: 'solana', network: 'mainnet-beta', status: 'active', policy: { spend_cap_raw: '25000000' } };

const store = mkdtempSync(join(tmpdir(), 'coffer-mirror-notify-'));
const houseFile = join(store, 'house.json');
writeFileSync(houseFile, JSON.stringify({ account_id: 'acc_test', api_key: 'sk_test_house_key' }));

// Mutable upstream state: the deposit "lands" mid-test.
const cofferDeposits = [];
const chainSigs = [];

let cofferSrv, rpcSrv, mirrorProc;
let base, rpcUrl;
const cleanEnv = () => {
  const env = { ...process.env, COFFER_MIRROR_DIR: store, COFFER_HOUSE_FILE: houseFile, COFFER_BASE: base, COFFER_MIRROR_RPC: rpcUrl, COFFER_MIRROR_PORT: '18974', NO_PROXY: '127.0.0.1', COFFER_MIRROR_COFFER_TIMEOUT_S: '3', COFFER_MIRROR_RPC_TIMEOUT_S: '2' };
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy']) delete env[k];
  return env;
};
const cli = async (...args) => (await execFileP('node', [MIRROR, ...args], { env: cleanEnv(), encoding: 'utf8' })).stdout;
const notifications = async () => JSON.parse(await cli('notifications'));

before(async () => {
  cofferSrv = createServer((req, res) => {
    const j = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.url === '/v1/wallets') return j({ wallets: [W] });
    if (req.url.endsWith('/deposits/sync')) return j({ detected: cofferDeposits.length });
    if (req.url.endsWith('/balance')) return j({ id: W.id, address: W.address, lamports: 5000, tokens: [{ mint: USDC, amount: '1000000', uiAmount: 1 }] });
    if (req.url.endsWith('/deposits')) return j({ deposits: cofferDeposits });
    if (req.url.endsWith('/audit')) return j({ entries: [] });
    res.writeHead(404); res.end('{}');
  });
  rpcSrv = createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      // Speaks both single and BATCH JSON-RPC, as real Solana
      // endpoints do — the mirror's chain leg batches since the
      // 2026-12-23 pooled rebuild.
      const parsed = JSON.parse(body);
      const answer = ({ method, id }) => {
        let result = null;
        if (method === 'getBalance') result = { context: { slot: 1 }, value: 5000 };
        if (method === 'getSignaturesForAddress') result = chainSigs;
        if (method === 'getTokenAccountsByOwner') result = { context: { slot: 1 }, value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: '1000000', decimals: 6, uiAmount: 1 } } } } } }] };
        return { jsonrpc: '2.0', id, result };
      };
      const payload = Array.isArray(parsed) ? parsed.map(answer) : answer(parsed);
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload));
    });
  });
  await Promise.all([
    new Promise((r) => cofferSrv.listen(0, '127.0.0.1', r)),
    new Promise((r) => rpcSrv.listen(0, '127.0.0.1', r)),
  ]);
  base = `http://127.0.0.1:${cofferSrv.address().port}`;
  rpcUrl = `http://127.0.0.1:${rpcSrv.address().port}`;
});

after(async () => {
  if (mirrorProc) mirrorProc.kill('SIGKILL');
  cofferSrv?.close(); rpcSrv?.close();
});

test('a quiet wallet notifies nothing; the chain leg reads the USDC token account', async () => {
  const seedFile = join(store, 'create.json');
  writeFileSync(seedFile, JSON.stringify({ wallet: W }));
  await cli('import-seed', seedFile);
  const out = JSON.parse(await cli('sync-once'));
  assert.equal(out.coffer_reached, true);
  const n = await notifications();
  assert.equal(n.total, 0, 'no deposits, no notifications');
  // USDC completeness pin for the mirror's chain leg: the balance
  // read carries the USDC token account beside the lamports.
  const bal = JSON.parse(await cli('read', W.id, 'balance'));
  assert.equal(bal.chain_observed.lamports, 5000);
  assert.equal(bal.chain_observed.usdc.amount, '1000000');
  assert.equal(bal.chain_observed.usdc.mint, USDC);
});

test('a deposit landing in Coffer records notifies exactly once, across repeat syncs and restarts', async () => {
  cofferDeposits.push({ signature: 'SIG_NEW_1', asset: USDC, mint: USDC, amount: '1000000', decimals: 6 });
  await cli('sync-once');
  let n = await notifications();
  assert.equal(n.total, 1);
  const item = n.notifications.find((x) => x.signature === 'SIG_NEW_1');
  assert.ok(item, 'the new deposit notified');
  assert.equal(item.wallet_id, W.id);
  assert.equal(item.source, 'coffer');
  assert.equal(item.via, 'deposit');
  assert.equal(item.amount, '1000000');
  assert.equal(item.mint, USDC);
  // Repeat syncs (each CLI call is a fresh process = the restart
  // case) never re-notify the same signature.
  await cli('sync-once');
  await cli('sync-once');
  n = await notifications();
  assert.equal(n.total, 1, 'still exactly one notification after repeat syncs');
});

test('an attestation promoted by chain evidence notifies once, as a promotion', async () => {
  const att = JSON.parse(await cli('attest', W.id, 'SIG_PEND_1', 'USDC', '500000', 'sender FILLED receipt (test)'));
  assert.equal(att.status, 'pending');
  chainSigs.push({ signature: 'SIG_PEND_1', slot: 9, blockTime: 1796541700, err: null });
  await cli('sync-once');
  const dep = JSON.parse(await cli('read', W.id, 'deposits'));
  assert.equal((dep.deposits_attested || []).length, 1, 'the attestation promoted');
  let n = await notifications();
  assert.equal(n.total, 2);
  const item = n.notifications.find((x) => x.signature === 'SIG_PEND_1');
  assert.ok(item, 'the promotion notified');
  assert.equal(item.via, 'attestation-promoted');
  assert.equal(item.source, 'chain', 'confirmed by chain signatures, not by Coffer records');
  assert.equal(item.amount, '500000');
  await cli('sync-once');
  n = await notifications();
  assert.equal(n.total, 2, 'the promotion never re-notifies');
});

test('the HTTP door serves the inbox behind the house key only', async () => {
  mirrorProc = spawn('node', [MIRROR, 'serve'], { env: cleanEnv(), stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1200));
  const okRes = await fetch('http://127.0.0.1:18974/v1/notifications', { headers: { Authorization: 'Bearer sk_test_house_key' } });
  assert.equal(okRes.status, 200);
  const body = await okRes.json();
  assert.equal(body.total, 2);
  assert.ok(body.notifications.some((x) => x.signature === 'SIG_NEW_1'));
  assert.ok(body.notifications.some((x) => x.signature === 'SIG_PEND_1'));
  const noRes = await fetch('http://127.0.0.1:18974/v1/notifications');
  assert.equal(noRes.status, 401);
  mirrorProc.kill('SIGKILL'); mirrorProc = null;
});

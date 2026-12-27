// Agent Mirror battery: proves the blindness fix end to end.
// A stub Coffer API + a stub Solana RPC stand in for the two
// upstreams. The mirror syncs from them, then BOTH upstreams die —
// and the agent can still read its wallet locally (HTTP door + CLI
// door), with the answer labeled stale. Attestations start pending
// and promote only on confirmation. Run: node --test agent-mirror/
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
const W = { id: 'wal_testmirror1', type: 'trading', label: 'mirror test', address: 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7', chain: 'solana', network: 'mainnet-beta', status: 'active', policy: { spend_cap_raw: '25000000' } };

const store = mkdtempSync(join(tmpdir(), 'coffer-mirror-test-'));
const houseFile = join(store, 'house.json');
writeFileSync(houseFile, JSON.stringify({ account_id: 'acc_test', api_key: 'sk_test_house_key' }));

let cofferSrv, rpcSrv, mirrorProc;
let base, rpcUrl;
const cleanEnv = () => {
  const env = { ...process.env, COFFER_MIRROR_DIR: store, COFFER_HOUSE_FILE: houseFile, COFFER_BASE: base, COFFER_MIRROR_RPC: rpcUrl, COFFER_MIRROR_PORT: '18973', NO_PROXY: '127.0.0.1', COFFER_MIRROR_COFFER_TIMEOUT_S: '3', COFFER_MIRROR_RPC_TIMEOUT_S: '2' };
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy']) delete env[k];
  return env;
};
// Async on purpose: the stub upstreams live in THIS process — a
// blocking exec would freeze the event loop and the stubs could
// never answer (the exact blindness this file exists to prevent,
// recreated in miniature).
const cli = async (...args) => (await execFileP('node', [MIRROR, ...args], { env: cleanEnv(), encoding: 'utf8' })).stdout;

before(async () => {
  cofferSrv = createServer((req, res) => {
    const j = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.url === '/v1/wallets') return j({ wallets: [W] });
    if (req.url.endsWith('/deposits/sync')) return j({ detected: 1 });
    if (req.url.endsWith('/balance')) return j({ id: W.id, address: W.address, lamports: '5000', tokens: [{ symbol: 'USDC', amount: '1000000', uiAmount: 1 }] });
    if (req.url.endsWith('/deposits')) return j({ deposits: [{ signature: 'SIG_CONFIRMED_1', asset: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '1000000', decimals: 6 }] });
    if (req.url.endsWith('/audit')) return j({ entries: [{ event: 'deposit.detected', ts: 1, hash: 'h1' }] });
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
        if (method === 'getSignaturesForAddress') result = [{ signature: 'SIG_CONFIRMED_1', slot: 7, blockTime: 1796541660, err: null }];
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

test('seed + attest: wallet is visible locally before any sync, deposit pending not counted', async () => {
  const seedFile = join(store, 'create.json');
  writeFileSync(seedFile, JSON.stringify({ wallet: W }));
  await cli('import-seed', seedFile);
  const att = JSON.parse(await cli('attest', W.id, 'SIG_PENDING_9', 'USDC', '1000000', 'sender FILLED receipt (test)'));
  assert.equal(att.status, 'pending');
  const bal = JSON.parse(await cli('read', W.id, 'balance'));
  assert.equal(bal.balance, null);
  assert.equal(bal.chain_observed, null);
  assert.equal(bal.pending_attestations.length, 1);
  assert.match(bal.note, /NOT known and is not guessed/);
});

test('sync from both upstreams, then upstreams DIE — local reads still answer, labeled', async () => {
  const out = JSON.parse(await cli('sync-once'));
  assert.equal(out.coffer_reached, true);
  assert.equal(out.chain_ok, 1);
  let bal = JSON.parse(await cli('read', W.id, 'balance'));
  assert.equal(bal.balance.tokens[0].uiAmount, 1);
  assert.equal(bal.chain_observed.usdc.uiAmount, 1);
  assert.equal(bal.observability.stale, false);
  const dep = JSON.parse(await cli('read', W.id, 'deposits'));
  assert.equal(dep.deposits[0].signature, 'SIG_CONFIRMED_1');
  // Attesting an already-confirmed signature says so.
  const att = JSON.parse(await cli('attest', W.id, 'SIG_CONFIRMED_1', 'USDC', '1000000', 'receipt'));
  assert.equal(att.status, 'already-confirmed');
  // HTTP door answers with the house key, refuses without it.
  mirrorProc = spawn('node', [MIRROR, 'serve'], { env: cleanEnv(), stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 1200));
  const okRes = await fetch(`http://127.0.0.1:18973/v1/wallets/${W.id}/balance`, { headers: { Authorization: 'Bearer sk_test_house_key' } });
  assert.equal(okRes.status, 200);
  const noRes = await fetch(`http://127.0.0.1:18973/v1/wallets/${W.id}/balance`);
  assert.equal(noRes.status, 401);
  const health = await (await fetch('http://127.0.0.1:18973/health')).json();
  assert.equal(health.service, 'coffer-agent-mirror');
  mirrorProc.kill('SIGKILL'); mirrorProc = null;
  // BOTH upstreams die. Sync now fails on both legs — and the read
  // still answers from the snapshot instead of going blind.
  await new Promise((r) => cofferSrv.close(r));
  await new Promise((r) => rpcSrv.close(r));
  const out2 = JSON.parse(await cli('sync-once'));
  assert.equal(out2.coffer_reached, false);
  assert.equal(out2.chain_ok, 0);
  bal = JSON.parse(await cli('read', W.id, 'balance'));
  assert.equal(bal.balance.tokens[0].uiAmount, 1, 'last-known balance survives the outage');
  assert.ok(bal.observability.coffer_error && bal.observability.chain_error, 'both dead legs are named');
});

test('unknown wallet is a named 404, never a void', async () => {
  await assert.rejects(() => cli('read', 'wal_nope', 'balance'));
});

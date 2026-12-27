// Agent Mirror single-flight battery (2026-12-23 pooled rebuild):
// a sync tick that finds a cycle already in flight must COALESCE
// onto it — never start a second, stacking cycle. Pre-pool, serve()
// fired syncOnce on a bare setInterval, so under slow egress cycles
// piled up, each with its own upstream fan-out. This test drives
// two concurrent syncOnce calls against a deliberately slow stub
// Coffer and proves only ONE cycle ran (one wallet-list call, both
// callers holding the same cycle receipt), then proves the guard
// releases: a later call runs a fresh cycle.
// Run: node --test agent-mirror/mirror-singleflight.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const W = { id: 'wal_testflight1', type: 'trading', label: 'single-flight test', address: 'DSZGnBFf6mEeLpzBH6x96A5SRrHFddmzQRbeS4oq1yy7', chain: 'solana', network: 'mainnet-beta', status: 'active', policy: {} };

const store = mkdtempSync(join(tmpdir(), 'coffer-mirror-flight-'));
const houseFile = join(store, 'house.json');
writeFileSync(houseFile, JSON.stringify({ account_id: 'acc_test', api_key: 'sk_test_house_key' }));

let cofferSrv, rpcSrv, mirror;
let listCalls = 0;

before(async () => {
  cofferSrv = createServer((req, res) => {
    const j = (v) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.url === '/v1/wallets') {
      listCalls++;
      // Slow on purpose: the second syncOnce must arrive while
      // this cycle is still in flight.
      return setTimeout(() => j({ wallets: [W] }), 400);
    }
    if (req.url.endsWith('/deposits/sync')) return j({ detected: 0 });
    if (req.url.endsWith('/balance')) return j({ id: W.id, address: W.address, lamports: '5000', tokens: [] });
    if (req.url.endsWith('/deposits')) return j({ deposits: [] });
    if (req.url.endsWith('/audit')) return j({ entries: [] });
    res.writeHead(404); res.end('{}');
  });
  rpcSrv = createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
      const parsed = JSON.parse(body);
      const answer = ({ method, id }) => {
        let result = null;
        if (method === 'getBalance') result = { context: { slot: 1 }, value: 5000 };
        if (method === 'getSignaturesForAddress') result = [];
        if (method === 'getTokenAccountsByOwner') result = { context: { slot: 1 }, value: [] };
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
  // Env BEFORE the import: mirror.mjs binds its config at load.
  process.env.COFFER_MIRROR_DIR = store;
  process.env.COFFER_HOUSE_FILE = houseFile;
  process.env.COFFER_BASE = `http://127.0.0.1:${cofferSrv.address().port}`;
  process.env.COFFER_MIRROR_RPC = `http://127.0.0.1:${rpcSrv.address().port}`;
  process.env.COFFER_MIRROR_COFFER_TIMEOUT_S = '3';
  process.env.COFFER_MIRROR_RPC_TIMEOUT_S = '2';
  process.env.NO_PROXY = '127.0.0.1';
  for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'all_proxy']) delete process.env[k];
  mirror = await import(pathToFileURL(join(HERE, 'mirror.mjs')).href);
});

after(async () => {
  cofferSrv?.close(); rpcSrv?.close();
});

test('concurrent syncOnce calls coalesce into ONE cycle', async () => {
  const quiet = () => {};
  const p1 = mirror.syncOnce(quiet);
  const p2 = mirror.syncOnce(quiet);
  assert.equal(mirror.cycleStatus().in_flight, true, 'the first cycle is in flight');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, r2, 'both callers hold the same cycle receipt — the second tick coalesced');
  assert.equal(listCalls, 1, 'exactly one wallet-list call reached the upstream');
  assert.equal(r1.coffer_reached, true);
  assert.equal(r1.wallets, 1);
  assert.ok(mirror.cycleStatus().coalesced_ticks >= 1, 'the coalesced tick is counted');
  assert.equal(mirror.cycleStatus().in_flight, false, 'the guard released when the cycle finished');
});

test('after the cycle lands, the next syncOnce runs a fresh cycle', async () => {
  const r = await mirror.syncOnce(() => {});
  assert.equal(listCalls, 2, 'a new cycle ran — the guard is not a latch');
  assert.equal(r.coffer_reached, true);
});

// Known-holdings scan proof (v2 pass). The /balance endpoint only
// serves Coffer's own wallets (all empty pre-launch), so the full-scan
// path is proven here through the EXACT code the endpoint runs —
// fetchBalances from the compiled handler — against a real mainnet
// address whose holdings are established independently first:
//
//   1. getTokenLargestAccounts for the JUP mint (plain RPC, this host)
//      names the largest JUP token account + its amount.
//   2. getAccountInfo names that account's owner.
//   3. fetchBalances(owner) must return coverage.mode 'full-scan' and
//      contain that exact token account with that exact amount.
//   4. Cross-check: an independent curl-style getTokenAccountsByOwner
//      count (both programs) must equal the scan's token count.
//
// This proves the code path against real chain data. TRANSPORT NOTE:
// the handler logic runs byte-identical, but the fetch implementation
// is curl (this house's standard fetch route — the lab-service
// pattern), because keyless providers ration this VM's DIRECT egress
// IP for the heavy scan methods while the proxied curl path answers
// the same methods in the same minutes (measured 2026-11-15: node
// fetch 429/403 vs curl 200 on getTokenAccountsByOwner). Production's
// transport is Worker fetch from Cloudflare egress — measured
// separately by the live proof's coverage field.
import { fetchBalances, rpcStats } from './dist-test/src/handler.js';
import { execFile } from 'node:child_process';

function curlFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-s', '-m', '30', '-X', 'POST', url, '-H', 'content-type: application/json',
      '-w', '\n%{http_code}', '-d', init.body ?? '{}'];
    execFile('curl', args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      const nl = stdout.lastIndexOf('\n');
      const status = Number(stdout.slice(nl + 1));
      const text = stdout.slice(0, nl);
      resolve({
        ok: status >= 200 && status < 300,
        status,
        json: async () => JSON.parse(text),
      });
    });
  });
}

const RPC = process.env.PROOF_SCAN_RPC || 'https://api.mainnet-beta.solana.com';
const JUP = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];

async function rpc(method, params, url = RPC, attempts = 8) {
  // Independent establishment calls ride curl (see transport note).
  // Retry with backoff — keyless providers ration in bursts on every
  // path, just not the same path at the same time.
  let lastErr;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await curlFetch(url, { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      if (res.status === 429 || res.status >= 500) throw new Error(`rpc http ${res.status}`);
      if (!res.ok) throw new Error(`rpc http ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(`rpc error ${JSON.stringify(body.error)}`);
      return body.result;
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
    }
  }
  throw lastErr;
}

let step = 0;
function ok(name, cond, extra = '') {
  step++;
  if (!cond) { console.log(`FAIL ${step}. ${name} ${extra}`); process.exit(1); }
  console.log(`ok ${step}. ${name}${extra ? ' — ' + extra : ''}`);
}

const largest = await rpc('getTokenLargestAccounts', [JUP]);
const top = largest.value[0];
ok('largest JUP account established independently', !!top?.address, `${top.address} holds ${top.amount} raw`);
const info = await rpc('getAccountInfo', [top.address, { encoding: 'jsonParsed' }]);
const owner = info.value.data.parsed.info.owner;
ok('owner of the largest JUP account resolved', typeof owner === 'string' && owner.length >= 32, owner);

const ctx = { fetchFn: (input, init) => curlFetch(String(input), init) };
const bal = await fetchBalances(ctx, owner);
ok('fetchBalances answers through the endpoint code path', typeof bal.lamports === 'number');
ok('coverage is full-scan', bal.coverage.mode === 'full-scan', JSON.stringify(bal.coverage));
const hit = bal.tokens.find((t) => t.account === top.address);
ok('the largest JUP account is in the scan with the exact amount',
  !!hit && hit.amount === top.amount && hit.mint === JUP,
  hit ? `${hit.amount} raw JUP via ${hit.account}` : 'account missing from scan');

let independentCount = 0;
for (const programId of PROGRAMS) {
  // The count cross-check must use the one keyless provider that
  // serves this method (mainnet-beta) — with a longer patience budget.
  const res = await rpc('getTokenAccountsByOwner', [owner, { programId }, { encoding: 'jsonParsed' }], RPC, 12);
  independentCount += res.value.length;
}
ok('scan token count equals the independent count', bal.tokens.length === independentCount,
  `scan=${bal.tokens.length} independent=${independentCount}`);
console.log(`# read-layer stats for the fetchBalances read: ${JSON.stringify(rpcStats)} (httpRequests counts every upstream HTTP request the handler made; batchRequests of them carried all three calls at once)`);
const symbols = bal.tokens.filter((t) => t.symbol).length;
console.log(`# owner holds ${bal.tokens.length} token accounts across both programs; ${symbols} carry registry symbols; SOL=${bal.sol}`);
console.log(`\nSCAN PROOF COMPLETE: ${step}/${step}`);

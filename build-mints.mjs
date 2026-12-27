// Registry builder for Coffer's tracked-mint list (v2 pass, 2026-11-14).
//
// Source discipline: NO mint address is written from memory. Every entry
// is resolved from the Jupiter token index (api.jup.ag/tokens/v2/search,
// the maintained successor of the strict list), taking the first result
// whose symbol matches exactly, and then VERIFIED ON-CHAIN from this
// host: the mint account must exist, its owner must be the SPL Token or
// Token-2022 program, and its on-chain decimals must equal the index's.
// Anything that fails a check is dropped and listed on stdout.
//
// Output: src/mints.ts (generated; provenance header inside). Re-run to
// refresh: node build-mints.mjs
import { writeFileSync } from 'node:fs';

const SYMBOLS = [
  // stables + wrapped majors
  'USDC', 'USDT', 'SOL', 'PYUSD', 'EURC', 'USDS', 'USDH', 'USDe', 'FDUSD',
  'WBTC', 'ETH', 'cbBTC',
  // ecosystem majors
  'JUP', 'JTO', 'JLP', 'PYTH', 'W', 'RENDER', 'HNT', 'MOBILE', 'DRIFT',
  'KMNO', 'ORCA', 'RAY', 'MNDE', 'NOS', 'ATLAS',
  // liquid staking
  'mSOL', 'jitoSOL', 'JupSOL', 'bSOL', 'stSOL', 'INF', 'hSOL', 'vSOL',
  // widely held tokens
  'BONK', 'WIF', 'POPCAT', 'MEW', 'BOME', 'PENGU', 'FARTCOIN', 'TRUMP',
  'PNUT', 'GOAT', 'WEN', 'SAMO', 'MYRO', 'ZEREBRO', 'AI16Z', 'MOODENG',
];

const RPCS = ['https://api.mainnet-beta.solana.com', 'https://solana-rpc.publicnode.com'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  let lastErr;
  for (const url of RPCS) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!res.ok) throw new Error(`rpc http ${res.status}`);
      const body = await res.json();
      if (body.error) throw new Error(`rpc error ${JSON.stringify(body.error)}`);
      return body.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

// Resumable: Jupiter's public search rations bursts (429), so resolved
// hits are cached across runs and lookups retry with backoff.
// SELECTION RULE (v4): normalize symbols by stripping a leading '$'
// (the canonical dogwifhat trades as '$WIF', canonical Myro as
// '$MYRO' — exact match on the raw symbol excluded both and crowned
// pump.fun namesakes). Among normalized-exact hits prefer HIGHEST
// HOLDER COUNT, then Jupiter-verified, then market cap. Measured
// reason: real distribution is the one signal copycats can't fake —
// canonical $MYRO holds 46,068 holders vs its 2026 namesake's 1,305
// (the namesake even carries a 'verified' tag and 10x the faded
// original's market cap, so verification and size both pick wrong;
// first-hit picked wrong too).
import { readFileSync, existsSync } from 'node:fs';
const CACHE_PATH = '/tmp/coffer-mints-cache-v4.json';
const cache = existsSync(CACHE_PATH) ? JSON.parse(readFileSync(CACHE_PATH, 'utf8')) : {};
const resolved = [];
const dropped = [];
for (const symbol of SYMBOLS) {
  if (cache[symbol]) { resolved.push(cache[symbol]); continue; }
  try {
    let hits = null;
    for (let attempt = 0; attempt < 4 && !hits; attempt++) {
      if (attempt > 0) await sleep([4_000, 10_000, 20_000][attempt - 1]);
      const res = await fetch(`https://api.jup.ag/tokens/v2/search?query=${encodeURIComponent(symbol)}`);
      if (res.status === 429) continue;
      if (!res.ok) throw new Error(`jup http ${res.status}`);
      hits = await res.json();
    }
    if (!hits) throw new Error('jup 429 after retries');
    const norm = (s) => String(s).replace(/^\$/, '').toLowerCase();
    const exact = hits.filter((h) => norm(h.symbol) === norm(symbol));
    if (!exact.length) { dropped.push(`${symbol}: no exact-symbol hit`); continue; }
    exact.sort((a, b) =>
      (b.holderCount ?? 0) - (a.holderCount ?? 0) ||
      Number(b.isVerified === true) - Number(a.isVerified === true) ||
      (b.mcap ?? 0) - (a.mcap ?? 0));
    const hit = exact[0];
    const entry = { symbol, mint: hit.id, decimals: hit.decimals, name: hit.name, mcap: hit.mcap ?? null, verified: hit.isVerified === true, holders: hit.holderCount ?? null };
    cache[symbol] = entry;
    writeFileSync(CACHE_PATH, JSON.stringify(cache, null, 2));
    resolved.push(entry);
  } catch (e) {
    dropped.push(`${symbol}: ${e.message}`);
  }
  await sleep(900);
}

// On-chain verification in batches of 50 (getMultipleAccounts ceiling 100).
const verified = [];
for (let i = 0; i < resolved.length; i += 50) {
  const batch = resolved.slice(i, i + 50);
  const result = await rpc('getMultipleAccounts', [batch.map((r) => r.mint), { encoding: 'jsonParsed' }]);
  batch.forEach((entry, j) => {
    const acct = result.value[j];
    if (!acct) { dropped.push(`${entry.symbol}: mint account missing on-chain`); return; }
    const owner = acct.owner;
    const program = owner === 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' ? 'token'
      : owner === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' ? 'token-2022' : null;
    if (!program) { dropped.push(`${entry.symbol}: owner is ${owner}, not a token program`); return; }
    const chainDecimals = acct.data?.parsed?.info?.decimals;
    if (chainDecimals !== entry.decimals) {
      dropped.push(`${entry.symbol}: decimals mismatch index=${entry.decimals} chain=${chainDecimals}`);
      return;
    }
    verified.push({ ...entry, program });
  });
}

verified.sort((a, b) => a.symbol.localeCompare(b.symbol));
const today = new Date().toISOString().slice(0, 10);
const lines = verified.map((v) =>
  `  { mint: '${v.mint}', symbol: '${v.symbol}', decimals: ${v.decimals}, program: '${v.program}' },`);
const out = `// GENERATED by build-mints.mjs on ${today} — do not hand-edit.
// Source: Jupiter token index (api.jup.ag/tokens/v2/search); per
// symbol, the canonical mint is selected among exact-symbol hits
// ('$'-prefix normalized) by holder count, then verification, then
// market cap — see build-mints.mjs for why. Every mint is then
// verified on-chain from the build host (account exists, owner is
// the SPL Token or Token-2022 program, on-chain decimals equal the
// index's). ${verified.length} mints.
// Refresh: node build-mints.mjs
export interface TrackedMint {
  mint: string;
  symbol: string;
  decimals: number;
  /** Which token program the mint belongs to — ATA derivation differs. */
  program: 'token' | 'token-2022';
}

export const TRACKED_MINTS: TrackedMint[] = [
${lines.join('\n')}
];
`;
writeFileSync(new URL('./src/mints.ts', import.meta.url), out);
console.log(`verified ${verified.length}/${SYMBOLS.length}`);
for (const d of dropped) console.log(`dropped: ${d}`);
const t22 = verified.filter((v) => v.program === 'token-2022');
console.log(`token-2022 mints: ${t22.length}${t22.length ? ' (' + t22.map((v) => v.symbol).join(', ') + ')' : ''}`);

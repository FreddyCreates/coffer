// CORE — cross-door live proof of the family purse + passport
// identity, Coffer side, against the REAL relay (the Medinatech door,
// same relay state as vault.pocketnova.app) and the REAL Coffer door.
//
// Proves: a fresh passport identity links BOTH doors to the SAME
// deterministic purse (forgery refused on the Coffer side too); one
// operator top-up credits the purse once (replay 0); a VaultNet send
// draws the free allotment first (purse untouched); Coffer requests
// past Coffer's free month draw the SAME purse; all three views
// (relay usage, Coffer usage, relay internal state) agree to the
// unit at every checkpoint; at zero the Coffer door refuses with 402
// INSUFFICIENT_BALANCE and does NOT serve, and the relay refuses a
// vaultnet-tagged internal draw at the same zero; a signed unlink
// detaches Coffer (usage blocks gone, gate disarmed, the refused
// vault provably never created) while the VaultNet side stays linked.
//
// HONEST SPLIT (the CORE design's own): a live VaultNet SEND refused
// at zero cannot be produced here — the fresh account still holds
// 999 of its 1,000 free messages and the relay caps sends at
// 600/hour/key. That leg (send → purse draw past free → 402) stands
// on the relay worker battery (worker/test/purse.test.ts) against
// the exact deployed handler, plus the vaultnet-tagged internal-draw
// 402 at the shared zero in step 15 below.
//
// No key material is printed. Exit code 0 only if every step passes.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const V = process.env.VAULT_TREE ?? '/home/hatch/workspace/.worktrees/vault-core';
const { NodeCryptoProvider } = await import(`${V}/dist/src/crypto-node.js`);
const { generateIdentity, publicBundleOf, signRegistration, sealEnvelope } = await import(`${V}/dist/src/net/index.js`);
const { NetClient } = await import(`${V}/host/dist/host/src/net-client.js`);
const { ed25519 } = require(`${V}/node_modules/@noble/curves/ed25519.js`);

const RELAY = 'https://vaultnet.medinatechlabs.net';
const COFFER = 'https://coffer.pocketnova.app';
const relayOperator = readFileSync(join(homedir(), '.vault-novapocket', 'api.key'), 'utf8').trim();
const cofferOperator = readFileSync(join(homedir(), '.pocketnova-wallets', 'operator.key'), 'utf8').trim();
const purseSecret = readFileSync(join(homedir(), '.vault-novapocket', 'purse-secret'), 'utf8').trim();
const crypto = new NodeCryptoProvider();

let step = 0;
const ok = (what) => console.log(`ok ${++step}: ${what}`);
const note = (what) => console.log(`note: ${what}`);
const assert = (cond, msg) => { if (!cond) throw new Error(`ASSERT FAILED: ${msg}`); };
const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const signWith = (id, text) =>
  Buffer.from(ed25519.sign(new TextEncoder().encode(text), Buffer.from(id.ed25519Secret, 'base64'))).toString('base64');
const linkText = (userId, product, ref) => `vaultnet-family-link/v1\n${userId}\n${product}\n${ref}`;
const unlinkText = (userId, product, ref) => `vaultnet-family-unlink/v1\n${userId}\n${product}\n${ref}`;
const identityPurseId = (userId) => `purse_${sha256hex(userId).slice(0, 16)}`;

async function rawApi(base, method, path, { auth, secret, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (auth) headers.authorization = `Bearer ${auth}`;
  if (secret) headers['x-purse-secret'] = secret;
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, json };
}

/** Run `n` tasks with bounded concurrency. This host's egress adds
 *  seconds of latency per request; sequential volume phases (the
 *  1,000-request free-month burn) would take over an hour, while the
 *  doors' own rate buckets (300 reads/min/key) leave ample room for
 *  a pool of 10. Assertions run after each phase, on read-back state. */
async function pool(n, concurrency, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, n) }, async () => {
    while (next < n) {
      const i = next++;
      await task(i);
    }
  });
  await Promise.all(workers);
}
const relayApi = (m, p, o) => rawApi(RELAY, m, p, o);

// Coffer account-key calls are paced under Coffer's per-key read
// bucket (300/min): at most 280 authenticated calls per rolling 60 s.
const callTimes = [];
async function cofferApi(method, path, { auth, body } = {}) {
  if (auth) {
    for (;;) {
      const nowMs = Date.now();
      while (callTimes.length && nowMs - callTimes[0] > 60_000) callTimes.shift();
      if (callTimes.length < 280) break;
      await sleep(callTimes[0] + 60_500 - nowMs);
    }
    callTimes.push(Date.now());
  }
  return rawApi(COFFER, method, path, { auth, body });
}

const suffix = Math.random().toString(36).slice(2, 8);

// 1. Health on both doors.
{
  const r = await relayApi('GET', '/health');
  assert(r.status === 200, `relay health ${r.status}`);
  const c = await cofferApi('GET', '/health');
  assert(c.status === 200 && c.json.ok === true, `coffer health ${c.status}`);
  ok('GET /health on both doors');
}

// 2. Fresh accounts on both doors (operator-issued).
const acct = await relayApi('POST', '/v1/accounts', { auth: relayOperator, body: { label: `core-cross-${suffix}` } });
assert(acct.status === 200 && typeof acct.json.key === 'string', `relay account ${acct.status}`);
const acctKey = acct.json.key;
const acctRef = sha256hex(acctKey);
const coff = await cofferApi('POST', '/v1/keys', { auth: cofferOperator, body: { account: `core-cross-${suffix}` } });
assert(coff.status === 201 && typeof coff.json.api_key === 'string', `coffer account ${coff.status} ${JSON.stringify(coff.json)}`);
const cofferKey = coff.json.api_key;
const cofferAccountId = coff.json.account_id;
ok(`fresh accounts: relay metered account + Coffer account ${cofferAccountId}`);

// 3. Fresh passport identity, registered on the relay.
const holder = generateIdentity(crypto, `x${suffix}`);
{
  const r = await relayApi('POST', '/net/register', {
    auth: relayOperator,
    body: { ...publicBundleOf(holder), sig: signRegistration(crypto, holder) },
  });
  assert(r.status === 200, `register ${r.status} ${JSON.stringify(r.json)}`);
  ok(`passport identity registered (${holder.userId})`);
}

// 4. Pre-link usage views carry no purse/identity blocks on either door.
{
  const ru = await relayApi('GET', '/v1/usage', { auth: acctKey });
  assert(ru.json.purse === undefined && ru.json.identity === undefined, 'relay usage pre-link must be clean');
  const cu = await cofferApi('GET', '/v1/usage', { auth: cofferKey });
  assert(cu.status === 200 && cu.json.purse === undefined && cu.json.identity === undefined,
    `coffer usage pre-link must be clean: ${JSON.stringify(cu.json)}`);
  ok('pre-link: neither usage view carries purse/identity blocks');
}

// 5. Forgery refused on the COFFER side (the holder's link statement
//    signed by any other key).
{
  const attacker = generateIdentity(crypto, `evil${suffix}`);
  const forged = signWith(attacker, linkText(holder.userId, 'coffer', cofferAccountId));
  const r = await cofferApi('POST', '/v1/link', { auth: cofferKey, body: { userId: holder.userId, sig: forged } });
  assert(r.status === 400, `forged coffer link should be 400, got ${r.status} ${JSON.stringify(r.json)}`);
  const cu = await cofferApi('GET', '/v1/usage', { auth: cofferKey });
  assert(cu.json.purse === undefined, 'account must stay unlinked after a forgery attempt');
  ok('forged link signature refused on the Coffer door (400); account stayed unlinked');
}

// 6. Link the VaultNet side (holder route).
const expectedPurse = identityPurseId(holder.userId);
{
  const sig = signWith(holder, linkText(holder.userId, 'vaultnet', acctRef));
  const r = await relayApi('POST', '/v1/link', { auth: acctKey, body: { userId: holder.userId, sig } });
  assert(r.status === 200 && r.json.purseId === expectedPurse, `relay link ${r.status} ${JSON.stringify(r.json)}`);
  ok(`VaultNet side linked → identity purse ${expectedPurse}`);
}

// 7. Link the Coffer side — the SAME purse.
{
  const sig = signWith(holder, linkText(holder.userId, 'coffer', cofferAccountId));
  const r = await cofferApi('POST', '/v1/link', { auth: cofferKey, body: { userId: holder.userId, sig } });
  assert(r.status === 200 && r.json.ok === true, `coffer link ${r.status} ${JSON.stringify(r.json)}`);
  assert(r.json.purse?.purseId === expectedPurse, `coffer purse ${JSON.stringify(r.json.purse)} != ${expectedPurse}`);
  assert(r.json.identity?.userId === holder.userId && r.json.identity?.linked === true, 'coffer link identity block');
  ok('Coffer side linked → the SAME identity purse (one purse, keyed to the passport)');
}

// 8. One operator top-up credits the purse ONCE; replay credits 0.
const payRef = `core-cross-topup-${suffix}-` + 'y'.repeat(24);
{
  const r = await relayApi('POST', '/v1/topup', { auth: relayOperator, body: { key: acctKey, messages: 60, paymentRef: payRef } });
  assert(r.status === 200 && r.json.creditedTo === 'purse' && r.json.purseBalance === 60,
    `topup ${r.status} ${JSON.stringify(r.json)}`);
  const replay = await relayApi('POST', '/v1/topup', { auth: relayOperator, body: { key: acctKey, messages: 60, paymentRef: payRef } });
  assert(replay.status === 200 && replay.json.duplicate === true && replay.json.credited === 0,
    `replay ${JSON.stringify(replay.json)}`);
  ok('top-up credited the shared purse once (60); replay credited 0');
}

// 9. All three views agree at 60 / 0 / 0.
async function assertViewsAgree(balance, drawnByCoffer, where) {
  const ru = await relayApi('GET', '/v1/usage', { auth: acctKey });
  assert(ru.json.purse?.balance === balance && ru.json.purse?.drawnByCoffer === drawnByCoffer &&
    ru.json.purse?.drawnByVaultnet === 0 && ru.json.identity?.userId === holder.userId,
    `${where}: relay usage ${JSON.stringify(ru.json.purse)}`);
  const cu = await cofferApi('GET', '/v1/usage', { auth: cofferKey });
  assert(cu.json.purse?.balance === balance && cu.json.purse?.drawnByCoffer === drawnByCoffer &&
    cu.json.purse?.drawnByVaultnet === 0 && cu.json.purse?.shared === true &&
    cu.json.identity?.userId === holder.userId,
    `${where}: coffer usage ${JSON.stringify(cu.json.purse)}`);
  const st = await relayApi('POST', '/v1/purse/state', {
    secret: purseSecret,
    body: { product: 'coffer', accountRef: cofferAccountId },
  });
  assert(st.json.linked === true && st.json.balance === balance && st.json.drawnByCoffer === drawnByCoffer &&
    st.json.totalDrawn === drawnByCoffer, `${where}: relay state ${JSON.stringify(st.json)}`);
}
await assertViewsAgree(60, 0, 'after top-up');
ok('relay usage + Coffer usage + relay state agree: balance 60, drawnByCoffer 0, drawnByVaultnet 0');

// 10. A real VaultNet send draws the FREE allotment first.
{
  const rcpt = generateIdentity(crypto, `rcpt${suffix}`);
  const reg = await relayApi('POST', '/net/register', {
    auth: relayOperator,
    body: { ...publicBundleOf(rcpt), sig: signRegistration(crypto, rcpt) },
  });
  assert(reg.status === 200, `recipient register ${reg.status}`);
  const client = new NetClient({ baseUrl: RELAY, apiKey: acctKey });
  await client.send(await sealEnvelope(crypto, holder, publicBundleOf(rcpt), 'message', { text: 'core cross-door proof send' }));
  const ru = await relayApi('GET', '/v1/usage', { auth: acctKey });
  assert(ru.json.totalSent === 1 && ru.json.freeUsed === 1 && ru.json.purse?.balance === 60,
    `after send: totalSent ${ru.json.totalSent}, freeUsed ${ru.json.freeUsed}, purse ${ru.json.purse?.balance}`);
  ok('real VaultNet send relayed; free allotment drew first (shared purse still 60)');
}

// 11. Burn Coffer's free month with counted reads (each is a real
//     authenticated request against the live door). Pooled: the
//     authoritative count is read back after every wave, so a
//     retried or ambiguous call can never skew the phase.
{
  const burnOne = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await cofferApi('GET', '/v1/wallets?limit=1', { auth: cofferKey });
        if (r.status === 200) return;
        if (r.status !== 429 && r.status < 500) throw new Error(`burn read → ${r.status}`);
      } catch (e) {
        if (attempt === 2) throw e;
      }
      await sleep(2_000);
    }
  };
  let count = (await cofferApi('GET', '/v1/usage', { auth: cofferKey })).json.requests;
  while (count < 1000) {
    await pool(Math.min(120, 1000 - count), 10, burnOne);
    count = (await cofferApi('GET', '/v1/usage', { auth: cofferKey })).json.requests;
  }
  ok(`Coffer free month spent (usage count at ${count}); purse untouched so far`);
  await assertViewsAgree(60, 0, 'after free burn');
}

// 12. Ten Coffer requests past free draw the SAME purse.
{
  await pool(10, 10, async (i) => {
    const r = await cofferApi('GET', '/v1/wallets?limit=1', { auth: cofferKey });
    assert(r.status === 200, `draw read ${i} → ${r.status} ${JSON.stringify(r.json)}`);
  });
  await assertViewsAgree(50, 10, 'after 10 coffer draws');
  ok('10 Coffer requests past free drew the shared purse: 60 → 50; all views agree, drawnByCoffer 10');
}

// 13. Drain the purse to zero through the Coffer door.
{
  await pool(50, 10, async (i) => {
    const r = await cofferApi('GET', '/v1/wallets?limit=1', { auth: cofferKey });
    assert(r.status === 200, `drain read ${i} → ${r.status}`);
  });
  await assertViewsAgree(0, 60, 'after drain');
  ok('purse drained to exactly 0 through Coffer draws (drawnByCoffer 60); all views agree at zero');
}

// 14. At zero, Coffer refuses 402 INSUFFICIENT_BALANCE and does NOT serve.
{
  const probe = await cofferApi('POST', '/v1/vaults', { auth: cofferKey, body: { name: 'cross-proof-must-not-exist' } });
  assert(probe.status === 402 && probe.json.code === 'INSUFFICIENT_BALANCE',
    `zero probe should be 402 INSUFFICIENT_BALANCE, got ${probe.status} ${JSON.stringify(probe.json)}`);
  const read = await cofferApi('GET', '/v1/wallets?limit=1', { auth: cofferKey });
  assert(read.status === 402 && read.json.code === 'INSUFFICIENT_BALANCE',
    `zero read should be 402, got ${read.status}`);
  ok('at zero: Coffer write AND read refused 402 INSUFFICIENT_BALANCE, not served');
}

// 15. The same zero refuses a vaultnet-tagged draw on the relay's
//     internal path (the shared purse is one balance for both doors).
{
  const r = await relayApi('POST', '/v1/purse/draw', {
    secret: purseSecret,
    body: { product: 'vaultnet', accountRef: acctRef, units: 1, idem: `core-cross-zero-${suffix}` },
  });
  assert(r.status === 402 && r.json.code === 'INSUFFICIENT_BALANCE',
    `vaultnet draw at zero should be 402, got ${r.status} ${JSON.stringify(r.json)}`);
  ok('at the same zero: relay refuses a vaultnet-tagged draw (402) — one balance, both doors');
  note('a live VaultNet SEND at zero needs the account\u2019s 999 remaining free messages drained (600 sends/hour cap) — that leg stands on the relay worker battery against the exact deployed handler; see the header.');
}

// 16. Signed unlink detaches Coffer; the refused vault never existed;
//     the VaultNet side stays linked to the (empty) identity purse.
{
  const sig = signWith(holder, unlinkText(holder.userId, 'coffer', cofferAccountId));
  const r = await cofferApi('POST', '/v1/unlink', { auth: cofferKey, body: { userId: holder.userId, sig } });
  assert(r.status === 200 && r.json.ok === true, `coffer unlink ${r.status} ${JSON.stringify(r.json)}`);
  const cu = await cofferApi('GET', '/v1/usage', { auth: cofferKey });
  assert(cu.json.purse === undefined && cu.json.identity === undefined,
    `coffer usage after unlink must be clean: ${JSON.stringify(Object.keys(cu.json))}`);
  const vaults = await cofferApi('GET', '/v1/vaults', { auth: cofferKey });
  assert(vaults.status === 200, `post-unlink vault list ${vaults.status} (gate must be disarmed)`);
  const names = (vaults.json.vaults ?? []).map((v) => v.name);
  assert(!names.includes('cross-proof-must-not-exist'), `the 402-refused vault must not exist: ${JSON.stringify(names)}`);
  const st = await relayApi('POST', '/v1/purse/state', {
    secret: purseSecret,
    body: { product: 'coffer', accountRef: cofferAccountId },
  });
  assert(st.json.linked === false, `relay state after unlink ${JSON.stringify(st.json)}`);
  const ru = await relayApi('GET', '/v1/usage', { auth: acctKey });
  assert(ru.json.identity?.userId === holder.userId && ru.json.purse?.balance === 0,
    `vaultnet side must stay linked: ${JSON.stringify(ru.json.purse)}`);
  const audit = await cofferApi('GET', '/v1/audit/export', { auth: cofferKey });
  const events = (audit.json.entries ?? []).map((e) => e.event);
  assert(events.includes('account.linked') && events.includes('account.unlinked'),
    `coffer audit must chain the link + unlink: ${events.join(',')}`);
  ok('signed unlink detached Coffer (usage clean, gate disarmed, refused vault never created, audit chained); VaultNet side still linked');
}

console.log(JSON.stringify({ PROOF: 'PASSED', steps: step, purseId: expectedPurse, holder: holder.userId, cofferAccount: cofferAccountId }));

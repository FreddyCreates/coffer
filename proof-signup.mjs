// Coffer go-live proof — the PUBLIC door, end to end, against live.
//   node proof-signup.mjs
// Steps: well-known discovery -> pricing carries signup -> public
// signup (no operator key) -> wallet create with the new key ->
// wallet read back -> usage counted. The minted key is used only
// in-process and never printed; the account/wallet ids are printed
// (they are not secrets). Exits non-zero on the first failed step.
const BASE = 'https://coffer.pocketnova.app';
let step = 0;
function ok(cond, label, extra = '') {
  step++;
  if (!cond) {
    console.log(`FAIL ${step}. ${label} ${extra}`);
    process.exit(1);
  }
  console.log(`ok ${step}. ${label}`);
}
async function j(method, path, { bearer, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let value = null;
  try { value = await res.json(); } catch { /* non-JSON */ }
  return { status: res.status, value, headers: res.headers };
}

const wk = await j('GET', '/.well-known/coffer.json');
ok(wk.status === 200, 'well-known discovery answers 200', `got ${wk.status}`);
ok(wk.value?.service === 'coffer', 'discovery names the service');
ok(wk.value?.signup?.path === '/v1/signup', 'discovery carries the signup door');
ok(wk.value?.pricing?.liveCharging === false, 'discovery keeps liveCharging false (honest label)');
ok(Array.isArray(wk.value?.wallet_types) && wk.value.wallet_types.length === 8, 'discovery lists 8 wallet types');
ok((wk.headers.get('access-control-allow-origin') ?? '') === '*', 'discovery is CORS-open');

const pricing = await j('GET', '/v1/pricing');
ok(pricing.status === 200 && pricing.value?.signup?.path === '/v1/signup', 'pricing carries the signup door');

const su = await j('POST', '/v1/signup', { body: { name: `go-live proof ${new Date().toISOString()}` } });
ok(su.status === 201, 'public signup mints without any operator key', `got ${su.status} ${JSON.stringify(su.value)?.slice(0, 200)}`);
const key = su.value?.api_key;
const accountId = su.value?.account_id;
ok(typeof key === 'string' && key.startsWith('sk_wal_'), 'signup returned a one-time API key');
console.log(`    account: ${accountId}`);

const created = await j('POST', '/v1/wallets', { bearer: key, body: { type: 'operational', label: 'go-live proof wallet' } });
ok(created.status === 201, 'new key creates a wallet', `got ${created.status}`);
const walletId = created.value?.id;
console.log(`    wallet: ${walletId} address: ${created.value?.address}`);

const back = await j('GET', `/v1/wallets/${walletId}`, { bearer: key });
ok(back.status === 200 && back.value?.id === walletId, 'wallet reads back under the new key');

const usage = await j('GET', '/v1/usage', { bearer: key });
ok(usage.status === 200 && usage.value?.requests >= 2, 'usage counted the new account', JSON.stringify(usage.value)?.slice(0, 160));
ok(usage.value?.pricing?.liveCharging === false, 'usage keeps liveCharging false');

const landing = await fetch(BASE + '/');
const landingText = await landing.text();
ok(landing.status === 200 && landingText.includes('/v1/signup'), 'landing sells the one-call signup');

console.log(`PROOF-SIGNUP COMPLETE — ${step}/${step} steps passed`);

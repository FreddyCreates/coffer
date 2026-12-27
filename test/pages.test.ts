// Page tests — the web surface's invariants. The pages are static
// files served by index.ts, so these read the sources and pin the
// things that must never drift: the /app route is wired, the settled
// copy (positioning line, signing boundary, liveCharging OFF, limits)
// survives design passes verbatim in substance, and the console's
// safety rules hold (key in localStorage only, no external scripts,
// pricing read live — never hardcoded, honest link-state copy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The battery runs this file compiled (dist-test/test/), so the repo
// root is two levels up there and one level up from test/ directly.
const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = [join(HERE, '..', '..', 'src'), join(HERE, '..', 'src')]
  .find((p) => readFileSync(join(p, 'index.ts'), 'utf8').length > 0) as string;
const read = (name: string) => readFileSync(join(SRC, name), 'utf8');

const index = read('index.ts');
const landing = read('landing.html');
const docs = read('docs.html');
const app = read('app.html');
const kit = read('coffer-kit.txt');

test('pages: /app is routed to the console page under the page CSP', () => {
  assert.match(index, /from '\.\/app\.html'/);
  assert.match(index, /url\.pathname === '\/app' \|\| url\.pathname === '\/app\/'/);
  assert.match(index, /pageResponse\(APP\)/);
  // the script name is the state-bearing one — renaming orphans the DO
  assert.ok(!index.includes('coffer-wallets'), 'worker code must not rename the script');
});

test('pages: console reads pricing live and hardcodes no rate', () => {
  assert.ok(app.includes("'/v1/pricing'"), 'console must fetch /v1/pricing');
  assert.ok(!app.includes('$0.25'), 'console must not hardcode the $0.25 rate');
  assert.ok(!app.includes('usdcPer1000Requests:'), 'console must not restate the pricing config');
  assert.ok(app.includes('usdcPer1000Requests'), 'console renders the live pricing fields');
});

test('pages: console key handling — browser storage only, forget wipes', () => {
  assert.ok(app.includes("localStorage.setItem(LS_KEY"), 'key persists to localStorage');
  assert.ok(app.includes('localStorage.removeItem(LS_KEY)'), 'forget key wipes localStorage');
  assert.ok(app.includes('Forget key'));
  assert.ok(!/<script[^>]+src=/.test(app), 'no external scripts in the console');
  assert.ok(!app.includes('sessionStorage'), 'no second storage surface');
  // the key is sent only as the API bearer, same origin
  assert.ok(app.includes("authorization: 'Bearer ' + key"));
});

test('pages: console drives the real flows — confirm-gated export/delete, coverage, 402', () => {
  assert.ok(app.includes("confirm: 'EXPORT'"), 'key export uses the confirm flow');
  assert.ok(app.includes("confirm: 'DELETE'"), 'deletes use the tombstone confirm flow');
  assert.ok(app.includes('full-scan') && app.includes('registry'), 'coverage modes are rendered');
  assert.ok(app.includes('INSUFFICIENT_BALANCE'), '402 renders as a not-served state');
  assert.ok(app.includes('/v1/admin/overview'), 'operator view reads the aggregate endpoint');
  assert.ok(app.includes('/v1/wallets/batch'), 'batch creation is wired');
  assert.ok(app.includes('/audit/export'), 'audit export download is wired');
});

test('pages: console renders the read-layer cache label — a cached read is never shown as live', () => {
  // the API labels cache-served balances in coverage (source 'cache'
  // + age_seconds); the console must surface that label, on the
  // wallet cards and in the balance detail view
  assert.ok(app.includes("coverage.source === 'cache'"), 'cache source is checked before rendering');
  assert.ok(app.includes("'cached · ' + b.data.coverage.age_seconds + 's'"), 'wallet card shows the cached-age tag');
  assert.ok(app.includes('Served from a cached read'), 'detail view names the cached read and its age');
  assert.ok(app.includes('age_seconds'), 'the age comes from the API coverage, not a local guess');
});

test('pages: console link state is honest — shown, never faked', () => {
  assert.ok(app.includes('cannot be done from this console'), 'link limitation is stated');
  assert.ok(app.includes('not linked'), 'unlinked state is rendered');
  // the console must never call the link/unlink endpoints itself:
  // linking requires the passport identity signature, made elsewhere
  assert.ok(!app.includes("'/v1/link'"), 'console does not call /v1/link');
  assert.ok(!app.includes("'/v1/unlink'"), 'console does not call /v1/unlink');
});

test('pages: landing keeps the settled copy — family line, signing boundary, charging off, limits', () => {
  assert.ok(landing.includes('Coffer is the custody API'), 'positioning line present');
  assert.ok(landing.includes('not the Vault passport'), 'family distinction present');
  assert.ok(landing.includes('Siblings:'), 'siblings line present');
  assert.ok(landing.includes('It signs only inside Coffer'), 'hero signing line present');
  assert.ok(landing.includes('Coffer signs inside Coffer, under each wallet'), 'signing boundary present');
  assert.ok(landing.includes('live charging is off'), 'liveCharging OFF stated');
  assert.ok(landing.includes('Wallets per account') && landing.includes('100'), 'limits table: wallets');
  assert.ok(landing.includes('20</code> wallets per call'), 'limits table: batch');
  assert.ok(landing.includes('href="/app"'), 'landing doors into the console');
});

test('pages: the wallet types are covered on every surface, with their refusals named', () => {
  // console: type gallery + families + per-type export truth
  assert.ok(app.includes('/v1/hd-families'), 'console drives the family routes');
  for (const t of ['watch', 'hd', 'evm', 'multisig', 'burner', 'nested']) {
    assert.ok(app.includes("'" + t + "'"), 'console knows type ' + t);
  }
  assert.ok(app.includes('Slide to export'), 'export is slide-confirmed in the redesign');
  assert.ok(app.includes('refused by design'), 'console renders the no-secret export refusal');
  assert.ok(app.includes('EXPORT_NOT_APPLICABLE'), 'console names the refusal code');
  assert.ok(app.includes('Squads'), 'console labels the multisig record honestly');
  // landing: all twenty-seven types presented, limits updated truthfully
  // (the count pin moves with the catalogue: 14 → 15 with the
  // fee-sponsor type → 16 with private, merged 2026-12-10 → 18 on
  // the ship line (deep + utility escrow) → 23 with the catalogue
  // merge: smart/session/bitcoin + inheritance/paper, 2026-12-22
  // → 26 with the private-transfer slate: burner-v2, money-burner,
  // envelope, staging merge 2026-12-24 → 27 with receive,
  // receive-privacy merge 2026-12-25)
  assert.ok(landing.includes('Twenty-seven wallet types'), 'landing presents twenty-seven types');
  assert.ok(landing.includes('The wallet that can’t be found'), 'landing presents the private type');
  assert.ok(landing.includes('id="proof"'), 'landing carries the proof section');
  assert.ok(landing.includes('PRIVATE_SPEND_NOT_BUILT'), 'landing names the private spend refusal plainly');
  assert.ok(landing.includes('id="platform"'), 'landing carries the platform section');
  assert.ok(landing.includes('wallet widget'), 'landing presents the wallet widget');
  assert.ok(landing.includes('ONRAMP_NOT_CONFIGURED'), 'landing labels the fiat gate plainly');
  assert.ok(landing.includes('Chrome Web Store listing is pending'), 'landing labels the store gate plainly');
  assert.ok(landing.includes('Russian doll'), 'landing presents the nested type');
  assert.ok(landing.includes('no secret at all'), 'landing states the no-secret types plainly');
  assert.ok(landing.includes('HD families per account') && landing.includes('25'), 'landing limits: families');
  // docs: the full semantics — derivation, record-only multisig, TTL, refusal code
  assert.ok(docs.includes('SLIP-0010'), 'docs specify the HD derivation');
  assert.ok(docs.includes('Squads v4'), 'docs name the multisig derivation');
  assert.ok(docs.includes('EXPORT_NOT_APPLICABLE'), 'docs name the export refusal code');
  assert.ok(docs.includes('wallet_types'), 'docs describe the served type catalogue');
  assert.ok(docs.includes('EIP-55'), 'docs specify the EVM address form');
  assert.ok(docs.includes('wallet.expired'), 'docs cover burner expiry');
});

test('pages: docs keep the settled copy — vault clarifier, signing boundary, console section', () => {
  assert.ok(docs.includes('A Coffer vault is an API secret store under your account key'), 'vault clarifier present');
  assert.ok(docs.includes('not a <a href="https://vault.pocketnova.app">Vault</a> passport'), 'family distinction present');
  assert.ok(docs.includes('Coffer signs inside Coffer, under the'), 'signing boundary note present');
  assert.ok(docs.includes('id="signing"'), 'docs carry the signing section');
  assert.ok(docs.includes('/v1/wallets/:id/sign-transaction'), 'docs document the sign door');
  assert.ok(docs.includes('liveCharging: false'), 'liveCharging OFF stated');
  assert.ok(docs.includes('id="console"'), 'console section exists');
  assert.ok(docs.includes('href="/app"'), 'docs door into the console');
});

test('pages: go-live sell surface — one-call signup, discovery, agent door, honest labels', () => {
  assert.ok(landing.includes('get an API key in one call'), 'landing leads with the one-call key');
  assert.ok(landing.includes('/v1/signup'), 'landing shows the real signup curl');
  assert.ok(landing.includes('/.well-known/coffer.json'), 'landing links the discovery document');
  assert.ok(!landing.includes('API keys are operator-issued'), 'stale operator-only copy is gone from landing');
  assert.ok(docs.includes('/v1/signup'), 'docs document the signup door');
  assert.ok(docs.includes('/.well-known/coffer.json'), 'docs document discovery');
  assert.ok(docs.includes('id="agent-door"'), 'docs carry the agent-door section');
  assert.ok(!docs.includes('There is no public sign-up'), 'stale no-signup copy is gone from docs');
  assert.ok(index.includes('/.well-known/coffer.json'), 'index routes the well-known document');
  assert.ok(index.includes('cofferDiscovery()'), 'well-known is built from the handler discovery object');
});

test('pages: production console — five role types, signing room, policy, funding and audit verification are wired', () => {
  for (const t of ['trading', 'transfer', 'treasury', 'bank', 'neobank']) {
    assert.ok(app.includes(t + ': { chain:'), 'console gallery knows production type ' + t);
  }
  assert.ok(app.includes("['signing', 'Signing', 'shield']"), 'Signing room in the IA');
  assert.ok(app.includes('/v1/sign-requests?status=pending'), 'console reads the pending approvals queue');
  assert.ok(app.includes("/approve'") || app.includes("/approve',"), 'console wires approval decisions');
  assert.ok(app.includes("/refuse'") || app.includes("/refuse',"), 'console wires refusal decisions');
  assert.ok(app.includes('/sign-message'), 'console wires the sign-message door');
  assert.ok(app.includes('/policy'), 'console wires the wallet policy door');
  assert.ok(app.includes('NO BACKUP'), 'funded production wallets show the backup warning');
  assert.ok(app.includes('/deposit-link'), 'console wires Solana Pay deposit links');
  assert.ok(app.includes('/deposits/sync'), 'console wires deposit detection');
  assert.ok(app.includes('/v1/audit/verify'), 'console wires audit-chain verification');
  assert.ok(app.includes('acknowledge_funded: true'), 'funded delete requires explicit acknowledgement');
  assert.ok(app.includes('Scopes for the next key'), 'key mint exposes capability scopes');
  assert.ok(app.includes('Per-trader nests'), 'keys room explains per-trader nests');
});

test('pages: never-lose-a-wallet — recovery state rides every wallet record in the console', () => {
  // Card tags: every secret-holding active wallet shows its state —
  // unprotected on ANY network (the old tag skipped devnet), the
  // export path distinguished, and recovery-bound wallets say so.
  assert.ok(app.includes("w.backup.status === 'unprotected' && w.holds_secret && w.status === 'active'"), 'NO BACKUP tag is not network-gated');
  assert.ok(app.includes("'recovery bound'"), 'account-recovery wallets carry a recovery bound tag');
  assert.ok(app.includes("'backed up · family seed'"), 'family-seed coverage is named distinctly from key export');
  // Wallets window strip: account-wide recovery counts from the
  // overview's backup block, with the account binding state.
  assert.ok(app.includes('with no recovery path'), 'wallets window shows the unprotected count');
  assert.ok(app.includes('account recovery wallet: '), 'wallets window shows whether a recovery wallet is bound');
  assert.ok(app.includes('b.recovery_wallet_bound'), 'strip reads the overview backup block');
  // Detail panel: the Recovery panel names the actual path(s) from
  // backup.via, and no-secret wallets say there is nothing to lose.
  assert.ok(app.includes("h('h3', null, 'Recovery')"), 'wallet detail has a Recovery panel');
  assert.ok(app.includes("via.includes('account_recovery_wallet')"), 'panel names the account recovery path');
  assert.ok(app.includes('there is no key to lose, and nothing to recover'), 'no-secret wallets state nothing-to-recover');
  assert.ok(!app.includes('b.how'), 'the dead backup.how field is gone');
});

test('pages: the Move room — trade panels wired to the real endpoints, signing honesty intact', () => {
  assert.ok(app.includes("['move', 'Move', 'move']"), 'Move room in the IA');
  assert.ok(app.includes('/swap/quote') && app.includes('/swap/build'), 'console calls the swap endpoints');
  assert.ok(app.includes('/bridge/quote') && app.includes('/bridge/build'), 'console calls the bridge endpoints');
  assert.ok(app.includes('/v1/bridge/'), 'console reads bridge status');
  assert.ok(app.includes('Sign it with your own tools'), 'console states the signing choice');
  assert.ok(app.includes('UNSIGNED'), 'console names builds unsigned');
  assert.ok(app.includes('Every fee, in dollars'), 'bridge fees itemized in the console');
  assert.ok(app.includes('trade.chains') || app.includes('.trade'), 'console reads the served chain table');
  // docs: the trade endpoints + semantics
  assert.ok(docs.includes('/v1/wallets/:id/swap/quote'), 'docs specify swap quote');
  assert.ok(docs.includes('/v1/wallets/:id/bridge/build'), 'docs specify bridge build');
  assert.ok(docs.includes('/v1/bridge/:orderId/status'), 'docs specify bridge status');
  assert.ok(docs.includes('BUILD_NOT_APPLICABLE'), 'docs name the build refusal code');
  assert.ok(docs.includes('7565164'), 'docs carry the DLN chain table');
});

test('pages: the agent-payments reset — pay door, rails honesty, mandates, on every surface', () => {
  const handler = read('handler.ts');
  const llms = read('llms.txt');
  // landing: the motto leads, the rails are named under it — the
  // motto never appears as an unqualified settlement claim
  assert.ok(landing.includes('Pay anything'), 'landing hero carries the motto');
  assert.ok(landing.includes('id="pay"'), 'landing carries the pay section');
  assert.ok(landing.includes('id="rails"'), 'landing carries the rails map');
  assert.ok(landing.includes('id="mandates"'), 'landing carries the mandates section');
  assert.ok(landing.includes('POST /v1/pay'), 'landing names the pay door');
  assert.ok(landing.includes('intent-level'), 'landing labels the intent-level rail plainly');
  assert.ok(landing.includes('UNSUPPORTED_DESTINATION'), 'landing names the plan-time refusal');
  assert.ok(landing.includes('Standing mandates'), 'landing presents standing mandates');
  assert.ok(landing.includes('mandate_breach'), 'landing names the mandate near-miss');
  assert.ok(landing.includes('/img/coin-pay.png'), 'landing shows the pay medallion');
  assert.ok(landing.includes('/img/coin-mandate.png'), 'landing shows the mandate medallion');
  assert.ok(landing.includes('The funding layer'), 'wallets repositioned as the funding layer');
  // docs: the pay section written from the engine contract
  assert.ok(docs.includes('id="pay"'), 'docs carry the pay section');
  assert.ok(docs.includes('/v1/pay-mandates'), 'docs document the mandate doors');
  assert.ok(docs.includes('mandate_breach'), 'docs name the mandate near-miss');
  assert.ok(docs.includes('UNSUPPORTED_DESTINATION'), 'docs name the plan-time refusal');
  assert.ok(docs.includes('coffer_pay_execute'), 'docs name the MCP pay tool');
  assert.ok(docs.includes('payment.executed'), 'docs name the receipt audit event');
  // discovery: the payments block in the one discovery object
  assert.ok(handler.includes("door: 'POST /v1/pay'"), 'discovery names the pay door');
  assert.ok(handler.includes("intent_level: ['sendapay_links']"), 'discovery labels the Sendapay rail intent-level');
  assert.ok(handler.includes("receipts: 'witnessed'"), 'discovery states the witnessed receipts');
  assert.ok(handler.includes('Pay anything in the world'), 'discovery tagline carries the repositioning');
  assert.ok(index.includes('payments: d.payments'), 'agent.json serves the payments block');
  assert.ok(index.includes("'/img/coin-pay.png'"), 'index serves the pay medallion');
  // llms.txt: the machine index teaches the pay door
  assert.ok(llms.includes('pay anything in the world'), 'llms leads with the repositioning');
  assert.ok(llms.includes('POST /v1/pay'), 'llms documents the pay door');
  assert.ok(llms.includes('/v1/pay-mandates'), 'llms documents the mandate doors');
  assert.ok(llms.includes('UNSUPPORTED_DESTINATION'), 'llms names the plan-time refusal');
  // console: the Pay room door alongside Wallets, driving the doors
  assert.ok(app.includes("['pay', 'Pay', 'pay']"), 'Pay room in the IA');
  assert.ok(app.includes("S.room === 'pay'"), 'Pay room is dispatched');
  assert.ok(app.includes("api('/v1/pay'"), 'console calls the pay door');
  assert.ok(app.includes("api('/v1/payments?limit=25')"), 'console reads the payment history');
  assert.ok(app.includes("api('/v1/pay-mandates')"), 'console reads the mandates');
  assert.ok(app.includes('Preview the plan'), 'console previews the plan before executing');
  assert.ok(app.includes('did not answer on this build'), 'console degrades honestly when the pay door is absent');
});

test('pages: all-users — the console and the kit open the same public doors they document', () => {
  // The go-live cleanup pinned the stale operator-only copy out of
  // landing + docs; the console kept it until the all-users audit
  // (2026-12-10). A human at the gate must be told the truth and
  // given the door, not sent to an operator.
  assert.ok(!app.includes('no public sign-up'), 'console no longer denies public signup exists');
  assert.ok(!app.includes('operator-issued'), 'console no longer calls keys operator-issued');
  assert.ok(app.includes('id="signupform"'), 'console gate carries the create-account form');
  assert.ok(app.includes("fetch('/v1/signup'"), 'console create-account calls the public signup door');
  assert.ok(app.includes('id="newkeybox"'), 'console shows the minted key once, in the gate');
  assert.ok(app.includes('Accounts are self-serve'), 'console gate states the self-serve truth');
  assert.ok(landing.includes('create-account form'), 'landing points terminal-free humans at the console form');
  // The agent kit is the client the discovery surface hands to
  // strangers: it must not route them at a localhost door that
  // exists only on the house host, and it must be able to finish
  // a send (sign methods), not just build unsigned transactions.
  assert.ok(!kit.includes('127.0.0.1:8973'), 'kit names no localhost mirror door');
  assert.ok(!kit.includes('mirrorBalance'), 'kit carries no mirror read method');
  assert.ok(kit.includes('signMessage'), 'kit can sign a message through Coffer');
  assert.ok(kit.includes('signTransaction'), 'kit can sign a transaction through Coffer');
  assert.ok(kit.includes('submitTransaction'), 'kit can submit through Coffer');
  assert.ok(kit.includes('sign: true'), 'kit teaches the signed-build send path');
  assert.ok(kit.includes('walletState'), 'kit reads the maintained chain state');
  assert.ok(docs.includes('147 tools mirroring the REST routes'), 'docs MCP count matches the served truth');
});

test('pages: the Developers room — door tabs, a live playground, webhook templates, engine data', () => {
  // The room is in the IA and dispatched like every other room.
  assert.ok(app.includes("['developers', 'Developers', 'dev']"), 'Developers room in the IA');
  assert.ok(app.includes("S.room === 'developers'"), 'Developers room is dispatched');
  // Door tabs: the four doors an agent arrives by, each with its
  // copy-paste start — the same starts the docs and the kit carry.
  for (const tab of ['API', 'CLI', 'SDK', 'MCP']) {
    assert.ok(app.includes("label: '" + tab + "'"), 'door tab present: ' + tab);
  }
  assert.ok(app.includes('curl -O https://coffer.pocketnova.app/cli/coffer.mjs'), 'CLI tab carries the real CLI start');
  assert.ok(app.includes("await CofferClient.signup(\\'My Agent\\')"), 'SDK tab carries the real SDK start');
  assert.ok(app.includes("method: 'tools/list'"), 'MCP tab reads the live tool list — the count is data, not copy');
  // The playground drives REAL read doors with the console key and
  // renders the raw response; copy-as-curl never carries the live
  // key (the placeholder stands where the key belongs).
  assert.ok(app.includes('Send request'), 'playground sends');
  assert.ok(app.includes("rawApi(S.key, path)"), 'playground sends with the console key through the API layer');
  assert.ok(app.includes("'/v1/wallets/' + encodeURIComponent(id) + '/minimums'") || app.includes("'/minimums'"), 'playground offers the minimums door');
  assert.ok(app.includes('Copy as curl'), 'playground offers copy-as-curl');
  assert.ok(app.includes('$COFFER_API_KEY'), 'the copied curl carries the placeholder, not the key');
  assert.ok(!app.includes("'Bearer ' + S.key + \"'\"") && !app.includes('Bearer ${'), 'no snippet interpolates the live key');
  // Webhook templates: the familiar four, landing on the REAL
  // trigger doors — create, list, lifecycle, deliveries.
  for (const t of ['Wallet Activity Monitor', 'Deposit received', 'Spend executed', 'Burner burns']) {
    assert.ok(app.includes(t), 'template present: ' + t);
  }
  assert.ok(app.includes("api('/v1/triggers', { method: 'POST', body })"), 'templates create real triggers');
  assert.ok(app.includes("api('/v1/triggers')"), 'the room lists the account’s triggers');
  assert.ok(app.includes("'/deliveries'"), 'the room reads delivery logs');
  assert.ok(app.includes('public_key_fingerprint'), 'trigger rows show the signing key fingerprint');
  // Engine data: the minimums panel on the wallet page (figures +
  // provenance + the honest no-figures state) and the sponsor
  // picture on the Overview.
  assert.ok(app.includes("'/v1/wallets/' + encodeURIComponent(id) + '/minimums'"), 'wallet page reads the minimums door');
  assert.ok(app.includes('no minimums are shown rather than invented ones'), 'engine-down state shows no figures');
  assert.ok(app.includes('STALE — last true value'), 'a stale engine figure is labeled as one');
  assert.ok(app.includes("api('/v1/account/fee-sponsor?network=mainnet-beta')"), 'overview reads the mainnet sponsor state live');
  assert.ok(app.includes("api('/v1/account/fee-sponsor?network=devnet')"), 'overview reads the devnet sponsor state live');});

test('pages: CTT page is routed, honest, and names the live mint', () => {
  // The CTT surface (2026-12-23): the house test token is live on
  // mainnet, so its page ships in the tree with the mint named and
  // the honesty lines in plain sight. The page must never price or
  // market the token — the negative pins below are the law.
  assert.match(index, /from '\.\/ctt\.html'/);
  assert.match(index, /url\.pathname === '\/ctt' \|\| url\.pathname === '\/ctt\/'/);
  assert.match(index, /pageResponse\(CTT\)/);
  assert.match(index, /\/ctt\/whitepaper\.txt/);
  const ctt = read('ctt.html');
  assert.ok(ctt.includes('59SabnD3KYdVKqdut2brukQJwWE79uUHbCZNMg1AuW6R'), 'CTT page names the live mint');
  assert.ok(ctt.includes('FmpYEyGC4JVTqsaHM9afJjYWZviuqJAYCka1rpsVLmf1Fkf6UzLwcygCAdetZzuF9ctXu3ooaxSiALmCKxDiewP'), 'CTT page names the creation transaction');
  assert.ok(ctt.includes('wal_f9ca0c40fddf204f62'), 'CTT page names its Coffer treasury home');
  assert.ok(ctt.includes('not for sale'), 'CTT page states the not-for-sale line');
  assert.ok(ctt.includes('no investment claim'), 'CTT page states the no-claim line');
  assert.ok(ctt.includes('solscan.io/token/59SabnD3KYdVKqdut2brukQJwWE79uUHbCZNMg1AuW6R'), 'CTT page links the Solscan mint page');
  assert.ok(ctt.includes('/img/ctt-logo.png'), 'CTT page carries the canonical CTT logo');
  assert.ok(ctt.includes('/ctt/token.json'), 'CTT page names the canonical identity record');
  assert.match(index, /'\/img\/ctt-logo\.png': IMG_CTT_LOGO/, 'the logo is served from the /img door');
  assert.match(index, /url\.pathname === '\/ctt\/token\.json'/, 'the identity JSON is routed');
  const wp = read('ctt-whitepaper.txt');
  assert.ok(wp.includes('Coffer Test Token (CTT) White Paper'), 'white paper text is bundled');
  assert.ok(wp.includes('Mint authority'), 'white paper carries the design section');
  assert.ok(landing.includes('href="/ctt"'), 'landing footer links the CTT page');
});

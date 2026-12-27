// Catalog tests — the Lane C public discovery documents. The two
// well-known routes are static JSON served by index.ts, so these pin
// the wiring and the published truth: the Coffer card rates the
// standing desk enforces, and the Sendapay agent-side labels staying
// honest (devnet-proven, feeChargedNow false, mainnet NOT live).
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
const catalog = JSON.parse(read('agent-services.json'));
const card = JSON.parse(read('agent-card.json'));

test('catalog: both well-known routes are wired in index.ts', () => {
  assert.match(index, /from '\.\/agent-services\.json'/);
  assert.match(index, /from '\.\/agent-card\.json'/);
  assert.match(index, /url\.pathname === '\/\.well-known\/agent-services\.json'/);
  assert.match(index, /url\.pathname === '\/\.well-known\/agent-card'/);
});

test('catalog: Coffer card rates match the standing desk card', () => {
  const rates = Object.fromEntries(card.services.map((s: any) => [s.kind, s.rate]));
  assert.equal(card.v, 3);
  assert.equal(card.userId, 'agent-wallets');
  assert.equal(rates['wallet-create'], '0.50');
  assert.equal(rates['vault'], '0.10');
  assert.equal(rates['wallet-balance'], '0.05');
  assert.equal(rates['wallet-export'], '1.00');
  assert.ok(card.sig, 'card must carry its signature');
});

test('catalog: services doc carries Coffer rates incl. the 0.25 builds price', () => {
  const coffer = catalog.services.find((s: any) => s.id === 'coffer');
  assert.ok(coffer, 'coffer entry present');
  assert.deepEqual(coffer.agentCard, card, 'catalog card must be the served card');
  const detail = Object.fromEntries(coffer.servicesDetail.map((s: any) => [s.kind, s.rate]));
  assert.equal(detail['wallet-create'], '0.50');
  assert.equal(detail['vault'], '0.10');
  assert.equal(detail['wallet-balance'], '0.05');
  assert.equal(detail['wallet-export'], '1.00');
  const builds = coffer.servicesDetail.find((s: any) => s.ops?.includes('swap-build'));
  assert.equal(builds.rate, '0.25');
  assert.ok(coffer.labels.some((l: string) => l.includes('liveCharging: false')));
});

test('catalog: coffer-agent entry carries its signed card + 0.25/task rate (Lane J)', () => {
  const ca = catalog.services.find((s: any) => s.id === 'coffer-agent');
  assert.ok(ca, 'coffer-agent entry present');
  assert.equal(ca.agentCard.userId, 'agent-coffer');
  assert.ok(ca.agentCard.sig, 'coffer-agent card must carry its signature');
  assert.equal(ca.bundle.ed25519, ca.agentCard.ed25519, 'bundle must match the card key');
  const detail = Object.fromEntries(ca.servicesDetail.map((s: any) => [s.kind, s.rate]));
  assert.equal(detail['agent-task'], '0.25');
  const cardRate = ca.agentCard.services.find((s: any) => s.kind === 'agent-task');
  assert.equal(cardRate.rate, '0.25');
  assert.equal(cardRate.unit, 'task');
  assert.ok(ca.labels.some((l: string) => l.includes('liveCharging: false')));
  assert.ok(ca.labels.some((l: string) => l.includes('refuses export/sign/send/delete BY NAME')));
});

test('catalog: coffer-models entry states both gateway doors honestly (Lane J)', () => {
  const cm = catalog.services.find((s: any) => s.id === 'coffer-models');
  assert.ok(cm, 'coffer-models entry present');
  assert.equal(cm.door, 'https://coffer.pocketnova.app/v1/models/chat/completions');
  const text = JSON.stringify(cm);
  assert.ok(text.includes('MODEL_GATEWAY_NOT_CONFIGURED'), 'cloud door must carry its not-configured label');
  assert.ok(text.includes('1,000,000 tokens/month'), 'token cap must be stated');
  assert.ok(text.includes('10,000 free requests/month'), 'request allotment terms must be stated');
  for (const m of ['openai/gpt-4o-mini', 'openai/gpt-4o', 'anthropic/claude-haiku-4.5', 'deepseek/deepseek-chat']) {
    assert.ok(text.includes(m), `allowlist must name ${m}`);
  }
  assert.ok(text.includes('coffer/auto') && text.includes('coffer/strong'), 'local door models must be named');
  assert.ok(text.includes('127.0.0.1:8946'), 'local door address must be stated');
  assert.ok(cm.labels.some((l: string) => l.includes('liveCharging: false')));
});

test('catalog: money-sandbox entry states the real verification-door position', () => {
  const ms = catalog.services.find((s: any) => s.id === 'money-sandbox');
  assert.ok(ms, 'money-sandbox entry present');
  assert.equal(ms.kind, 'api');
  assert.equal(ms.door, 'https://verify.medinatechlabs.net');
  assert.equal(ms.apiDiscovery, 'https://verify.medinatechlabs.net/.well-known/sandbox-verification.json');
  // The three live door features + the included certificate, at the
  // recorded $0.05/run anchor with charging off.
  const detail = Object.fromEntries(ms.servicesDetail.map((s: any) => [s.kind, s]));
  assert.equal(detail['compliance-proof'].rate, '0.05');
  assert.equal(detail['books-balance'].rate, '0.05');
  assert.equal(detail['quote-check'].rate, '0.05');
  assert.equal(detail['run-certificate'].rate, '0.00');
  assert.equal(ms.pricing.perRun, '0.05');
  assert.equal(ms.pricing.approvalIncluded, true);
  assert.equal(ms.pricing.certificateIncluded, true);
  assert.equal(ms.pricing.feeChargedNow, false);
  // Honest labels: simulation, no money, approval is a review record,
  // liveCharging false, the fleet-local scope of the wider pack and
  // the gate-review flow, and the known reference-mode defect.
  const labels = ms.labels.join('\n');
  assert.ok(ms.labels.some((l: string) => l.includes('liveCharging: false')));
  assert.ok(labels.includes('moves no money'), 'no-money label present');
  assert.ok(labels.includes('simulation is simulation'), 'simulation label present');
  assert.ok(labels.includes('an approval is a review record'), 'approval label present');
  assert.ok(labels.includes('two known failures'), 'reference-mode defect labeled in plain sight');
  const fleet = ms.servicesDetail.filter((s: any) => s.kind.includes('fleet-local today'));
  assert.equal(fleet.length, 2, 'battery pack + gate-review carry the fleet-local label in their kind');
  const fleetOps = fleet.flatMap((s: any) => s.ops);
  for (const op of ['verify-books', 'verify-agent-policy', 'verify-routing', 'verify-failmodes', 'gate-run', 'gate-approve', 'gate-certificate']) {
    assert.ok(fleetOps.includes(op), `fleet-local op ${op} listed`);
  }
});

test('catalog: Sendapay entry states the real Lane D position', () => {
  const sp = catalog.services.find((s: any) => s.id === 'sendapay');
  assert.ok(sp, 'sendapay entry present');
  assert.equal(sp.door, 'https://sendapay.medinatechlabs.net');
  assert.equal(sp.pricing.freeSettledAllowance, '500');
  assert.equal(sp.pricing.feeRateAfterFree, '0.25%');
  assert.equal(sp.pricing.feeChargedNow, false);
  assert.ok(sp.labels.some((l: string) => l.includes('MAINNET agent settlement NOT live')));
  assert.ok(sp.labels.some((l: string) => l.includes('NOT a protocol route')));
  assert.ok(!JSON.stringify(sp).includes('in build (Lane D'), 'stale placeholder copy must not return');
});

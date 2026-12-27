# @coffer/sdk — Coffer for agents

The TypeScript SDK for the [Coffer](https://coffer.pocketnova.app)
wallets & vaults API. Zero dependencies, one class, every door an
agent needs — with the private-transfer program as first-class
methods: **fee sponsors**, **treasuries**, **one-shot burners**
(burner v2), **money burners**, and the **envelope vault** for
private transfers.

Coffer signs inside Coffer, under each wallet's policy — keys
never leave Coffer. The same surface is served as REST, as an
MCP server (`POST /v1/mcp`, tools mirror the routes), and
through this SDK: one engine, three grammars.

## Install

```sh
npm install @coffer/sdk
```

## Quickstart — no human in the loop

```ts
import { CofferClient } from '@coffer/sdk';

// Public self-serve signup: one call mints an account + key.
const { account_id, api_key } = await CofferClient.signup('My Agent');
const coffer = new CofferClient(api_key);

// Provision the account's fee sponsor (idempotent). It pays the
// network fee when one of your wallets passes its policy but
// cannot cover the fee. Fund its address like any wallet.
const sponsor = await coffer.provisionFeeSponsor({ network: 'devnet' });

// A treasury: born with a policy, born covered.
const treasury = await coffer.createTreasury({
  network: 'devnet',
  policy: { spend_cap_raw: '500000000', require_approval: true },
});
```

## The private-transfer program

**One-shot burner (burner v2)** — born with a required clock and
a required return address; exactly one judged transfer out, then
the remainder sweeps home and the secret is destroyed in the
same act. Export always refuses: a copied key is a reusable
key, so the key never leaves — that refusal IS the one-shot
guarantee.

```ts
const burner = await coffer.createBurnerV2({
  ttlSeconds: 600,
  returnAddress: treasury.address!,
  policy: { spend_cap_raw: '100000000' },
});
await coffer.burnerV2Spend(burner.id, { to: DEST, amount: '5000000' });
```

**Money burner** — one private payment, one life. Born armed
with exactly one destination; every generic spend door refuses
while armed; `fireMoneyBurner` is the only exit. Paying a
`private` wallet pays a fresh one-time deposit address for it:
the chain shows an unlinked address, the recipient's ledger
credits in the same act.

```ts
const payment = await coffer.createMoneyBurner({
  payToWalletId: recipientPrivateWalletId,
  remainder: 'return',
  returnAddress: treasury.address!,
});
await coffer.fireMoneyBurner(payment.id);
```

**Envelope vault** — docs, a note, and value sealed to the
recipient wallet's key (ML-KEM-768 + X25519, combined through
the envelope/2 HKDF-SHA-512 combiner, AES-256-GCM). Only the
named recipient wallet's key opens an envelope; a wrong key
fails the open, chained. The value leg moves private → private
under the source wallet's own policy — private → envelope →
private is how private value moves.

```ts
const sealed = await coffer.sealEnvelope(vault.id, {
  to_wallet_id: recipient.id,
  docs: [{ name: 'invoice.txt', data_base64: '…' }],
  value: { from_wallet_id: sourcePrivate.id, amount_raw: '250000' },
});
const opened = await coffer.openEnvelope(recipient.id, sealed.envelope.id);
// opened.contents — { docs, note, value: { amount_raw, credited } }
```

Worked, runnable versions of all of these live in
[`examples/`](examples/).

## Pricing

10,000 requests/month free, then $0.25 per 1,000 requests —
metered, and `liveCharging` is **false** today: nothing is
charged. Read it live at `GET /v1/pricing` or
`coffer.pricing()`; your month's count is `coffer.usage()`.

## Errors

Every refusal is a `CofferError` with the server's `code` and a
`hint` that names the next action — a refusal always says what
is wrong and what to do about it.

## Links

- Docs: https://coffer.pocketnova.app/docs
- Machine index (llms.txt): https://coffer.pocketnova.app/llms.txt
- Discovery: https://coffer.pocketnova.app/.well-known/coffer.json
- MCP: `POST https://coffer.pocketnova.app/v1/mcp` (JSON-RPC 2.0)

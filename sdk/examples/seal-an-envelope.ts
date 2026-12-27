// Seal an envelope: docs + a note + value, encrypted to the
// recipient wallet's key (ML-KEM-768 + X25519 → HKDF-SHA-512 →
// AES-256-GCM). The value leg moves private → private under the
// SOURCE wallet's own policy — this is how private value moves.
// Only the named recipient wallet's key opens it; a wrong key
// fails the open, chained. Envelope records show that an
// envelope moved, its parties, state and timing — never what
// was inside.
//
//   COFFER_KEY=sk_wal_… npx tsx examples/seal-an-envelope.ts
import { CofferClient } from '../src/index.js';

const coffer = new CofferClient(process.env.COFFER_KEY);

// The two ends: a private ledger wallet (the value source) and
// an envelope vault (the carrier). The recipient is another
// private wallet — named by id; an unguessable id is the address.
const source = await coffer.createPrivateWallet({ purpose: 'Envelope value source' });
const vault = await coffer.createEnvelopeVault({ purpose: 'Envelope carrier' });
const recipient = await coffer.createPrivateWallet({ purpose: 'Envelope recipient' });

// Fund `source` through its one-time deposit addresses first
// (POST /v1/wallets/:id/deposit-address), then seal:
const sealed = await coffer.sealEnvelope(vault.id, {
  to_wallet_id: recipient.id,
  docs: [{ name: 'invoice.txt', mime: 'text/plain', data_base64: Buffer.from('paid in full').toString('base64') }],
  note: 'Q4 settlement',
  value: { from_wallet_id: source.id, amount_raw: '250000' }, // 0.00025 SOL of ledger value
});
console.log('sealed:', sealed.envelope.id, sealed.envelope.state);

// The recipient opens — the only door that decrypts. The value
// credits the recipient's private ledger in the same act, after
// the decrypted value is verified against the sealed holdings.
const opened = await coffer.openEnvelope(recipient.id, sealed.envelope.id);
console.log('opened note:', opened.contents.note);
console.log('docs:', opened.contents.docs.map((d) => d.name));
console.log('value credited:', opened.contents.value);

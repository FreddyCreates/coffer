# Coffer agent triggers — checkpoint, 2026-12-24

**Status: BUILT, battery-proven, pushed to the forge. The live devnet
proof is BLOCKED on egress (named below, with the probe record) — the
proof harness is committed and runs the moment a durable window opens.**

Built on the tree as found: branch `pay-engine`, tip `6444438`
(rent-at-birth) — exactly the expected state, clean working tree.

## What was built

**Trigger registry** (`src/handler.ts`, `src/crypto.ts`, `src/index.ts`)
- Tables `webhook_triggers` + `trigger_deliveries` (initSchema).
- REST: `POST /v1/triggers` (201; wallet-scoped or account-wide;
  events validated against the trigger event set), `GET /v1/triggers`,
  `GET /v1/triggers/:id` (with delivery counts), `GET
  /v1/triggers/:id/deliveries` (the full delivery ledger, paged),
  `POST /v1/triggers/:id/pause | resume | kill | rotate-secret`.
  Mutations require a live secret key (publishable/test keys get
  `403 TRIGGER_BIND_FORBIDDEN`); a kill is final (`409 TRIGGER_KILLED`
  on revive attempts); cross-account reads are 404.
- MCP mirror, 8 tools (`coffer_create_trigger`, `coffer_list_triggers`,
  `coffer_get_trigger`, `coffer_list_trigger_deliveries`,
  `coffer_pause_trigger`, `coffer_resume_trigger`,
  `coffer_kill_trigger`, `coffer_rotate_trigger_secret`) dispatching
  into the REST doors. **Tool count 101 → 109**; every pin moved
  (compute, deepening, servicekeys, catalogue-expansion, pages tests;
  handler discovery string, llms.txt, docs.html).
- Audit-chained lifecycle: `trigger.registered / .paused / .resumed /
  .killed / .secret_rotated / .delivered / .dead_letter` — endpoint
  host only on the chain, never the secret, never the full URL.

**Events** — `deposit.detected`, `deposit.expected_failed`,
`transfer.settled`, `wallet.burned`, `wallet.frozen`, `wallet.thawed`,
`wallet.policy_set` (default subscription: `[deposit.detected]`).

**Detection hook — the honest seam.** Coffer has NO standing real-time
chain watcher, and none was faked. Triggers fire from the detection
seams that exist: `notifyDeposits` (reached by the `deposits/sync`
door AND the minute cron round-robin sweep) fires `deposit.detected`
per chained deposit; `failExpectedDeposit` fires
`deposit.expected_failed`; the single submit seam
`submitSignedTransaction` fires `transfer.settled` for every submitted
build (transfers, sweeps, fee sponsorship); `sweepRemainderAndBurn`
fires `wallet.burned`; `setWalletFrozen` fires freeze/thaw; the policy
door fires `wallet.policy_set`. The sync door's answer now surfaces
`triggers: {fired, delivered, failed}`.

**Signed deliveries** — HMAC-SHA256 (the tree had HMAC via
@noble/hashes unused for webhooks; the legacy notifications webhook
sent its secret as an unsigned header — triggers do not repeat that).
Headers: `Coffer-Signature: t=<unix-seconds>,v1=<hex>`,
`Coffer-Delivery-Id`, `Coffer-Trigger-Id`, `Coffer-Timestamp`,
`Coffer-Event`. Recipe: `v1 = HMAC-SHA256(secret, "<t>.<delivery-id>.
<raw body>")`. The delivery id is the nonce — constant across a
delivery's retries, so a receiver records verified ids and rejects
replays; receivers are told to reject a `t` more than 300s out. The
secret is shown ONCE at creation/rotation, sealed at rest with the
tree's own envelope (`sealText` under a per-trigger key derived from
the master secret + trigger id), and reads carry only its SHA-256
fingerprint. The recipe is documented in the discovery object
(`triggers:` entry), `src/llms.txt` (## Agent triggers section), and
every trigger read/create answer (`signature_verification` field).

**Delivery discipline** — first attempt at fire time; retries at
+1m / +5m / +15m (4 attempts total), driven by `processTriggerRetries`
from the cron `__sweep` (a `trigger_retries` leg) and lazily at the
top of `handleApi`. A delivery that exhausts its attempts becomes
`dead_letter` ON THE RECORD and chains `trigger.dead_letter`; one
whose trigger is paused/killed mid-retry is marked `cancelled` on its
record. Nothing drops silently: every row is readable through the API.

## Battery

- New file `test/triggers.test.ts` — 5 tests, all pass: registration
  lifecycle (secret once, fingerprint-only reads, secret absent from
  list/get/audit, unknown event + non-http URL refuse, cross-account
  404, kill final); a detected deposit fires exactly one delivery
  whose signature verifies by the documented recipe while a flipped
  body fails and a verbatim replay is rejected by the receiver's
  seen-set; pause stops a freeze event cold, resume restores, kill
  ends it; a 500-ing endpoint walks the ladder (4 attempts) into a
  chained `dead_letter`, then a fresh deposit delivers after recovery;
  rotation swaps the signing secret from the next delivery onward.
- **Full battery, clean run (`rm -rf dist-test && npm test`):
  426 tests, 426 pass, 0 fail** (421 pre-triggers + 5 new). Typecheck
  (`tsc --noEmit`, part of `npm test`) clean.
- Note: a first full run reported 458/1 — discarded. Its dist-test was
  cross-contaminated by a concurrent compile in this shared tree (the
  one failure was a test name that exists nowhere in this tree's
  sources). The clean re-run above is the number of record.

## The proof — what ran, what blocked

Proof harness committed: `proof/triggers-proof.mjs` — stands the real
handler up with the real global fetch (egress proxy via
`NODE_USE_ENV_PROXY=1`, `NO_PROXY` for localhost), creates a devnet
wallet + trigger, airdrops REAL devnet SOL to the wallet, drives
`deposits/sync`, asserts the signed `deposit.detected` delivery
verifies at a local receiver (payload signature == the airdrop
signature), tamper fails, replay is rejected, then a real outbound
transfer fires `transfer.settled`. Exit 0 only when every leg passes.

**Live run: BLOCKED on egress.** The platform egress proxy was down
for the entire session (~03:26–04:11 CST): curl to
api.devnet.solana.com returned 000/56 throughout; an 8-probe watch
over 22 minutes (09:44–10:04Z) got no answer on any probe; a second
10-probe durable-window loop (10:07–10:11Z) got none either. One
single-request flicker at ~04:05 CST carried exactly one `getHealth`
and died seconds later — the proof was fired into it immediately and
got through wallet creation (`wal_d009bb0d5375217044`,
`6B52VbKkeoPQSUu3jZKV6Qhn8rma6v2VuXeSZ1ZFDwm7`) and trigger
registration (`trg_fedc18a43c4d1952df`, secret shown once, fingerprint
`sha256:cd99c3069cc668e3`) against the real handler before the
airdrop fetch failed as the window closed. No full recorded devnet
transaction payload exists on disk to drive the sanctioned
recorded-tx fallback (only signatures/deltas in memory notes).

**What IS proven today:** the complete trigger path — detection seam
→ fire → signed delivery → receiver-side verification (good / tamper
/ replay) → retry ladder → dead-letter — through the real handler
code with a verifying receiver, in the battery above (RPC transport
stubbed; everything else real). **What is NOT yet proven:** the same
path against the live devnet chain. That leg runs with one command
when a window sustains ~2 minutes:

```
cd ~/workspace/coffer-pay-engine/tree
source ~/workspace/reach/.egress-proxy.env
NODE_USE_ENV_PROXY=1 NO_PROXY=127.0.0.1,localhost node proof/triggers-proof.mjs
```

Log of the attempts: `~/workspace/coffer-pay-engine/proof-run.log`.

## Commits (pay-engine, pushed to forge-bare, NOT merged to ship-coffer)

- `6f928df` feat(triggers): agent webhook triggers — signed deliveries on wallet events
- `9fc70c3` feat(triggers): MCP mirror (8 tools, 101 -> 109) + discovery/llms docs
- `3d54101` test(triggers): battery — lifecycle, signature verify/tamper/replay, pause/kill, retry + dead-letter, rotation
- `ab2b4df` proof(triggers): live devnet proof harness — real airdrop, detection seam, verifying receiver

Forge read-back: `refs/heads/pay-engine = ab2b4df` on forge-bare.
The Coffer lane owns the ship sequence from here.

---

## PQ REWORK — ML-DSA-65 delivery signatures (2026-12-24, later)

The architect called the HMAC-SHA256 scheme what it was — the weakest
cryptography in a house that is already post-quantum (Sendapay verifies
ML-DSA-44; Coffer's envelope/2 runs ML-KEM-768 + ML-DSA-65). Reworked
the same day, on top of `b310fe4`. The HMAC path is REMOVED, not kept
as an option: one scheme, the house's modern one.

**Scheme chosen: ML-DSA-65 (FIPS 204)** — because it is the variant
the tree's own PQ machinery already carries: `ml_dsa65` from
@noble/post-quantum 0.7.1 signs the audit-chain checkpoints
(`src/crypto.ts`, `signCheckpoint`/`verifyCheckpoint`) and is half of
envelope/2's signature posture. No new dependency, no parallel
invention: the new primitives sit directly beside the checkpoint
ones in `src/crypto.ts` — `generateTriggerKeypair`,
`signTriggerDelivery`, `verifyTriggerDelivery` — and `PQ_POSTURE`
now names `trigger_deliveries` alongside `audit_chain`.

**How it works now**
- Each trigger owns an ML-DSA-65 keypair, generated by Coffer at
  registration. The private half is sealed at rest with the tree's
  existing discipline (`sealText` under the per-trigger key derived
  from the service master + trigger id — the same derivation shape
  the HMAC secret used) and is NEVER returned by any read. There is
  no owner-supplied secret anymore: nothing symmetric exists to
  supply, leak, or steal.
- The public half is PUBLISHED on the trigger record (`public_key`,
  base64, 1,952 bytes; `public_key_fingerprint` = its SHA-256) —
  any agent verifies any delivery with no shared secret.
- Headers: `Coffer-Signature: t=<unix-seconds>,v1=<base64
  signature>` where `v1 = ML-DSA-65.sign(secret key,
  "<t>.<delivery-id>.<raw body>")` — timestamp and delivery-id
  nonce stay inside the signed bytes, so the replay discipline is
  unchanged. New headers `Coffer-Signature-Alg: ML-DSA-65` and
  `Coffer-Key-Generation` name the scheme and the signing
  generation on every delivery.
- Rotation is `POST /v1/triggers/:id/rotate-key` (MCP:
  `coffer_rotate_trigger_key`; audit: `trigger.key_rotated`): a
  fresh keypair signs NEW deliveries (generation + 1). A delivery
  is stamped at birth with its key generation and keeps signing
  with that key across its retries; the retired keypair stays on
  the record (`previous_public_key` published) exactly while
  deliveries born under it are in flight, and is dropped — chained
  as `trigger.key_retired` — once they settle or dead-letter. If a
  second rotation retires a key whose deliveries are still
  retrying, those deliveries dead-letter on the record with
  `signing_key_retired` named — never signed with the wrong key,
  never silently dropped.
- `webhook_triggers` gained `publicKey`, `publicKeyFingerprint`,
  `prevSecretPacket`, `prevPublicKey`, `keyGeneration`;
  `trigger_deliveries` gained `keyGeneration`. (The triggers
  tables never shipped, so the CREATE TABLEs were updated in
  place — no migration owed.)
- Documentation updated everywhere the HMAC recipe was written:
  the discovery object (`triggers:` entry), the MCP summary
  string, the MCP tool descriptions (`coffer_create_trigger`,
  `coffer_list_triggers`, `coffer_rotate_trigger_key`),
  `src/llms.txt` (## Agent triggers section), every trigger
  create/read answer (`signature_verification` =
  `TRIGGER_SIGNATURE_RECIPE`, rewritten), and the live-proof
  harness's receiver. `hmacSha256Hex` lost its
  last call site and was deleted from crypto.ts outright. The legacy account
  deposit webhook (`deliverDepositWebhook`) is a separate,
  pre-existing feature and was deliberately left untouched.

**Battery** — `test/triggers.test.ts` rewritten, still 5 tests, all
pass; the receiver verifies with `ml_dsa65` from
@noble/post-quantum DIRECTLY (not through Coffer's helpers) and
pins the FIPS 204 wire sizes (1,952-byte public key, 3,309-byte
signature) so a 32-byte MAC cannot sneak back:
- lifecycle: public key published and identical across create /
  list / get; fingerprint is the key's SHA-256; no `secret`
  field on any answer; audit carries the fingerprint only.
- deposit → delivery: ML-DSA-65 signature verifies; tampered body
  fails; verbatim replay rejected by the seen-set; the HMAC
  header shape (`v1=<64 hex>`) is asserted GONE.
- pause / kill / resume unchanged in behavior, verified under
  the published key.
- retry ladder → chained dead-letter, unchanged.
- rotation (new shape): delivery 1 settles under generation 1;
  delivery 2 is left retrying, rotation mints generation 2 and
  keeps the retired key (`previous_key_kept: true` chained); the
  in-flight retry signs under generation 1 and verifies against
  `previous_public_key` — and FAILS against the new key; once it
  settles, `previous_public_key` is null and
  `trigger.key_retired` is chained; new deliveries verify under
  generation 2 only.
- **Full battery, clean run (`rm -rf dist-test && npm test`):
  426 tests, 426 pass, 0 fail. Typecheck clean.**

**Live proof** — the harness was re-run twice against the reworked
build. Both runs got FURTHER than the HMAC session: wallet creation
AND trigger registration completed against the real handler (run 1:
`wal_7157eba7302294c31c` + `trg_96e364d20c529577a2`, ML-DSA-65
fingerprint `sha256:3b7d931b111f06e7`; run 2:
`wal_8afcebb4d71e75f621` + `trg_d7efe145c57ed43cf2`, fingerprint
`sha256:7ddd5d095bd40b6e`), then the airdrop fetch died as the
egress window closed — the same leg that blocked the HMAC run.
Egress could not sustain the ~2-minute window; the live-chain leg
remains unproven for exactly that reason and no other. The harness
(one command, in the section above) now verifies ML-DSA-65 at the
receiver and is armed for the next durable window.

**Commits (pay-engine, pushed to forge-bare, NOT merged to
ship-coffer)** — see the git log on top of `b310fe4`:
feat (crypto + handler + llms) / test / proof + this checkpoint.

---

## HYBRID CORRECTION (2026-12-24, the architect's direction)

The PQ rework above deleted `hmacSha256Hex` from crypto.ts
outright once it lost its last call site. **The architect's
correction: too extreme — think HYBRID.** A shared crypto module
does not lose general-purpose primitives because one feature
stopped using them, and the delivery format itself is stronger
with each tool doing the job it is best at. ML-DSA-65 stays the
delivery signature — that part of the rework stands untouched.

**What was restored**

- `hmacSha256Hex` is back in `src/crypto.ts`, documented plainly
  as a general-purpose library utility of the shared crypto
  module: available to any caller in the codebase, **NOT the
  trigger delivery scheme**. (`sha256hex` was never removed.)

**The final delivery format — hybrid by design**

Every trigger delivery now carries BOTH:

- `Coffer-Payload-SHA256: <hex>` — the SHA-256 digest of the raw
  payload body. Hashing does what hashing is best at: a fast
  integrity check, a content fingerprint, a dedup key.
- `Coffer-Signature: t=<ts>,v1=<base64 ML-DSA-65 signature>` —
  the signature is over
  `"<t>.<delivery-id>.<payload-sha256-hex>.<raw body>"`: the
  payload digest is INSIDE the signed bytes, so the digest
  itself is authenticated. A receiver cannot be handed a forged
  digest that matches a forged body — the signature was made
  over the original digest and fails.

Verification is two steps, in order: (1) the digest matches the
body; (2) the ML-DSA-65 signature verifies against the trigger's
published public key. The recipe was updated everywhere it is
documented: `TRIGGER_SIGNATURE_RECIPE`, the discovery object,
the MCP `coffer_create_trigger` strings, the trigger create
answer, `src/llms.txt`, and the live-proof harness's receiver.

**Battery** — `test/triggers.test.ts` extended:

- the digest header is asserted present and exactly
  SHA-256(body) on a real delivery;
- a tampered body fails the DIGEST check (`bad_digest`);
- a forged digest recomputed over the tampered body passes
  step 1 and fails the SIGNATURE (`bad_signature`) — the digest
  is authenticated, proven;
- the restored primitives get their own unit test: `sha256hex`
  FIPS 180-4 vectors, `hmacSha256Hex` RFC 4231 test case 2 plus
  a node:crypto cross-check;
- the HMAC-as-signature header shape is still asserted absent
  from deliveries; lifecycle, pause/kill, retry ladder, and
  rotation all re-proven under the hybrid format.
- **Full battery, clean run (`rm -rf dist-test && npm test`):
  427 tests, 427 pass, 0 fail (426 + the new primitive test).
  Typecheck clean.**

**Live proof** — not re-run in this pass; the harness now
verifies the hybrid recipe (digest first, then the signature
over the digest-bearing string) and remains armed for the next
sustained egress window, same one-line blocker as the PQ
section records.

**Commits (pay-engine, on top of `e7a76a1`, pushed to
forge-bare, NOT merged to ship-coffer):**

- `650c6ef` feat(triggers): HYBRID delivery format — SHA-256
  payload digest + ML-DSA-65, primitive restored
- `3ba5a5d` test(triggers): battery — hybrid digest step,
  forged-digest signature failure, restored primitive unit test
- `78c91eb` proof(triggers): live harness verifies the hybrid
  recipe
- the docs commit carrying this section

# Attribution — Coffer Winternitz vault program

This program is a port of **solana-winternitz-vault** by Dean Little
(blueshift-gg), MIT-licensed:

- Upstream: https://github.com/blueshift-gg/solana-winternitz-vault
  (master @ beb312c7a62914079d68e7eee2c1a3e44bda7a3d)
- License: MIT (LICENSE in this directory is the upstream license)

## What the port changes, and why

The upstream program pins `solana-winternitz = "0.1.1"` — the
224-bit Keccak Winternitz scheme **without a checksum**. That
scheme is publicly forgeable by grinding (a published signature
can be reworked into a signature on a different message) and is
marked "must not be used" in the maintainer's own current crate
documentation (solana-winternitz 0.4.0); the flaw was reported
publicly by Quentin Kniep (Solana Foundation) on 2026-12-01 with
the winternitz-shield mitigation tool. Coffer does not ship the
0.1 scheme.

The port keeps the upstream program's shape — three instructions
(open / split / close), a lamports vault at a PDA whose seed is a
32-byte commitment to the one-time public key, the same account
layouts and message layouts — and changes the signature scheme to
**solana-winternitz 0.4.0** (DKKW25 target-sum Winternitz over
Keccak-256, the maintainer's fixed construction):

- OpenVault is byte-identical to upstream (commitment ‖ bump).
- SplitVault / CloseVault instruction data now carries the
  50-byte verifying key beside the 1,177-byte signature (the
  fixed scheme verifies against the key; it does not recover it
  from the signature as 0.1 did). The PDA seed commitment is
  sha256(verifying key) where upstream used the 0.1 public key's
  merkle root.
- Port history: first ported to 0.3.0 on 2026-12-19 (41-byte
  keys, 849-byte signatures, target sum 297); re-ported to
  0.4.0 on 2026-12-23 after the crate changed the scheme's
  parameters (target sum 388, salt 25 bytes, full 32-byte chain
  elements). A 0.3.0 key or signature is worthless under 0.4.0 —
  the crate's own rule that each encoding choice is its own
  scheme — and nothing signed under 0.3.0 is carried over. At
  the 0.4.0 sizes, split/close transactions exceed the legacy
  1,232-byte wire limit and ride the v1 transaction format
  (4 KB, SIMD-0385).
- The signed digest is sha256 of the upstream message bytes —
  the crate's application-supplied digest (its Remark 1).
- Verification is shared between the split and close processors
  (`verify_vault_signature`) so the host tests exercise the same
  function the on-chain processors run.

The program id in src/lib.rs is Coffer's own deployment keypair,
generated for this port; the upstream id
(wntrRTssxbf1rz9RPJ4xNBbpXxfsidQJT177NN3MXhB) is not used.

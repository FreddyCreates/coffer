// Winternitz one-time signatures for the deep wallet's vault —
// a TypeScript port of solana-winternitz **0.4.0** (DKKW25
// target-sum Winternitz over Keccak-256), transcribed from the
// crate's own source (lib.rs, primitives.rs, encoding.rs on the
// blueshift-gg/solana-winternitz main branch, read in full
// 2026-12-23). NOT the crate's 0.1.x scheme: 0.1.x is 224-bit
// Keccak Winternitz WITHOUT a checksum, publicly reported as
// forgeable-by-grinding (Kniep, 2026-12-01) and marked "must not
// be used" in the maintainer's own current docs. The fixed
// construction replaces the checksum with a target sum: the
// salted message digest's 36 nibbles must sum to exactly the
// target, and equal-sum digit vectors are incomparable (DKKW25
// Lemma 7), so a revealed signature cannot be walked forward
// into a signature on a different message.
//
// This port first targeted 0.3.0 (2026-12-19); the crate's
// 0.4.0 changed the scheme's parameters — target sum 297 → 388,
// salt 21 → 25 bytes, chain elements 23 → 32 bytes (whole
// Keccak-256 outputs, no truncation) — and a key or signature
// of one version is worthless under the other (the crate's own
// rule: each encoding choice is its own scheme). The port was
// re-transcribed to 0.4.0 on 2026-12-23; nothing signed under
// the 0.3.0 parameters is carried over.
//
// The construction (Construction 3 of the crate, leaf 0 only —
// a vault key signs exactly one message):
//   CHAINS = 36 chains, w = 4 (16 positions), ELEMENT_LEN = 32,
//   PARAMETER_LEN = 18, SALT_LEN = 25, TARGET_SUM = 388.
//   verifying key = leaf(32) ‖ P(18) = 50 bytes.
//   signature     = salt(25) ‖ 36 elements × 32 = 1,177 bytes.
//   Every hash is Keccak-256 with a domain tweak:
//     message encode: role 2 ‖ leaf (little-endian u32) ‖ target (little-endian u16)
//     chain step:     role 0 ‖ leaf (big-endian u32) ‖ chain ‖ position
//     leaf/tree:      role 1 ‖ level ‖ index (big-endian u32)
//   The message hash input is salt ‖ P ‖ tweak ‖ message
//   (82 bytes — a length no other hash input in the scheme has).
//   Verification takes an application-supplied 32-byte digest
//   (the crate's Remark 1): the vault hashes its own message
//   layout with SHA-256, exactly as the ported program does.
//
// Key derivation is Coffer's own deterministic construction over
// the deep wallet's seed (the seed the split custody protects):
// for one-time key index n, sub-seed = sha256(seed ‖
// "coffer-wots/1:key" ‖ n); the public parameter and the 36
// chain starts are Keccak-derived from the sub-seed. A consumed
// index must never sign again — that discipline is enforced by
// the wallet record in the handler, and this module's signing
// entry point is documented as one-shot for the same reason.
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58Decode, base58Encode } from './crypto.js';

export const WOTS_CHAINS = 36;
export const WOTS_POSITIONS = 16;
export const WOTS_TARGET_SUM = 388;
export const WOTS_SALT_LEN = 25;
export const WOTS_ELEMENT_LEN = 32;
export const WOTS_PARAMETER_LEN = 18;
export const WOTS_ELEMENTS_LEN = WOTS_CHAINS * WOTS_ELEMENT_LEN; // 1152
export const WOTS_SIGNATURE_LEN = WOTS_SALT_LEN + WOTS_ELEMENTS_LEN; // 1177
export const WOTS_PUBLIC_KEY_LEN = WOTS_ELEMENT_LEN + WOTS_PARAMETER_LEN; // 50

const enc = new TextEncoder();

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function hashv(parts: Uint8Array[]): Uint8Array {
  return keccak_256(concat(parts));
}

function u32be(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function u16le(n: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}

/** Construction 6: the 36 low-first nibbles of the salted digest,
 *  accepted iff they sum to the target. Null = this salt misses;
 *  the signer grinds another. */
export function wotsEncode(salt: Uint8Array, parameter: Uint8Array, leaf: number, message: Uint8Array): Uint8Array | null {
  const tweak = concat([new Uint8Array([2]), u32le(leaf), u16le(WOTS_TARGET_SUM)]);
  const digest = hashv([salt, parameter, tweak, message]);
  const x = new Uint8Array(WOTS_CHAINS);
  let sum = 0;
  for (let i = 0; i < WOTS_CHAINS; i++) {
    x[i] = (digest[i >> 1] >> (4 * (i & 1))) & 0x0f;
    sum += x[i];
  }
  return sum === WOTS_TARGET_SUM ? x : null;
}

/** One chain walk: from position `from` to position `to`, the
 *  step entering position k carrying tweak position k+1
 *  (Construction 2; the walk may be split at the signed position,
 *  Lemma 2 — signing walks 0→x_i, verification walks x_i→15). */
export function wotsChainWalk(parameter: Uint8Array, leaf: number, chain: number, from: number, to: number, value: Uint8Array): Uint8Array {
  let cur = value;
  for (let k = from; k < to; k++) {
    const tweak = concat([new Uint8Array([0]), u32be(leaf), new Uint8Array([chain, k + 1])]);
    cur = hashv([parameter, tweak, cur]);
  }
  return cur;
}

/** Construction 1 leaf: the hash of the 36 chain ends under the
 *  level-0 tree tweak. */
export function wotsLeafHash(parameter: Uint8Array, leaf: number, ends: Uint8Array[]): Uint8Array {
  const tweak = concat([new Uint8Array([1, 0]), u32be(leaf)]);
  return hashv([parameter, tweak, concat(ends)]);
}

export interface WotsKey {
  /** leaf ‖ P, 50 bytes — the verifying key. */
  publicKey: Uint8Array;
  parameter: Uint8Array;
  /** The 36 chain-start values (secret). */
  starts: Uint8Array[];
  leafHash: Uint8Array;
}

/** Derive the one-time key for (wallet seed, index) — Coffer's
 *  deterministic construction, documented in the module header.
 *  The same (seed, index) always yields the same key: recovery of
 *  the seed IS recovery of every vault key, which is what makes
 *  the split custody underneath sufficient. */
export function wotsKeyFromSeed(walletSeed: Uint8Array, index: number): WotsKey {
  const subSeed = sha256(concat([walletSeed, enc.encode('coffer-wots/1:key'), u32le(index)]));
  const parameter = keccak_256(concat([subSeed, enc.encode('coffer-wots/1:P')])).subarray(0, WOTS_PARAMETER_LEN);
  const starts: Uint8Array[] = [];
  const ends: Uint8Array[] = [];
  for (let i = 0; i < WOTS_CHAINS; i++) {
    const start = keccak_256(concat([subSeed, enc.encode('coffer-wots/1:chain:'), new Uint8Array([i])]));
    starts.push(start);
    ends.push(wotsChainWalk(parameter, 0, i, 0, WOTS_POSITIONS - 1, start));
  }
  const leafHash = wotsLeafHash(parameter, 0, ends);
  return { publicKey: concat([leafHash, parameter]), parameter, starts, leafHash };
}

/** Sign a 32-byte digest with a one-time key. ONE-SHOT: a key
 *  that has produced a signature must never sign a second digest
 *  (two signatures under one target-sum key are still two
 *  signatures too many — the caller's record enforces the
 *  consumption; this function is deliberately stateless).
 *  Grinds the salt (counter in its last 4 bytes) until the
 *  salted digest hits the target sum — at target sum 388 the
 *  crate expects ~2^20 trials (§8 trades signing time for a
 *  shorter verifier walk: 152 chain steps). */
export function wotsSign(key: WotsKey, digest: Uint8Array): Uint8Array {
  if (digest.length !== 32) throw new Error('winternitz digest must be 32 bytes');
  const saltBase = keccak_256(concat([key.leafHash, enc.encode('coffer-wots/1:salt')])).subarray(0, WOTS_SALT_LEN);
  for (let counter = 0; ; counter++) {
    const salt = new Uint8Array(saltBase);
    salt.set(u32le(counter), WOTS_SALT_LEN - 4);
    const x = wotsEncode(salt, key.parameter, 0, digest);
    if (!x) continue;
    const elements: Uint8Array[] = [];
    for (let i = 0; i < WOTS_CHAINS; i++) {
      elements.push(wotsChainWalk(key.parameter, 0, i, 0, x[i], key.starts[i]));
    }
    return concat([salt, ...elements]);
  }
}

/** Verify a one-time signature against a verifying key — the
 *  same computation the on-chain program performs (Construction
 *  3, Ver): recompute the leaf from the revealed elements and
 *  compare it to the key's committed leaf. */
export function wotsVerify(publicKey: Uint8Array, digest: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (publicKey.length !== WOTS_PUBLIC_KEY_LEN || signature.length !== WOTS_SIGNATURE_LEN || digest.length !== 32) return false;
    const leafPart = publicKey.subarray(0, WOTS_ELEMENT_LEN);
    const parameter = publicKey.subarray(WOTS_ELEMENT_LEN);
    const salt = signature.subarray(0, WOTS_SALT_LEN);
    const x = wotsEncode(salt, parameter, 0, digest);
    if (!x) return false;
    const ends: Uint8Array[] = [];
    for (let i = 0; i < WOTS_CHAINS; i++) {
      const element = signature.subarray(WOTS_SALT_LEN + i * WOTS_ELEMENT_LEN, WOTS_SALT_LEN + (i + 1) * WOTS_ELEMENT_LEN);
      ends.push(wotsChainWalk(parameter, 0, i, x[i], WOTS_POSITIONS - 1, element));
    }
    const leaf = wotsLeafHash(parameter, 0, ends);
    let diff = 0;
    for (let i = 0; i < WOTS_ELEMENT_LEN; i++) diff |= leaf[i] ^ leafPart[i];
    return diff === 0;
  } catch {
    return false;
  }
}

// ---- the vault program surface (Coffer's port of the
// blueshift Winternitz vault to solana-winternitz 0.4.0) ----
//
// Instruction layouts (discriminator byte first):
//   OpenVault  [0]: commitment(32) ‖ bump(1)
//                   accounts: [payer (signer, writable), vault PDA (writable), system program]
//   SplitVault [1]: verifying key(50) ‖ signature(1177) ‖ amount u64 LE ‖ bump(1)
//                   accounts: [vault PDA (writable), split (writable), refund (writable)]
//                   message = amount(8 LE) ‖ split(32) ‖ refund(32); digest = sha256(message)
//   CloseVault [2]: verifying key(50) ‖ signature(1177) ‖ bump(1)
//                   accounts: [vault PDA (writable), refund (writable)]
//                   message = refund(32); digest = sha256(message)
// At the 0.4.0 sizes, a split or close transaction exceeds the
// legacy 1,232-byte wire limit and rides the v1 transaction
// format (4 KB, SIMD-0385 — live since Sep 2026). The 0.3.0
// sizes fit the legacy limit; the crate's parameter change is
// what moved the vault onto v1.
// The vault PDA's single seed is the commitment sha256(verifying
// key) — the 0.1 program's pattern (its seed was the pubkey
// merkle root), carried to the fixed scheme.

export function wotsVaultCommitment(publicKey: Uint8Array): Uint8Array {
  return sha256(publicKey);
}

const PDA_MARKER = enc.encode('ProgramDerivedAddress');

function isOnCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

/** findProgramAddress with the bump returned — the vault
 *  instructions carry the bump explicitly (the program checks
 *  the PDA by hashing, it does not search). Same derivation as
 *  crypto.ts's findProgramAddress. */
export function findVaultAddress(seeds: Uint8Array[], programId: string): { address: string; bump: number } {
  const program = base58Decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    const hash = sha256(concat([...seeds, new Uint8Array([bump]), program, PDA_MARKER]));
    if (!isOnCurve(hash)) return { address: base58Encode(hash), bump };
  }
  throw new Error('no program-derived address found');
}

export function vaultAddressFor(publicKey: Uint8Array, programId: string): { address: string; bump: number; commitment: Uint8Array } {
  const commitment = wotsVaultCommitment(publicKey);
  const { address, bump } = findVaultAddress([commitment], programId);
  return { address, bump, commitment };
}

export function splitDigest(amountLamports: bigint, splitAddress: string, refundAddress: string): Uint8Array {
  const amount = new Uint8Array(8);
  new DataView(amount.buffer).setBigUint64(0, amountLamports, true);
  return sha256(concat([amount, base58Decode(splitAddress), base58Decode(refundAddress)]));
}

export function closeDigest(refundAddress: string): Uint8Array {
  return sha256(base58Decode(refundAddress));
}

export function buildOpenVaultIxData(commitment: Uint8Array, bump: number): Uint8Array {
  return concat([new Uint8Array([0]), commitment, new Uint8Array([bump])]);
}

export function buildSplitVaultIxData(publicKey: Uint8Array, signature: Uint8Array, amountLamports: bigint, bump: number): Uint8Array {
  const amount = new Uint8Array(8);
  new DataView(amount.buffer).setBigUint64(0, amountLamports, true);
  return concat([new Uint8Array([1]), publicKey, signature, amount, new Uint8Array([bump])]);
}

export function buildCloseVaultIxData(publicKey: Uint8Array, signature: Uint8Array, bump: number): Uint8Array {
  return concat([new Uint8Array([2]), publicKey, signature, new Uint8Array([bump])]);
}

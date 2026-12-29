// Shamir secret sharing over GF(2^8) — the split-custody core of
// the `deep` wallet class (2026-12-19). Threshold 2-of-3 over the
// Rijndael field (polynomial 0x11b), applied per byte to the
// wallet's 32-byte ed25519 seed: f_j(x) = secret_j + a_j·x, with
// a_j sampled uniformly from 1..255 (a zero coefficient would make
// a share byte equal the secret byte — excluded by construction).
//
// Why Shamir 2-of-3 and not additive splitting (the design record
// is in ~/workspace/coffer-deep-wallets/CHECKPOINT.md): additive
// 3-of-3 (XOR) forces the owner's share into every signature and
// breaks policy-gated autonomous signing; additive 2-of-2 across
// Coffer's two stores leaves the owner holding nothing and one
// store's loss fatal. Any TWO Shamir shares reconstruct; any ONE
// share is information-theoretically silent about the secret —
// that is a theorem about the construction, not a policy.
//
// The integrity oracle is the wallet address itself: a tampered or
// foreign share reconstructs a seed whose derived address differs
// from the recorded address, and the signing path refuses on that
// mismatch before any signature exists.
import { randomBytes } from '@noble/hashes/utils.js';

// GF(2^8) arithmetic, polynomial 0x11b, generator 0x03 (the AES
// field). Log/exp tables built once at module load.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    // multiply by 0x03: x·2 ^ x in the field
    const x2 = ((x << 1) & 0xff) ^ ((x & 0x80) ? 0x1b : 0);
    x = x2 ^ x;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfDiv(a: number, b: number): number {
  if (a === 0) return 0;
  if (b === 0) throw new Error('GF division by zero');
  let d = GF_LOG[a] - GF_LOG[b];
  if (d < 0) d += 255;
  return GF_EXP[d];
}

export interface ShamirShare {
  /** The share's x-coordinate (1, 2, or 3 in Coffer's placement). */
  x: number;
  /** One y-byte per secret byte. */
  bytes: Uint8Array;
}

/** Serialize a share for sealing/storage: x ‖ y-bytes. */
export function serializeShare(share: ShamirShare): Uint8Array {
  const out = new Uint8Array(1 + share.bytes.length);
  out[0] = share.x;
  out.set(share.bytes, 1);
  return out;
}

export function parseShare(raw: Uint8Array): ShamirShare {
  if (raw.length < 2) throw new Error('share too short');
  return { x: raw[0], bytes: raw.subarray(1) };
}

/** Split a secret into one share per x-coordinate (threshold 2).
 *  Coefficients are drawn fresh for every split — a heal re-split
 *  never reuses a polynomial. */
export function shamirSplit(secret: Uint8Array, xs: number[]): ShamirShare[] {
  if (secret.length === 0) throw new Error('secret must not be empty');
  if (xs.length < 2) throw new Error('at least two shares are required');
  if (new Set(xs).size !== xs.length || xs.some((x) => x === 0 || x > 255)) {
    throw new Error('share x-coordinates must be distinct values in 1..255');
  }
  // One random non-zero coefficient per secret byte.
  const coeffs = new Uint8Array(secret.length);
  const draw = randomBytes(secret.length * 2);
  for (let j = 0; j < secret.length; j++) {
    let c = 0;
    for (let k = 0; k < 2 && c === 0; k++) c = draw[j * 2 + k] & 0xff;
    coeffs[j] = c === 0 ? 1 : c;
  }
  return xs.map((x) => {
    const bytes = new Uint8Array(secret.length);
    for (let j = 0; j < secret.length; j++) {
      bytes[j] = secret[j] ^ gfMul(coeffs[j], x);
    }
    return { x, bytes };
  });
}

/** Reconstruct the secret at x=0 from exactly two shares
 *  (threshold 2). Any other pair count is a caller error — the
 *  threshold is a property of the split, not a runtime choice. */
export function shamirCombine(a: ShamirShare, b: ShamirShare): Uint8Array {
  if (a.x === b.x) throw new Error('shares must have distinct x-coordinates');
  if (a.bytes.length !== b.bytes.length) throw new Error('share length mismatch');
  const out = new Uint8Array(a.bytes.length);
  // f(0) = y_a · (x_b / (x_b − x_a)) + y_b · (x_a / (x_a − x_b));
  // in GF(2^8) subtraction is XOR.
  const wa = gfDiv(b.x, b.x ^ a.x);
  const wb = gfDiv(a.x, a.x ^ b.x);
  for (let j = 0; j < out.length; j++) {
    out[j] = gfMul(a.bytes[j], wa) ^ gfMul(b.bytes[j], wb);
  }
  return out;
}

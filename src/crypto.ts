// Crypto core for Coffer — the house vault envelope, verbatim
// in shape from @itsnotai/vault (~/workspace/vault/src/vault.ts):
//
//   master secret --scrypt--> KEK --AES-256-GCM--> wraps a random 256-bit
//   account data key; the data key --AES-256-GCM--> encrypts every secret
//   payload (wallet secret keys, vault items), each in its own packet.
//
// Packets are the house AeadPacket shape { iv, ct, tag } (base64). KDF
// params are recorded in every account envelope (house style), never
// hard-coded at read time, so they can rise with the platform.
//
// Platform notes, stated honestly: scrypt is @noble/hashes (the house
// curve/hash library, audited, pure JS — runs identically in Workers and
// Node tests). AES-256-GCM is WebCrypto subtle (platform-audited).
// ed25519 keypairs are @noble/curves (the house net layer's library).
// Default KDF N=32768: the vault file format's N=131072 needs ~134 MB,
// over the Workers 128 MB ceiling; N=32768 (~34 MB) is the strongest
// setting that fits the runtime today, and it is per-envelope config.
import { scryptAsync } from '@noble/hashes/scrypt.js';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { ripemd160 } from '@noble/hashes/ripemd160.js';
import { bytesToHex, hexToBytes, randomBytes } from '@noble/hashes/utils.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { ml_dsa44, ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export interface AeadPacket {
  iv: string;
  ct: string;
  tag: string;
  /** Envelope-generation stamp (envelope/2 pass, 2026-12-06): packets
   *  sealed under a v2 account's data key carry v: 2. Absent = v1.
   *  Provenance only — the open path treats both identically. */
  v?: number;
}

export interface KdfParams {
  N: number;
  r: number;
  p: number;
}

export const DEFAULT_KDF: KdfParams = { N: 32768, r: 8, p: 1 };
export const ENVELOPE_FORMAT = 'itsnotai-vault/1';
export const ENVELOPE_FORMAT_V2 = 'itsnotai-vault/2';
export const EXPORT_FORMAT_V2 = 'coffer-export/2';

/** Post-quantum posture of this envelope, stated exactly (envelope/2
 *  pass, 2026-12-06 — the upgrade this file's earlier posture note
 *  named as the roadmap, now built). The at-rest wrap is a HYBRID:
 *  the account data key is wrapped under a combiner key derived by
 *  HKDF-SHA-512 from BOTH the scrypt-derived KEK (classical path)
 *  AND an ML-KEM-768 (FIPS 203) shared secret encapsulated to a
 *  per-account KEM keypair (post-quantum path, @noble/post-quantum —
 *  the audited noble implementation of the FIPS standards). An
 *  attacker must defeat both families to recover the wrap key.
 *  The symmetric layer underneath was already Grover-tolerable
 *  (AES-256-GCM ~128-bit post-Grover; scrypt is memory-hard); v2's
 *  addition is the second, FIPS-standardized algorithm family, so
 *  custody no longer rests on one classical construction. Named
 *  limits, not hidden: the wallet SIGNING keys (ed25519 /
 *  secp256k1) are classical because the chains themselves verify
 *  classical signatures — no wallet-side change can make an
 *  on-chain signature post-quantum until Solana/EVM accept
 *  ML-DSA-class signatures; and transport PQ is the TLS layer's
 *  (Cloudflare's) property, not Coffer's code. */
export const PQ_POSTURE = {
  at_rest: 'AES-256-GCM (256-bit key, 128-bit tag)',
  kdf: 'scrypt (memory-hard; per-envelope params)',
  key_wrap_now: 'envelope/2 hybrid: HKDF-SHA-512 combiner over the scrypt-derived KEK and an ML-KEM-768 (FIPS 203) shared secret, wrapping the account data key with AES-256-GCM — both families must fall',
  key_wrap_v1: 'envelope/1 (legacy, still readable): AES-256-GCM under the scrypt-derived KEK alone; accounts migrate to envelope/2 on first open or on demand',
  audit_chain: 'SHA-512 hash chain for new entries (SHA-256 entries stay verifiable), with ML-DSA-65 (FIPS 204) signed checkpoints every 100 entries',
  trigger_deliveries: 'ML-DSA-65 (FIPS 204) signatures — a per-trigger keypair, the public key published on the trigger record, no shared secret',
  signing_keys: 'ed25519 / secp256k1 — classical by chain requirement, not by Coffer choice',
} as const;

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function sha256hex(input: string | Uint8Array): string {
  return bytesToHex(sha256(typeof input === 'string' ? enc.encode(input) : input));
}

/** HMAC-SHA256 (hex) — a general-purpose library utility of this
 *  shared crypto module, available to any caller in the codebase
 *  that needs a keyed SHA-256 MAC. It is NOT the agent-trigger
 *  delivery scheme: trigger deliveries are HYBRID — a SHA-256
 *  payload digest (sha256hex) authenticated by an ML-DSA-65
 *  signature (see the trigger section below). A shared module
 *  does not lose general-purpose primitives because one feature
 *  signs differently. */
export function hmacSha256Hex(key: string, data: string): string {
  return bytesToHex(hmac(sha256, enc.encode(key), enc.encode(data)));
}

/** Constant-time compare of two hex strings (equal length expected). */
export function hashEquals(aHex: string, bHex: string): boolean {
  if (aHex.length !== bHex.length) return false;
  const a = hexToBytes(aHex);
  const b = hexToBytes(bHex);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function aesKey(raw: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function sealBytes(key: Uint8Array, plaintext: Uint8Array): Promise<AeadPacket> {
  const iv = randomBytes(12);
  const k = await aesKey(key);
  const out = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, tagLength: 128 }, k, plaintext as BufferSource));
  // WebCrypto appends the 16-byte tag to the ciphertext; the house packet
  // shape carries it separately.
  const ct = out.subarray(0, out.length - 16);
  const tag = out.subarray(out.length - 16);
  return { iv: b64(iv), ct: b64(ct), tag: b64(tag) };
}

export async function openBytes(key: Uint8Array, packet: AeadPacket): Promise<Uint8Array> {
  const iv = unb64(packet.iv);
  const ct = unb64(packet.ct);
  const tag = unb64(packet.tag);
  const joined = new Uint8Array(ct.length + tag.length);
  joined.set(ct, 0);
  joined.set(tag, ct.length);
  const k = await aesKey(key);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource, tagLength: 128 }, k, joined as BufferSource);
  return new Uint8Array(plain);
}

export async function sealText(key: Uint8Array, plaintext: string): Promise<AeadPacket> {
  return sealBytes(key, enc.encode(plaintext));
}

export async function openText(key: Uint8Array, packet: AeadPacket): Promise<string> {
  return dec.decode(await openBytes(key, packet));
}

/** Derive an account KEK from the service master secret + per-account salt. */
export async function deriveKek(masterSecret: string, salt: Uint8Array, params: KdfParams): Promise<Uint8Array> {
  return scryptAsync(enc.encode(masterSecret), salt, { ...params, dkLen: 32 });
}

export interface AccountEnvelope {
  format: string;
  kdf: { algo: 'scrypt'; salt: string; N: number; r: number; p: number };
  wrappedKey: AeadPacket;
}

/** Create a fresh account envelope: random data key wrapped by the KEK. */
export async function createAccountEnvelope(masterSecret: string, params: KdfParams = DEFAULT_KDF): Promise<{ envelope: AccountEnvelope; dataKey: Uint8Array }> {
  const salt = randomBytes(16);
  const kek = await deriveKek(masterSecret, salt, params);
  const dataKey = randomBytes(32);
  const wrappedKey = await sealBytes(kek, dataKey);
  return {
    envelope: {
      format: ENVELOPE_FORMAT,
      kdf: { algo: 'scrypt', salt: b64(salt), N: params.N, r: params.r, p: params.p },
      wrappedKey,
    },
    dataKey,
  };
}

/** Unwrap an account's data key. Wrong master secret fails here, at the
 *  wrapped-key layer — exactly the house envelope's failure semantics. */
export async function openAccountEnvelope(masterSecret: string, envelope: AccountEnvelope): Promise<Uint8Array> {
  const { salt, N, r, p } = envelope.kdf;
  const kek = await deriveKek(masterSecret, unb64(salt), { N, r, p });
  return openBytes(kek, envelope.wrappedKey);
}

// ---- envelope/2: the hybrid post-quantum wrap (2026-12-06) ----
//
// Construction (composition only — the lattice math is
// @noble/post-quantum's FIPS 203 implementation, never hand-rolled):
//
//   KEK        = scrypt(master, salt, params)                  (as v1)
//   (pk, sk)   = ML-KEM-768 keypair, per account
//   skPacket   = AES-256-GCM(KEK, sk)          — the KEM secret key
//                never rests in the clear; it is sealed under the
//                same KEK that guards the classical path
//   (ct, ss)   = ML-KEM-768.encapsulate(pk)
//   wrapKey    = HKDF-SHA-512(ikm = ss ‖ KEK, salt = "coffer-envelope/2",
//                info = "coffer-envelope/2 wrap key", 32 bytes)
//   wrappedKey = AES-256-GCM(wrapKey, dataKey)
//
// Opening needs BOTH halves: the KEK (to unseal sk) and a successful
// decapsulation (to recover ss). The combiner is the standard hybrid
// pattern (cf. TLS hybrid key exchange / X-Wing-style combiners):
// the wrap key is a function of both secrets, so defeating either
// family alone — a break of scrypt/AES or a break of ML-KEM — does
// not yield it. v1 envelopes keep the v1 open path forever; nothing
// already sealed is stranded by the upgrade.

export interface AccountEnvelopeV2 {
  format: string;
  kdf: { algo: 'scrypt'; salt: string; N: number; r: number; p: number };
  wrap: {
    algos: string[];
    combiner: string;
    kem: {
      alg: 'ML-KEM-768';
      publicKey: string;
      ciphertext: string;
      secretPacket: AeadPacket;
    };
    wrappedKey: AeadPacket;
  };
}

const WRAP_COMBINER_ID = 'hkdf-sha512(ml-kem-768-shared-secret || scrypt-kek)';

function combinerWrapKey(kek: Uint8Array, kemSharedSecret: Uint8Array): Uint8Array {
  const ikm = new Uint8Array(kemSharedSecret.length + kek.length);
  ikm.set(kemSharedSecret, 0);
  ikm.set(kek, kemSharedSecret.length);
  return hkdf(sha512, ikm, enc.encode('coffer-envelope/2'), enc.encode('coffer-envelope/2 wrap key'), 32);
}

/** Wrap an EXISTING data key into a fresh v2 envelope (the migration
 *  shape: same data key, new wrap — addresses, policies and signing
 *  are untouched because the data key never changes). */
export async function wrapDataKeyV2(masterSecret: string, dataKey: Uint8Array, params: KdfParams = DEFAULT_KDF): Promise<AccountEnvelopeV2> {
  const salt = randomBytes(16);
  const kek = await deriveKek(masterSecret, salt, params);
  const kp = ml_kem768.keygen();
  const secretPacket = await sealBytes(kek, kp.secretKey);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(kp.publicKey);
  const wrappedKey = await sealBytes(combinerWrapKey(kek, sharedSecret), dataKey);
  return {
    format: ENVELOPE_FORMAT_V2,
    kdf: { algo: 'scrypt', salt: b64(salt), N: params.N, r: params.r, p: params.p },
    wrap: {
      algos: ['scrypt+aes-256-gcm', 'ml-kem-768'],
      combiner: WRAP_COMBINER_ID,
      kem: {
        alg: 'ML-KEM-768',
        publicKey: b64(kp.publicKey),
        ciphertext: b64(cipherText),
        secretPacket,
      },
      wrappedKey,
    },
  };
}

/** Create a fresh v2 account envelope: random data key, hybrid wrap. */
export async function createAccountEnvelopeV2(masterSecret: string, params: KdfParams = DEFAULT_KDF): Promise<{ envelope: AccountEnvelopeV2; dataKey: Uint8Array }> {
  const dataKey = randomBytes(32);
  const envelope = await wrapDataKeyV2(masterSecret, dataKey, params);
  return { envelope, dataKey };
}

/** Unwrap a v2 envelope's data key. Either half failing — wrong
 *  master (KEK path) or a tampered KEM ciphertext / secret packet
 *  (PQ path) — fails the whole open, at the wrap layer. */
export async function openAccountEnvelopeV2(masterSecret: string, envelope: AccountEnvelopeV2): Promise<Uint8Array> {
  const { salt, N, r, p } = envelope.kdf;
  const kek = await deriveKek(masterSecret, unb64(salt), { N, r, p });
  const kemSecret = await openBytes(kek, envelope.wrap.kem.secretPacket);
  const sharedSecret = ml_kem768.decapsulate(unb64(envelope.wrap.kem.ciphertext), kemSecret);
  return openBytes(combinerWrapKey(kek, sharedSecret), envelope.wrap.wrappedKey);
}

/** Format-dispatching open: v1 and v2 envelopes both open through
 *  here. Unknown formats throw — a future format must be taught,
 *  never guessed. */
export async function openAnyAccountEnvelope(masterSecret: string, envelope: AccountEnvelope | AccountEnvelopeV2): Promise<Uint8Array> {
  if (envelope.format === ENVELOPE_FORMAT_V2) return openAccountEnvelopeV2(masterSecret, envelope as AccountEnvelopeV2);
  if (envelope.format === ENVELOPE_FORMAT) return openAccountEnvelope(masterSecret, envelope as AccountEnvelope);
  throw new Error(`unknown envelope format: ${envelope.format}`);
}

export function isV2Envelope(envelope: { format?: string }): boolean {
  return envelope.format === ENVELOPE_FORMAT_V2;
}

// ---- sealed export (coffer-export/2) ----
//
// The owner-held twin of envelope/2: the same hybrid construction
// keyed by the owner's PASSPHRASE instead of the service master
// secret. The packet is self-contained (KDF params, KEM public key,
// KEM ciphertext, the KEM secret key sealed under the passphrase
// KEK, the wrapped one-off data key, and the secret sealed under
// that data key) so any tool implementing the documented recipe —
// scrypt → unseal KEM secret → decapsulate → HKDF combiner →
// unwrap → open — recovers the secret with the passphrase alone.

export interface SealedExportPacket {
  format: string;
  kdf: { algo: 'scrypt'; salt: string; N: number; r: number; p: number };
  wrap: {
    algos: string[];
    combiner: string;
    kem: { alg: 'ML-KEM-768'; publicKey: string; ciphertext: string; secretPacket: AeadPacket };
    wrappedKey: AeadPacket;
  };
  secret: AeadPacket;
}

export async function sealExportSecret(passphrase: string, secret: Uint8Array, params: KdfParams = DEFAULT_KDF): Promise<SealedExportPacket> {
  const salt = randomBytes(16);
  const kek = await deriveKek(passphrase, salt, params);
  const kp = ml_kem768.keygen();
  const secretPacket = await sealBytes(kek, kp.secretKey);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(kp.publicKey);
  const dataKey = randomBytes(32);
  const wrappedKey = await sealBytes(combinerWrapKey(kek, sharedSecret), dataKey);
  const sealed = await sealBytes(dataKey, secret);
  return {
    format: EXPORT_FORMAT_V2,
    kdf: { algo: 'scrypt', salt: b64(salt), N: params.N, r: params.r, p: params.p },
    wrap: {
      algos: ['scrypt+aes-256-gcm', 'ml-kem-768'],
      combiner: WRAP_COMBINER_ID,
      kem: { alg: 'ML-KEM-768', publicKey: b64(kp.publicKey), ciphertext: b64(cipherText), secretPacket },
      wrappedKey,
    },
    secret: sealed,
  };
}

export async function openExportSecret(passphrase: string, packet: SealedExportPacket): Promise<Uint8Array> {
  if (packet.format !== EXPORT_FORMAT_V2) throw new Error(`unknown export format: ${packet.format}`);
  const { salt, N, r, p } = packet.kdf;
  const kek = await deriveKek(passphrase, unb64(salt), { N, r, p });
  const kemSecret = await openBytes(kek, packet.wrap.kem.secretPacket);
  const sharedSecret = ml_kem768.decapsulate(unb64(packet.wrap.kem.ciphertext), kemSecret);
  const dataKey = await openBytes(combinerWrapKey(kek, sharedSecret), packet.wrap.wrappedKey);
  return openBytes(dataKey, packet.secret);
}

// ---- audit checkpoints: ML-DSA-65 (FIPS 204) ----
//
// The audit chain's anchor signatures. The handler owns the
// checkpoint keypair's storage (sealed under a master-derived key);
// these are the pure primitives: sign a chain head hash, verify it
// against a published public key — anyone holding the public key
// can verify a checkpoint offline, which is the point of signing.

export function generateCheckpointKeypair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const kp = ml_dsa65.keygen();
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

/** The service checkpoint keypair, derived deterministically from
 *  the master secret (FIPS 204 keygen from the 32-byte seed
 *  SHA-256("coffer-audit-checkpoint:" ‖ masterSecret)). Derivation
 *  is synchronous and storage-free: the same master always yields
 *  the same keypair, the secret exists only in memory at signing
 *  time, and the public key can be recomputed for publication or
 *  verification by anyone holding the master — and by nobody else. */
export function checkpointKeypairFromMaster(masterSecret: string): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const seed = sha256(enc.encode(`coffer-audit-checkpoint:${masterSecret}`));
  const kp = ml_dsa65.keygen(seed);
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

export function signCheckpoint(secretKey: Uint8Array, headHash: string): Uint8Array {
  return ml_dsa65.sign(enc.encode(`coffer-audit-checkpoint:${headHash}`), secretKey);
}

export function verifyCheckpoint(publicKey: Uint8Array, signature: Uint8Array, headHash: string): boolean {
  try {
    return ml_dsa65.verify(signature, enc.encode(`coffer-audit-checkpoint:${headHash}`), publicKey);
  } catch {
    return false;
  }
}

// ---- trigger delivery signatures: HYBRID — SHA-256 payload
// digest + ML-DSA-65 signature (FIPS 204) ----
//
// Agent-trigger webhook deliveries are hybrid by design (the
// architect's correction, 2026-12-24: each tool does the job it
// is best at). SHA-256 does the hashing: every delivery carries
// Coffer-Payload-SHA256, the hex digest of the raw body — a
// fast integrity check, content fingerprint, and dedup key.
// ML-DSA-65 (the audit checkpoints' scheme) does the signing:
// each trigger owns a keypair (generated at registration; the
// handler seals the secret half at rest), and the public half
// is published on the trigger record, so any agent verifies a
// delivery with NO shared secret — there is nothing symmetric
// to leak, and a compromised receiver exposes no signing
// material. The signed message is the UTF-8 of
// "<t>.<delivery-id>.<payload-sha256-hex>.<raw body>": the
// timestamp, the delivery id (the replay nonce), AND the
// payload digest all sit inside the signed bytes, so the
// digest a receiver checks first is itself authenticated.

export function generateTriggerKeypair(): { publicKey: Uint8Array; secretKey: Uint8Array } {
  const kp = ml_dsa65.keygen();
  return { publicKey: kp.publicKey, secretKey: kp.secretKey };
}

export function signTriggerDelivery(secretKey: Uint8Array, signedString: string): Uint8Array {
  return ml_dsa65.sign(enc.encode(signedString), secretKey);
}

export function verifyTriggerDelivery(publicKey: Uint8Array, signature: Uint8Array, signedString: string): boolean {
  try {
    return ml_dsa65.verify(signature, enc.encode(signedString), publicKey);
  } catch {
    return false;
  }
}

export function sha512hex(input: string | Uint8Array): string {
  return bytesToHex(sha512(typeof input === 'string' ? enc.encode(input) : input));
}

export { ml_kem768, ml_dsa44, ml_dsa65 };

// ---- envelope payloads: recipient-addressed encryption (private-transfer slate, 2026-12-24) ----
//
// envelope/2 wraps keys for the ACCOUNT's own hierarchy. An envelope
// PAYLOAD is addressed to a RECIPIENT WALLET: sealed to that wallet's
// envelope keypair, openable by that wallet's secret halves alone.
//
//   keypair  = KDF-derived from the wallet's own key material with
//              domain separation (never stored): for a key-holding
//              wallet, from its seed; for a private/envelope wallet
//              (no key of its own), from the account data key +
//              wallet id. Two halves, mirroring envelope/2's hybrid
//              posture:
//                KEM half — ML-KEM-768 keypair, keygen over the
//                           SHA-512-derived 64-byte seed
//                           SHA-512("coffer-envelope-key/1:kem" ‖ material)
//                X half   — X25519 keypair over the first 32 bytes of
//                           SHA-512("coffer-envelope-key/1:x25519" ‖ material)
//   seal     = fresh ML-KEM encapsulation to the recipient's KEM key
//              + ephemeral X25519 ECDH to the recipient's X key; the
//              two shared secrets combine through the envelope/2
//              combiner shape (HKDF-SHA-512, salt
//              "coffer-envelope-payload/1") into the wrap key that
//              AES-256-GCM-seals the payload (sealBytes).
//   open     = re-derive the recipient's secret halves and reverse
//              it. Any other wallet's keys fail the AEAD open — the
//              failure is cryptographic, not a permission check.
//
// The public halves are public: they ride the wallet's served view.
// The secret halves exist only in memory at seal/open time.

export const ENVELOPE_PAYLOAD_FORMAT = 'coffer-envelope-payload/1';

export interface EnvelopeKeypair {
  kemPublicKey: Uint8Array;
  kemSecretKey: Uint8Array;
  xPublicKey: Uint8Array;
  xSecretKey: Uint8Array;
}

/** Derive a wallet's envelope keypair from its key material. The
 *  derivation is deterministic and storage-free: the same material
 *  always yields the same keypair, so nothing new is ever stored —
 *  and nothing but the wallet's own key material can re-derive it. */
export function deriveEnvelopeKeypair(material: Uint8Array): EnvelopeKeypair {
  const kemSeed = sha512(concatBytes([enc.encode('coffer-envelope-key/1:kem'), material]));
  const kem = ml_kem768.keygen(kemSeed);
  const xSeed = sha512(concatBytes([enc.encode('coffer-envelope-key/1:x25519'), material]));
  const xSecretKey = xSeed.subarray(0, 32);
  return {
    kemPublicKey: kem.publicKey,
    kemSecretKey: kem.secretKey,
    xPublicKey: x25519.getPublicKey(xSecretKey),
    xSecretKey: new Uint8Array(xSecretKey),
  };
}

function envelopePayloadWrapKey(kemSharedSecret: Uint8Array, xSharedSecret: Uint8Array): Uint8Array {
  const ikm = concatBytes([kemSharedSecret, xSharedSecret]);
  return hkdf(sha512, ikm, enc.encode('coffer-envelope-payload/1'), enc.encode('coffer-envelope-payload/1 wrap key'), 32);
}

export interface SealedEnvelopePayload {
  format: string;
  kem_ciphertext: string;
  x_ephemeral_public: string;
  packet: AeadPacket;
}

/** Seal a payload to a recipient wallet's envelope public keys.
 *  Fresh encapsulation + fresh ephemeral ECDH on every seal: two
 *  envelopes to the same recipient share nothing but the address. */
export async function sealEnvelopePayload(recipient: { kemPublicKey: Uint8Array; xPublicKey: Uint8Array }, payload: Uint8Array): Promise<SealedEnvelopePayload> {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(recipient.kemPublicKey);
  const eph = x25519.keygen();
  const xShared = x25519.getSharedSecret(eph.secretKey, recipient.xPublicKey);
  const packet = await sealBytes(envelopePayloadWrapKey(sharedSecret, xShared), payload);
  return {
    format: ENVELOPE_PAYLOAD_FORMAT,
    kem_ciphertext: b64(cipherText),
    x_ephemeral_public: b64(eph.publicKey),
    packet,
  };
}

/** Open a sealed envelope payload with the recipient's secret halves.
 *  Throws on any other wallet's keys (the AEAD tag does not verify)
 *  and on a tampered packet — the caller names the refusal. */
export async function openEnvelopePayload(keypair: EnvelopeKeypair, sealed: SealedEnvelopePayload): Promise<Uint8Array> {
  const kemShared = ml_kem768.decapsulate(unb64(sealed.kem_ciphertext), keypair.kemSecretKey);
  const xShared = x25519.getSharedSecret(keypair.xSecretKey, unb64(sealed.x_ephemeral_public));
  return openBytes(envelopePayloadWrapKey(kemShared, xShared), sealed.packet);
}

/** The served shape of a wallet's envelope public keys. */
export function envelopePublicView(keypair: { kemPublicKey: Uint8Array; xPublicKey: Uint8Array }): { alg: string; kem_public: string; x_public: string } {
  return {
    alg: 'ml-kem-768 + x25519, hkdf-sha512 combiner, aes-256-gcm',
    kem_public: b64(keypair.kemPublicKey),
    x_public: b64(keypair.xPublicKey),
  };
}

// ---- base58 (encoding only — the Solana address alphabet) ----

const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B58_MAP = new Map([...B58_ALPHABET].map((c, i) => [c, BigInt(i)]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = '';
  while (n > 0n) {
    out = B58_ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return '1'.repeat(zeros) + out;
}

export function base58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const v = B58_MAP.get(c);
    if (v === undefined) throw new Error('invalid base58 character');
    n = n * 58n + v;
  }
  let zeros = 0;
  while (zeros < s.length && s[zeros] === '1') zeros++;
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n % 256n));
    n /= 256n;
  }
  const out = new Uint8Array(zeros + body.length);
  out.set(body, zeros);
  return out;
}

// ---- Program-derived addresses (ATA derivation) ----

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function isOnCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

const PDA_MARKER = new TextEncoder().encode('ProgramDerivedAddress');

/** Solana PDA derivation: sha256(seeds ‖ bump ‖ program ‖ marker), with
 *  the bump walked down from 255 until the hash is NOT an ed25519 curve
 *  point. Proven against a known vector in the test battery (the house
 *  treasury wallet's USDC ATA, from the VaultNet treasury record). */
export function findProgramAddressWithBump(seeds: Uint8Array[], programId: Uint8Array): { address: Uint8Array; bump: number } {
  for (let bump = 255; bump >= 0; bump--) {
    const hash = sha256(concatBytes([...seeds, new Uint8Array([bump]), programId, PDA_MARKER]));
    if (!isOnCurve(hash)) return { address: hash, bump };
  }
  throw new Error('no program-derived address found');
}

export function findProgramAddress(seeds: Uint8Array[], programId: Uint8Array): Uint8Array {
  return findProgramAddressWithBump(seeds, programId).address;
}

export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const ATA_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

/** The associated token account address for (owner, mint) — the one
 *  address a token balance for that mint can live at. */
export function associatedTokenAddress(owner: string, mint: string, tokenProgramId: string = TOKEN_PROGRAM_ID): string {
  const pda = findProgramAddress(
    [base58Decode(owner), base58Decode(tokenProgramId), base58Decode(mint)],
    base58Decode(ATA_PROGRAM_ID),
  );
  return base58Encode(pda);
}

// ---- Solana keypairs ----

export interface SolanaKeypair {
  /** 32-byte ed25519 seed. */
  seed: Uint8Array;
  /** 32-byte ed25519 public key. */
  publicKey: Uint8Array;
  /** Base58 public key — the wallet address. */
  address: string;
  /** Standard 64-byte secret key (seed ‖ publicKey): Solana CLI JSON form. */
  secretKey64: Uint8Array;
}

export function generateSolanaKeypair(): SolanaKeypair {
  const { secretKey, publicKey } = ed25519.keygen();
  const secretKey64 = new Uint8Array(64);
  secretKey64.set(secretKey, 0);
  secretKey64.set(publicKey, 32);
  return { seed: secretKey, publicKey, address: base58Encode(publicKey), secretKey64 };
}

/** Verify an ed25519 signature over a message by a public key — the
 *  account-recovery door's proof (a bound wallet signs a challenge;
 *  Coffer verifies, never signs). Any malformed input is a plain
 *  false, never a throw. */
export function verifyEd25519(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (publicKey.length !== 32 || signature.length !== 64) return false;
    return ed25519.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}

/** Derive the address a standard secret key belongs to — used to verify
 *  exports with the same math any standard tool performs. */
export function addressFromSecretKey64(secretKey64: Uint8Array): string {
  if (secretKey64.length !== 64) throw new Error('secret key must be 64 bytes');
  const pub = ed25519.getPublicKey(secretKey64.subarray(0, 32));
  return base58Encode(pub);
}

/** The full keypair for a 32-byte ed25519 seed (the SLIP-0010 child
 *  shape): the seed IS the first half of the standard secret key. */
export function solanaKeypairFromSeed(seed: Uint8Array): SolanaKeypair {
  if (seed.length !== 32) throw new Error('seed must be 32 bytes');
  const publicKey = ed25519.getPublicKey(seed);
  const secretKey64 = new Uint8Array(64);
  secretKey64.set(seed, 0);
  secretKey64.set(publicKey, 32);
  return { seed, publicKey, address: base58Encode(publicKey), secretKey64 };
}

// ---- SLIP-0010 ed25519 HD derivation (the `hd` wallet type) ----
//
// SLIP-0010 generalizes BIP-0032 to ed25519: master = HMAC-SHA512
// (key "ed25519 seed", data = seed); child derivation is HARDENED
// ONLY — I = HMAC-SHA512(key = parent chain code, data = 0x00 ‖
// parent key ‖ ser32(index + 2^31)); the child key is IL verbatim
// (no modular addition — ed25519 keys here are hash seeds, not
// scalars). Proven in the battery against the published test
// vector 1 for ed25519 in slip-0010.md (satoshilabs/slips).

export interface Slip10Node {
  /** 32-byte private key (an ed25519 seed for the derived keypair). */
  key: Uint8Array;
  /** 32-byte chain code. */
  chainCode: Uint8Array;
}

export function slip10Master(seed: Uint8Array): Slip10Node {
  const I = hmac(sha512, enc.encode('ed25519 seed'), seed);
  return { key: I.subarray(0, 32), chainCode: I.subarray(32, 64) };
}

export function slip10ChildHardened(node: Slip10Node, index: number): Slip10Node {
  if (!Number.isInteger(index) || index < 0 || index >= 0x8000_0000) {
    throw new Error('index out of range');
  }
  const ser = new Uint8Array(4);
  new DataView(ser.buffer).setUint32(0, index + 0x8000_0000, false);
  const data = new Uint8Array(37);
  data[0] = 0;
  data.set(node.key, 1);
  data.set(ser, 33);
  const I = hmac(sha512, node.chainCode, data);
  return { key: I.subarray(0, 32), chainCode: I.subarray(32, 64) };
}

/** Derive the node at a hardened path, e.g. [44, 501, 0] for
 *  m/44'/501'/0'. */
export function slip10Derive(seed: Uint8Array, path: number[]): Slip10Node {
  let node = slip10Master(seed);
  for (const index of path) node = slip10ChildHardened(node, index);
  return node;
}

/** The Coffer HD path for child `index` of a family: m/44'/501'/index'. */
export function hdChildKeypair(seed: Uint8Array, index: number): SolanaKeypair {
  const node = slip10Derive(seed, [44, 501, index]);
  return solanaKeypairFromSeed(node.key);
}

// ---- Squads v4 multisig PDAs (the `multisig` wallet type) ----
//
// Squads v4 (program SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf)
// derives its accounts as PDAs: the multisig account from
// ["multisig", "multisig", createKey] and each vault from
// ["multisig", multisigPda, "vault", indexByte]. The create key is a
// one-time public key used only as a derivation seed. Funds live in
// the VAULT PDA, never in the multisig account itself (Squads' own
// docs warn that SOL sent to the multisig account is lost). The
// derivation is pinned in the battery against addresses generated by
// the official @sqds/multisig SDK (2.1.4).

export const SQUADS_V4_PROGRAM_ID = 'SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf';

export function squadsMultisigAddress(createKey: string): string {
  const pda = findProgramAddress(
    [enc.encode('multisig'), enc.encode('multisig'), base58Decode(createKey)],
    base58Decode(SQUADS_V4_PROGRAM_ID),
  );
  return base58Encode(pda);
}

export function squadsVaultAddress(multisigAddress: string, index = 0): string {
  const pda = findProgramAddress(
    [enc.encode('multisig'), base58Decode(multisigAddress), enc.encode('vault'), new Uint8Array([index])],
    base58Decode(SQUADS_V4_PROGRAM_ID),
  );
  return base58Encode(pda);
}

// ---- Ethereum keys (the `evm` wallet type) ----
//
// secp256k1 keypair; the address is the last 20 bytes of
// keccak256(uncompressed public key), rendered with the EIP-55
// mixed-case checksum. Proven in the battery against the published
// vectors (private key 0x00…01 and the Hardhat account #0 key).

export interface EvmKeypair {
  /** 32-byte secp256k1 private key. */
  privateKey: Uint8Array;
  /** EIP-55 checksummed 0x address. */
  address: string;
}

export function eip55Checksum(addressBytes: Uint8Array): string {
  if (addressBytes.length !== 20) throw new Error('address must be 20 bytes');
  const lower = bytesToHex(addressBytes);
  const hash = bytesToHex(keccak_256(enc.encode(lower)));
  let out = '0x';
  for (let i = 0; i < 40; i++) {
    const c = lower[i];
    out += parseInt(hash[i], 16) >= 8 ? c.toUpperCase() : c;
  }
  return out;
}

export function evmAddressFromPrivateKey(privateKey: Uint8Array): string {
  const pub = secp256k1.getPublicKey(privateKey, false); // 65 bytes, 0x04 ‖ x ‖ y
  const hash = keccak_256(pub.subarray(1));
  return eip55Checksum(hash.subarray(12));
}

export function generateEvmKeypair(): EvmKeypair {
  for (;;) {
    const privateKey = randomBytes(32);
    if (secp256k1.utils.isValidSecretKey(privateKey)) {
      return { privateKey, address: evmAddressFromPrivateKey(privateKey) };
    }
  }
}

export { randomBytes, bytesToHex, hexToBytes };

// ---- Bitcoin keys (the `bitcoin` wallet type) ----
//
// secp256k1 keypair (the same curve as the EVM type; a different
// account system: UTXO, not accounts). The wallet's address is the
// native SegWit P2WPKH form (BIP-173 bech32 over hash160 of the
// compressed public key); the legacy P2PKH form of the same key is
// derived alongside it for services that still ask for one. WIF is
// the standard export form. Message signing is the classic
// "Bitcoin Signed Message" construction (magic prefix, varint
// length, double-SHA256, ECDSA with recovery id, header byte
// 27 + recovery + 4 for a compressed key). Proven in the battery
// against the published BIP-173 / private-key-1 vectors.
//
// What is deliberately NOT here: UTXO spend construction. This
// engine has no UTXO backend (no coin selection, no BIP-143
// sighash, no PSBT) — the type's summary and views say so, and the
// spend doors refuse by name. The owner spends from the exported
// WIF in standard Bitcoin tools.

export interface BitcoinKeypair {
  /** 32-byte secp256k1 private key. */
  privateKey: Uint8Array;
  /** P2WPKH address (bech32: bc1… / tb1…). */
  address: string;
  /** P2PKH address (base58check: 1… / m… or n…). */
  legacyAddress: string;
}

export function hash160(bytes: Uint8Array): Uint8Array {
  return ripemd160(sha256(bytes));
}

function sha256d(bytes: Uint8Array): Uint8Array {
  return sha256(sha256(bytes));
}

/** base58check: version byte ‖ payload ‖ first 4 bytes of the
 *  double-SHA256 of (version ‖ payload). */
export function base58CheckEncode(version: number, payload: Uint8Array): string {
  const body = new Uint8Array(1 + payload.length);
  body[0] = version;
  body.set(payload, 1);
  const check = sha256d(body).subarray(0, 4);
  const full = new Uint8Array(body.length + 4);
  full.set(body, 0);
  full.set(check, body.length);
  return base58Encode(full);
}

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >> i) & 1) chk ^= BECH32_GENERATORS[i];
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (const c of hrp) out.push(c.charCodeAt(0) >> 5);
  out.push(0);
  for (const c of hrp) out.push(c.charCodeAt(0) & 31);
  return out;
}

/** BIP-173 convertbits (the reference algorithm, pad=true). */
function convertBits(data: Uint8Array, fromBits: number, toBits: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits) out.push((acc << (toBits - bits)) & maxv);
  } else if (bits >= fromBits || ((acc << (toBits - bits)) & maxv)) {
    throw new Error('invalid incomplete group');
  }
  return out;
}

/** Encode a witness-v0 address (bech32, BIP-173): hrp ‖ version 0 ‖
 *  converted program ‖ 6-word checksum. Only witness version 0 is
 *  encoded here (P2WPKH / P2WSH) — the only witness form this
 *  engine derives. */
export function bech32WitnessAddress(hrp: string, program: Uint8Array): string {
  const data = [0, ...convertBits(program, 8, 5, true)];
  const values = [...bech32HrpExpand(hrp), ...data];
  const polymod = bech32Polymod([...values, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i++) checksum.push((polymod >> (5 * (5 - i))) & 31);
  let out = hrp + '1';
  for (const d of [...data, ...checksum]) out += BECH32_CHARSET[d];
  return out;
}

export function bitcoinAddressFromPrivateKey(privateKey: Uint8Array, testnet: boolean): { address: string; legacyAddress: string } {
  if (privateKey.length !== 32) throw new Error('Bitcoin private key must be 32 bytes');
  const pub = secp256k1.getPublicKey(privateKey, true); // 33 bytes, compressed
  const h160 = hash160(pub);
  return {
    address: bech32WitnessAddress(testnet ? 'tb' : 'bc', h160),
    legacyAddress: base58CheckEncode(testnet ? 0x6f : 0x00, h160),
  };
}

export function generateBitcoinKeypair(testnet: boolean): BitcoinKeypair {
  for (;;) {
    const privateKey = randomBytes(32);
    if (secp256k1.utils.isValidSecretKey(privateKey)) {
      return { privateKey, ...bitcoinAddressFromPrivateKey(privateKey, testnet) };
    }
  }
}

/** Wallet Import Format (compressed-key form): version 0x80
 *  (mainnet) / 0xef (testnet) ‖ key ‖ 0x01, base58check. */
export function bitcoinWifFromPrivateKey(privateKey: Uint8Array, testnet: boolean): string {
  if (privateKey.length !== 32) throw new Error('Bitcoin private key must be 32 bytes');
  const payload = new Uint8Array(33);
  payload.set(privateKey, 0);
  payload[32] = 0x01;
  return base58CheckEncode(testnet ? 0xef : 0x80, payload);
}

function varintBytes(n: number): Uint8Array {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) {
    const out = new Uint8Array(3);
    out[0] = 0xfd;
    new DataView(out.buffer).setUint16(1, n, true);
    return out;
  }
  const out = new Uint8Array(9);
  out[0] = 0xff;
  new DataView(out.buffer).setBigUint64(1, BigInt(n), true);
  return out;
}

/** The classic Bitcoin signed-message signature: base64 of
 *  [header ‖ r ‖ s], header = 27 + recovery id + 4 (compressed
 *  key), over double-SHA256(0x18 ‖ "Bitcoin Signed Message:\n" ‖
 *  varint(len) ‖ message). Verifiable by any standard Bitcoin
 *  tool against the wallet's P2PKH address. */
export function signBitcoinMessage(privateKey: Uint8Array, message: string): string {
  if (privateKey.length !== 32) throw new Error('Bitcoin private key must be 32 bytes');
  const msgBytes = enc.encode(message);
  const framed = concatBytes([
    new Uint8Array([0x18]),
    enc.encode('Bitcoin Signed Message:\n'),
    varintBytes(msgBytes.length),
    msgBytes,
  ]);
  const digest = sha256d(framed);
  const sig = secp256k1.sign(digest, privateKey, { prehash: false, format: 'recovered' });
  // noble curves 2.x 'recovered' layout is [recovery ‖ r ‖ s]:
  // the recovery id is byte 0 and the compact r‖s follows.
  const out = new Uint8Array(65);
  out[0] = 27 + sig[0] + 4;
  out.set(sig.subarray(1, 65), 1);
  return b64(out);
}

// ---- unsigned Solana transfer transactions (wallet expansion, 2026-11-27) ----
//
// Coffer builds; the owner signs. These serializers produce a Solana
// transaction (base64, unsigned — signature slots zeroed) for a
// plain value transfer, the spend shape that is not a swap: native
// SOL via the System Program, or an SPL token via transferChecked
// (with a create-associated-token-account instruction first when the
// caller says the destination ATA does not exist yet). Byte layout
// follows the Solana message formats exactly; the builders are
// pure — the caller supplies the recent blockhash it read from RPC.
//
// Two compilers share one account-compilation step (v0 pass,
// 2026-12-24, legacy-audit item 2): legacy (the historical format,
// byte-identical output) and v0 (the versioned format: a 0x80
// version prefix before the same header/keys/blockhash/instructions,
// plus the address-table-lookups section — Coffer builds carry ZERO
// lookups today, so the section is a single 0x00 count; see
// serializeTx for why). The transfer builders default to v0; the
// program builder keeps the legacy default (its doors pin their own
// wire shapes); every builder takes an explicit version.

export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const MEMO_PROGRAM_ID = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

/** A Memo-program instruction carrying text and NO signer accounts.
 *  The Dec-6 $1 lesson, encoded: a memo that names an account as a
 *  memo signer requires that account's signature, and a memo naming
 *  a non-signing account fails the whole transaction onchain. A
 *  memo with zero accounts can never fail that way — the text rides
 *  (payment references, Solana Pay memos) and nobody is named. */
function memoInstruction(memo: string): TxInstruction {
  return {
    programId: base58Decode(MEMO_PROGRAM_ID),
    accounts: [],
    data: new TextEncoder().encode(memo),
  };
}

function compactU16(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    if (v > 0) b |= 0x80;
    out.push(b);
    if (v === 0) break;
  }
  return out;
}

function u32le(n: number): number[] {
  return [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff];
}

function u64le(v: bigint): number[] {
  const out: number[] = [];
  let x = v;
  for (let i = 0; i < 8; i++) { out.push(Number(x & 0xffn)); x >>= 8n; }
  return out;
}

interface TxAccountMeta { pubkey: Uint8Array; signer: boolean; writable: boolean }
interface TxInstruction { programId: Uint8Array; accounts: TxAccountMeta[]; data: Uint8Array }

/** The transaction format a builder emits. 'legacy' is the
 *  historical Solana message format; 'v0' is the versioned format
 *  (0x80 prefix + the address-table-lookups section). */
export type SolanaTxVersion = 'legacy' | 'v0';

interface CompiledTxAccounts {
  /** Static account keys in wire order (writable signers, readonly
   *  signers, writable non-signers, readonly non-signers). */
  keys: Uint8Array[];
  indexOf: Map<string, number>;
  numRequiredSignatures: number;
  numReadonlySigned: number;
  numReadonlyUnsigned: number;
}

/** Compile the account set of a transaction: the fee payer first
 *  (always a writable signer), then every instruction's accounts
 *  and programs, merged and ordered the way both message formats
 *  require. Shared by the legacy and v0 serializers — one compiler,
 *  two wire envelopes. */
function compileTxAccounts(feePayer: Uint8Array, ixs: TxInstruction[]): CompiledTxAccounts {
  const metas = new Map<string, TxAccountMeta>();
  const addMeta = (pubkey: Uint8Array, signer: boolean, writable: boolean) => {
    const key = bytesToHex(pubkey);
    const prev = metas.get(key);
    if (prev) { prev.signer = prev.signer || signer; prev.writable = prev.writable || writable; }
    else metas.set(key, { pubkey, signer, writable });
  };
  addMeta(feePayer, true, true);
  for (const ix of ixs) {
    for (const a of ix.accounts) addMeta(a.pubkey, a.signer, a.writable);
    addMeta(ix.programId, false, false);
  }
  const all = [...metas.values()];
  const signers = all.filter((m) => m.signer);
  const writableSigners = signers.filter((m) => m.writable);
  const readonlySigners = signers.filter((m) => !m.writable);
  const nonsigners = all.filter((m) => !m.signer);
  const writableNonsigners = nonsigners.filter((m) => m.writable);
  const readonlyNonsigners = nonsigners.filter((m) => !m.writable);
  const ordered = [...writableSigners, ...readonlySigners, ...writableNonsigners, ...readonlyNonsigners];
  return {
    keys: ordered.map((m) => m.pubkey),
    indexOf: new Map(ordered.map((m, i) => [bytesToHex(m.pubkey), i] as const)),
    numRequiredSignatures: signers.length,
    numReadonlySigned: readonlySigners.length,
    numReadonlyUnsigned: readonlyNonsigners.length,
  };
}

/** Compile + serialize a transaction in the named format.
 *  Signatures are zero-filled: the transaction is unsigned by
 *  construction and only the owner can complete it.
 *
 *  v0 layout: the signature section is identical; the message is
 *  the legacy message body prefixed with the version byte (0x80
 *  for v0) and suffixed with the address-table-lookups section.
 *  Coffer builds carry ZERO lookups — the section is a single 0x00
 *  count — deliberately: Coffer's own shapes are ≤3 instructions /
 *  ~10 accounts (~200–450 wire bytes, far under the 1,232-byte cap
 *  lookup tables exist to relieve), an on-chain table would add a
 *  rent-bearing account and a create/extend lifecycle to every
 *  build for no capacity, and zero lookups keep every account a
 *  static key so the parser and the policy judges read a v0 build
 *  exactly as they read a legacy one. The compiler takes lookups
 *  the day a Coffer-built shape outgrows static keys. */
function serializeTx(version: SolanaTxVersion, feePayer: Uint8Array, blockhash: Uint8Array, ixs: TxInstruction[]): string {
  const compiled = compileTxAccounts(feePayer, ixs);
  const msg: number[] = [];
  if (version === 'v0') msg.push(0x80);
  msg.push(
    compiled.numRequiredSignatures, compiled.numReadonlySigned, compiled.numReadonlyUnsigned,
    ...compactU16(compiled.keys.length),
  );
  for (const k of compiled.keys) msg.push(...k);
  msg.push(...blockhash);
  msg.push(...compactU16(ixs.length));
  for (const ix of ixs) {
    msg.push(compiled.indexOf.get(bytesToHex(ix.programId)) as number);
    msg.push(...compactU16(ix.accounts.length));
    for (const a of ix.accounts) msg.push(compiled.indexOf.get(bytesToHex(a.pubkey)) as number);
    msg.push(...compactU16(ix.data.length));
    msg.push(...ix.data);
  }
  if (version === 'v0') msg.push(0); // address-table lookups: none
  const tx: number[] = [...compactU16(compiled.numRequiredSignatures)];
  for (let i = 0; i < compiled.numRequiredSignatures; i++) tx.push(...new Array(64).fill(0));
  tx.push(...msg);
  return b64(new Uint8Array(tx));
}

/** Compile + serialize a legacy transaction — the historical
 *  envelope over the shared compiler; output is byte-identical to
 *  the pre-v0 serializer. */
function serializeLegacyTx(feePayer: Uint8Array, blockhash: Uint8Array, ixs: TxInstruction[]): string {
  return serializeTx('legacy', feePayer, blockhash, ixs);
}

export const COMPUTE_BUDGET_PROGRAM_ID = 'ComputeBudget111111111111111111111111111111';

/** The compute-unit limit a transfer build of this shape requests
 *  when a priority fee rides it. Sized from the shapes' real
 *  consumption with headroom (a System transfer measures ~150 CU;
 *  transferChecked ~3–6k; an ATA create's CPI chain ~15–25k) —
 *  the limit is a cap, not a target, but the priority fee is
 *  charged against it, so it is kept honest rather than padded
 *  to the runtime's 200k-per-instruction default. One helper,
 *  called by the builders (which set the limit instruction) and
 *  by the pricing path (which quotes the fee), so the quoted
 *  fee and the built transaction can never disagree. */
export function transferComputeUnitLimit(shape: { kind: 'native' | 'token'; destAtaExists?: boolean; memo?: boolean }): number {
  let limit = shape.kind === 'native' ? 1_000 : 10_000;
  if (shape.kind === 'token' && shape.destAtaExists === false) limit += 30_000;
  if (shape.memo) limit += 500;
  return limit;
}

/** The priority fee in lamports for a compute-unit limit at a
 *  price in microLamports per CU: ceil(limit × price / 1e6),
 *  the runtime's own arithmetic. */
export function priorityFeeLamports(computeUnitLimit: number, microLamportsPerCu: bigint): bigint {
  if (microLamportsPerCu <= 0n) return 0n;
  const raw = BigInt(computeUnitLimit) * microLamportsPerCu;
  return (raw + 999_999n) / 1_000_000n;
}

/** The ComputeBudget pair a priority-priced build prepends:
 *  SetComputeUnitLimit (disc 2, u32) then SetComputeUnitPrice
 *  (disc 3, u64 microLamports). The limit instruction always
 *  rides with the price — without it the runtime prices the fee
 *  against the default per-instruction CU allocation and the
 *  quoted fee would be fiction. */
function computeBudgetInstructions(microLamportsPerCu: bigint, computeUnitLimit: number): TxInstruction[] {
  const programId = base58Decode(COMPUTE_BUDGET_PROGRAM_ID);
  return [
    { programId, accounts: [], data: new Uint8Array([2, ...u32le(computeUnitLimit)]) },
    { programId, accounts: [], data: new Uint8Array([3, ...u64le(microLamportsPerCu)]) },
  ];
}

/** Unsigned native-SOL transfer: System Program Transfer (disc 2).
 *  feePayer (fee sponsorship): when a DIFFERENT account pays the
 *  network fee, it becomes the transaction's fee payer (signature
 *  slot 0) and the sender drops to slot 1 — the sender still signs
 *  the transfer itself. Absent (or == from), the output is
 *  byte-identical to the historical single-signer build. */
export function buildSolanaNativeTransferTx(input: {
  from: string; to: string; lamports: bigint; blockhash: string;
  feePayer?: string;
  /** Optional memo text (Coffer Pay references, Solana Pay memos):
   *  appended as a no-signer Memo instruction — see memoInstruction.
   *  Absent, the output is byte-identical to the historical build. */
  memo?: string;
  /** Transaction format. Transfers default to 'v0' (the v0 pass,
   *  2026-12-24); 'legacy' pins the historical format — the named
   *  fallback, byte-identical to the pre-v0 build. */
  version?: SolanaTxVersion;
  /** Priority fee price (microLamports per compute unit). When
   *  set and > 0, the build prepends the ComputeBudget pair
   *  (SetComputeUnitLimit for this shape + SetComputeUnitPrice);
   *  the fee it charges is priorityFeeLamports(limit, price) —
   *  the figure the caller quotes. Absent or 0, no ComputeBudget
   *  instruction rides and the output is the plain build. */
  priorityFeeMicroLamports?: bigint;
}): string {
  const from = base58Decode(input.from);
  const to = base58Decode(input.to);
  const payer = input.feePayer ? base58Decode(input.feePayer) : from;
  const system = base58Decode(SYSTEM_PROGRAM_ID);
  const data = new Uint8Array([...u32le(2), ...u64le(input.lamports)]);
  const ixs: TxInstruction[] = [];
  if (input.priorityFeeMicroLamports !== undefined && input.priorityFeeMicroLamports > 0n) {
    ixs.push(...computeBudgetInstructions(
      input.priorityFeeMicroLamports,
      transferComputeUnitLimit({ kind: 'native', memo: !!input.memo }),
    ));
  }
  ixs.push({
    programId: system,
    accounts: [
      { pubkey: from, signer: true, writable: true },
      { pubkey: to, signer: false, writable: true },
    ],
    data,
  });
  if (input.memo) ixs.push(memoInstruction(input.memo));
  return serializeTx(input.version ?? 'v0', payer, base58Decode(input.blockhash), ixs);
}

/** Unsigned SPL transferChecked (disc 12), optionally preceded by a
 *  create-associated-token-account instruction (ATA program, no data)
 *  when the destination ATA does not exist yet. */
export function buildSolanaTokenTransferTx(input: {
  from: string; mint: string; sourceAta: string; destAta: string; destOwner: string;
  amount: bigint; decimals: number; tokenProgramId: string; destAtaExists: boolean;
  blockhash: string;
  /** Fee sponsorship: a DIFFERENT account as fee payer — it takes
   *  signature slot 0 and also funds the destination ATA's rent
   *  (the create-ATA instruction's payer), so the sponsored fee
   *  covers base fee + rent exactly as quoted. The sender remains
   *  the transfer authority and signs its own slot. Absent (or
   *  == from), the output is byte-identical to the historical
   *  single-signer build. */
  feePayer?: string;
  /** Optional memo text: appended as a no-signer Memo instruction
   *  (see memoInstruction). Absent, the output is byte-identical to
   *  the historical build. */
  memo?: string;
  /** Transaction format — transfers default to 'v0'; 'legacy'
   *  pins the historical format (see buildSolanaNativeTransferTx). */
  version?: SolanaTxVersion;
  /** Priority fee price (microLamports per compute unit): when
   *  set and > 0, the ComputeBudget pair for this shape's CU
   *  limit (which includes the ATA-create allowance when the
   *  build creates the destination ATA) is prepended. */
  priorityFeeMicroLamports?: bigint;
}): string {
  const from = base58Decode(input.from);
  const payer = input.feePayer ? base58Decode(input.feePayer) : from;
  const mint = base58Decode(input.mint);
  const sourceAta = base58Decode(input.sourceAta);
  const destAta = base58Decode(input.destAta);
  const destOwner = base58Decode(input.destOwner);
  const tokenProgram = base58Decode(input.tokenProgramId);
  const ixs: TxInstruction[] = [];
  if (input.priorityFeeMicroLamports !== undefined && input.priorityFeeMicroLamports > 0n) {
    ixs.push(...computeBudgetInstructions(
      input.priorityFeeMicroLamports,
      transferComputeUnitLimit({ kind: 'token', destAtaExists: input.destAtaExists, memo: !!input.memo }),
    ));
  }
  if (!input.destAtaExists) {
    ixs.push({
      programId: base58Decode(ATA_PROGRAM_ID),
      accounts: [
        { pubkey: payer, signer: true, writable: true },
        { pubkey: destAta, signer: false, writable: true },
        { pubkey: destOwner, signer: false, writable: false },
        { pubkey: mint, signer: false, writable: false },
        { pubkey: base58Decode(SYSTEM_PROGRAM_ID), signer: false, writable: false },
        { pubkey: tokenProgram, signer: false, writable: false },
      ],
      data: new Uint8Array(0),
    });
  }
  ixs.push({
    programId: tokenProgram,
    accounts: [
      { pubkey: sourceAta, signer: false, writable: true },
      { pubkey: mint, signer: false, writable: false },
      { pubkey: destAta, signer: false, writable: true },
      { pubkey: from, signer: true, writable: false },
    ],
    data: new Uint8Array([12, ...u64le(input.amount), input.decimals]),
  });
  if (input.memo) ixs.push(memoInstruction(input.memo));
  return serializeTx(input.version ?? 'v0', payer, base58Decode(input.blockhash), ixs);
}

// ---- signing (production-wallets Phase 3, 2026-12-05) ----
//
// Coffer signs INSIDE Coffer, under the wallet's policy — the
// doctrine change of 2026-12-04 23:31 CST. These are the pure
// primitives: ed25519 message + transaction signing (legacy and
// versioned wire formats), and secp256k1 EIP-155 transaction +
// EIP-191 message signing. The handler owns the policy judges,
// the audit chain, and the doors; nothing here touches storage.

/** ed25519 sign with a Solana secret key (64-byte seed‖pubkey, or
 *  a bare 32-byte seed). Returns the 64-byte signature. */
export function signEd25519(secret: Uint8Array, message: Uint8Array): Uint8Array {
  const seed = secret.length === 64 ? secret.subarray(0, 32) : secret;
  if (seed.length !== 32) throw new Error('ed25519 secret must be a 32-byte seed or 64-byte secret key');
  return ed25519.sign(message, seed);
}

export interface SolanaTxParts {
  /** Raw wire bytes of the whole transaction. */
  wire: Uint8Array;
  /** Number of signature slots (== numRequiredSignatures). */
  signatureCount: number;
  /** Byte offset where the message begins. */
  messageOffset: number;
  /** The message bytes (what signatures sign). */
  message: Uint8Array;
  /** 0 for legacy, or the version number for versioned messages. */
  version: number | 'legacy';
  numRequiredSignatures: number;
  numReadonlySigned: number;
  numReadonlyUnsigned: number;
  /** Static account keys, in message order. */
  accountKeys: Uint8Array[];
}

function readShortvec(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let value = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    if (i >= bytes.length) throw new Error('transaction truncated (shortvec)');
    const b = bytes[i++];
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 28) throw new Error('shortvec too long');
  }
  return { value, next: i };
}

/** Parse a base64 Solana transaction (legacy or versioned) into
 *  its wire parts. Throws on malformed input — the caller turns
 *  that into a guided 400. */
export function parseSolanaTransaction(txBase64: string): SolanaTxParts {
  let wire: Uint8Array;
  try {
    wire = unb64(txBase64);
  } catch {
    throw new Error('transaction is not valid base64');
  }
  const sigCount = readShortvec(wire, 0);
  const signatureCount = sigCount.value;
  const messageOffset = sigCount.next + signatureCount * 64;
  if (wire.length < messageOffset + 3) throw new Error('transaction truncated (signatures)');
  const message = wire.subarray(messageOffset);
  let version: number | 'legacy' = 'legacy';
  let headerAt = 0;
  if (message[0] & 0x80) {
    version = message[0] & 0x7f;
    headerAt = 1;
  }
  const numRequiredSignatures = message[headerAt];
  const numReadonlySigned = message[headerAt + 1];
  const numReadonlyUnsigned = message[headerAt + 2];
  if (numRequiredSignatures !== signatureCount) {
    throw new Error('signature count does not match the message header');
  }
  const keyCount = readShortvec(message, headerAt + 3);
  const accountKeys: Uint8Array[] = [];
  let at = keyCount.next;
  for (let i = 0; i < keyCount.value; i++) {
    accountKeys.push(message.subarray(at, at + 32));
    at += 32;
  }
  if (at > message.length) throw new Error('transaction truncated (account keys)');
  return {
    wire, signatureCount, messageOffset, message, version,
    numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned, accountKeys,
  };
}

/** The compiled instructions of a parsed message (legacy and
 *  versioned share this layout; versioned address-table lookups
 *  follow the instructions and are not decoded here). */
export function solanaMessageInstructions(parts: SolanaTxParts): Array<{ programIdIndex: number; accountIndices: number[]; data: Uint8Array }> {
  const message = parts.message;
  let at = (parts.version === 'legacy' ? 0 : 1) + 3;
  const keyCount = readShortvec(message, at);
  at = keyCount.next + keyCount.value * 32 + 32; // keys + blockhash
  const ixCount = readShortvec(message, at);
  at = ixCount.next;
  const out: Array<{ programIdIndex: number; accountIndices: number[]; data: Uint8Array }> = [];
  for (let i = 0; i < ixCount.value; i++) {
    const programIdIndex = message[at++];
    const acctCount = readShortvec(message, at);
    at = acctCount.next;
    const accountIndices = [...message.subarray(at, at + acctCount.value)];
    at += acctCount.value;
    const dataLen = readShortvec(message, at);
    at = dataLen.next;
    const data = message.subarray(at, at + dataLen.value);
    at += dataLen.value;
    out.push({ programIdIndex, accountIndices, data });
  }
  return out;
}

/** Insert a new fee payer at the head of a compiled Solana
 *  transaction (legacy or v0) — the swap-sponsorship transform
 *  (2026-12-24). Jupiter builds name the wallet as fee payer;
 *  when the account's fee sponsor covers a judged swap, the
 *  sponsor takes slot 0 and the wallet keeps its own signer
 *  slot behind it. The transform is purely structural: the
 *  sponsor key is prepended to the static account keys,
 *  numRequiredSignatures grows by one (the sponsor is a
 *  writable signer, like the payer it precedes), and EVERY
 *  instruction index — program and accounts — shifts by one,
 *  because lookup-loaded keys resolve after the static segment
 *  and the segment grew. The address-table lookup arrays
 *  themselves index into their tables, not into the resolved
 *  list, so the lookups tail is copied verbatim. A fresh zeroed
 *  signature slot is prepended for the sponsor; signers fill
 *  their own slots by pubkey (signSolanaTransaction), so the
 *  wallet-then-sponsor signing order is unchanged.
 *  Guards, by name: the transaction's current first key must
 *  be the expected payer (a venue build that names anyone
 *  else is not rewritten), and the sponsor must not already
 *  appear among the static keys (a transaction that already
 *  involves the sponsor's key is refused rather than
 *  corrupted). */
export function insertSolanaFeePayer(txBase64: string, sponsorAddress: string, expectedPayerAddress: string): string {
  const parts = parseSolanaTransaction(txBase64);
  const sponsor = base58Decode(sponsorAddress);
  const sponsorHex = bytesToHex(sponsor);
  if (!parts.accountKeys.length || bytesToHex(parts.accountKeys[0]) !== bytesToHex(base58Decode(expectedPayerAddress))) {
    throw new Error('fee payer rewrite refused: the transaction does not name the expected payer first');
  }
  if (parts.accountKeys.some((k) => bytesToHex(k) === sponsorHex)) {
    throw new Error('fee payer rewrite refused: the sponsor key already appears in the transaction');
  }
  const message = parts.message;
  let at = 0;
  let versionByte: number | null = null;
  if (parts.version !== 'legacy') { versionByte = message[0]; at = 1; }
  const numRequiredSignatures = message[at];
  const numReadonlySigned = message[at + 1];
  const numReadonlyUnsigned = message[at + 2];
  at += 3;
  const keyCount = readShortvec(message, at);
  at = keyCount.next + keyCount.value * 32;
  const blockhash = message.subarray(at, at + 32);
  at += 32;
  const ixCount = readShortvec(message, at);
  at = ixCount.next;
  const ixs: Array<{ programIdIndex: number; accountIndices: number[]; data: Uint8Array }> = [];
  for (let i = 0; i < ixCount.value; i++) {
    const programIdIndex = message[at++];
    const acctCount = readShortvec(message, at);
    at = acctCount.next;
    const accountIndices = [...message.subarray(at, at + acctCount.value)];
    at += acctCount.value;
    const dataLen = readShortvec(message, at);
    at = dataLen.next;
    const data = message.subarray(at, at + dataLen.value);
    at += dataLen.value;
    ixs.push({ programIdIndex, accountIndices, data });
  }
  const lookupsTail = message.subarray(at); // v0 lookups, verbatim
  const out: number[] = [];
  if (versionByte !== null) out.push(versionByte);
  out.push(numRequiredSignatures + 1, numReadonlySigned, numReadonlyUnsigned);
  out.push(...compactU16(parts.accountKeys.length + 1));
  for (const b of sponsor) out.push(b);
  for (const k of parts.accountKeys) for (const b of k) out.push(b);
  for (const b of blockhash) out.push(b);
  out.push(...compactU16(ixs.length));
  for (const ix of ixs) {
    out.push(ix.programIdIndex + 1);
    out.push(...compactU16(ix.accountIndices.length));
    for (const idx of ix.accountIndices) out.push(idx + 1);
    out.push(...compactU16(ix.data.length));
    for (const b of ix.data) out.push(b);
  }
  for (const b of lookupsTail) out.push(b);
  const newMessage = new Uint8Array(out);
  const wire: number[] = [...compactU16(parts.signatureCount + 1)];
  for (let i = 0; i < 64; i++) wire.push(0); // the sponsor's empty slot
  for (let i = 0; i < parts.signatureCount * 64; i++) wire.push(parts.wire[parts.messageOffset - parts.signatureCount * 64 + i]);
  for (const b of newMessage) wire.push(b);
  return b64(new Uint8Array(wire));
}

/** The priority fee a compiled transaction asks for, in
 *  lamports: SetComputeUnitPrice (micro-lamports per CU) ×
 *  SetComputeUnitLimit, read from its ComputeBudget
 *  instructions. Zero when the transaction carries neither —
 *  and when a ComputeBudget program is lookup-loaded (its
 *  index beyond the static keys), the instruction is skipped:
 *  the base fee still bounds the judge, and a venue build
 *  that hides its budget program in a lookup table is not
 *  guessed at. */
export function solanaTxPriorityFeeLamports(txBase64: string): number {
  let parts: SolanaTxParts;
  try {
    parts = parseSolanaTransaction(txBase64);
  } catch {
    return 0;
  }
  const budgetHex = bytesToHex(base58Decode(COMPUTE_BUDGET_PROGRAM_ID));
  let limit = 0;
  let priceMicro = 0n;
  for (const ix of solanaMessageInstructions(parts)) {
    const program = parts.accountKeys[ix.programIdIndex];
    if (!program || bytesToHex(program) !== budgetHex) continue;
    if (ix.data.length === 5 && ix.data[0] === 2) {
      limit = new DataView(ix.data.buffer, ix.data.byteOffset + 1, 4).getUint32(0, true);
    } else if (ix.data.length === 9 && ix.data[0] === 3) {
      priceMicro = new DataView(ix.data.buffer, ix.data.byteOffset + 1, 8).getBigUint64(0, true);
    }
  }
  if (!limit || priceMicro === 0n) return 0;
  return Number((priceMicro * BigInt(limit)) / 1_000_000n);
}

/** The wallet's native SOL outflow in a parsed transaction: the
 *  sum of System Program transfers (disc 2) whose source account
 *  is the wallet — the amount the wallet's policy cap judges for
 *  a raw sign-transaction call. Token transfers ride token
 *  accounts, not the wallet key directly; their authorized
 *  amounts are extracted by solanaTokenOutflows below and judged
 *  by the same caller. */
export function solanaNativeOutflow(parts: SolanaTxParts, walletPubkey: Uint8Array): bigint {
  const systemHex = bytesToHex(base58Decode(SYSTEM_PROGRAM_ID));
  const walletHex = bytesToHex(walletPubkey);
  const walletIndex = parts.accountKeys.findIndex((k) => bytesToHex(k) === walletHex);
  if (walletIndex < 0) return 0n;
  let total = 0n;
  for (const ix of solanaMessageInstructions(parts)) {
    const program = parts.accountKeys[ix.programIdIndex];
    if (!program || bytesToHex(program) !== systemHex) continue;
    if (ix.data.length !== 12) continue;
    const disc = new DataView(ix.data.buffer, ix.data.byteOffset, 4).getUint32(0, true);
    if (disc !== 2) continue;
    if (ix.accountIndices[0] !== walletIndex) continue;
    total += new DataView(ix.data.buffer, ix.data.byteOffset + 4, 8).getBigUint64(0, true);
  }
  return total;
}

/** The token outflows a wallet authorizes in a parsed
 *  transaction: for every Token / Token-2022 transfer-class
 *  instruction (transfer = disc 3, transferChecked = disc 12,
 *  transferCheckedWithFee = disc 26) whose AUTHORITY account is
 *  the wallet, the raw amount it moves. The raw sign-transaction
 *  door needs this: judging native outflow alone handed the
 *  policy judge a null amount for a pure token spend, so the
 *  wallet's spend cap never applied to caller-supplied token
 *  transactions (money-path audit D2, 2026-12-06). One entry per
 *  instruction — the judge checks each against the cap, since a
 *  raw transaction can mix assets whose raw units are not
 *  commensurable. Accounts resolved through address lookup
 *  tables are not in the static key list; a signer-authority is
 *  always a static key, so an unresolvable owner index is never
 *  the signing wallet and is skipped. */
export function solanaTokenOutflows(parts: SolanaTxParts, walletPubkey: Uint8Array): bigint[] {
  const tokenHex = bytesToHex(base58Decode(TOKEN_PROGRAM_ID));
  const token22Hex = bytesToHex(base58Decode(TOKEN_2022_PROGRAM_ID));
  const walletHex = bytesToHex(walletPubkey);
  const out: bigint[] = [];
  for (const ix of solanaMessageInstructions(parts)) {
    const program = parts.accountKeys[ix.programIdIndex];
    if (!program) continue;
    const programHex = bytesToHex(program);
    if (programHex !== tokenHex && programHex !== token22Hex) continue;
    const disc = ix.data[0];
    // transfer: accounts [source, destination, owner]
    // transferChecked(/WithFee): [source, mint, destination, owner]
    const ownerSlot = disc === 3 ? 2 : (disc === 12 || disc === 26) ? 3 : -1;
    if (ownerSlot < 0 || ix.data.length < 9) continue;
    const ownerIndex = ix.accountIndices[ownerSlot];
    if (ownerIndex === undefined) continue;
    const owner = parts.accountKeys[ownerIndex];
    if (!owner || bytesToHex(owner) !== walletHex) continue;
    out.push(new DataView(ix.data.buffer, ix.data.byteOffset + 1, 8).getBigUint64(0, true));
  }
  return out;
}

/** The same outflows with their mints, where the wire carries
 *  them (senda-seam pass, 2026-12-24): a transferChecked /
 *  transferCheckedWithFee instruction names its mint in its
 *  own account list (slot 1), so the mint is a wire fact; a
 *  plain transfer names only the source account — its mint
 *  cannot be read off the wire, and the detail records null
 *  for it rather than a guess. The sign door chains these
 *  into the audit record so Coffer's own trail can attribute
 *  an outbound token movement to its coin. */
export function solanaTokenOutflowDetails(parts: SolanaTxParts, walletPubkey: Uint8Array): Array<{ amount: bigint; mint: string | null }> {
  const tokenHex = bytesToHex(base58Decode(TOKEN_PROGRAM_ID));
  const token22Hex = bytesToHex(base58Decode(TOKEN_2022_PROGRAM_ID));
  const walletHex = bytesToHex(walletPubkey);
  const out: Array<{ amount: bigint; mint: string | null }> = [];
  for (const ix of solanaMessageInstructions(parts)) {
    const program = parts.accountKeys[ix.programIdIndex];
    if (!program) continue;
    const programHex = bytesToHex(program);
    if (programHex !== tokenHex && programHex !== token22Hex) continue;
    const disc = ix.data[0];
    const ownerSlot = disc === 3 ? 2 : (disc === 12 || disc === 26) ? 3 : -1;
    if (ownerSlot < 0 || ix.data.length < 9) continue;
    const ownerIndex = ix.accountIndices[ownerSlot];
    if (ownerIndex === undefined) continue;
    const owner = parts.accountKeys[ownerIndex];
    if (!owner || bytesToHex(owner) !== walletHex) continue;
    let mint: string | null = null;
    if (disc === 12 || disc === 26) {
      const mintKey = parts.accountKeys[ix.accountIndices[1]];
      if (mintKey) mint = base58Encode(mintKey);
    }
    out.push({ amount: new DataView(ix.data.buffer, ix.data.byteOffset + 1, 8).getBigUint64(0, true), mint });
  }
  return out;
}

export interface ProgramInstructionShape {
  programId: string;
  accounts: Array<{ pubkey: string; signer: boolean; writable: boolean }>;
  data: Uint8Array;
}

/** Serialize a transaction from arbitrary program instructions
 *  under one fee payer — the generic form of the transfer builders
 *  above, for program doors whose instructions are not transfers
 *  (the Winternitz vault's open/split/close, the launch plans, the
 *  venue builds). Same compiler; the caller supplies the blockhash
 *  it read. Unsigned by construction.
 *
 *  Format: this builder keeps the LEGACY default — the program
 *  doors pin their own wire shapes in their own suites (the
 *  launch fixtures are byte-verified against the token program's
 *  own clients), so their flip to v0 is their own proven pass,
 *  not a side effect of the transfer pass. A caller may still
 *  pin 'v0' explicitly here. */
export function buildSolanaProgramTx(input: {
  feePayer: string;
  blockhash: string;
  instructions: ProgramInstructionShape[];
  version?: SolanaTxVersion;
}): string {
  const ixs: TxInstruction[] = input.instructions.map((ix) => ({
    programId: base58Decode(ix.programId),
    accounts: ix.accounts.map((a) => ({ pubkey: base58Decode(a.pubkey), signer: a.signer, writable: a.writable })),
    data: ix.data,
  }));
  return serializeTx(input.version ?? 'legacy', base58Decode(input.feePayer), base58Decode(input.blockhash), ixs);
}

// ---- Token-2022 mint creation (the launch service, 2026-12-23) ----
//
// The house launch machinery, generalized from the two proven
// builders: ItsNotAILABS/Stocklana's create_mnty_solana.mjs (the
// issuer core — Token-2022, supply minted in the creation tx,
// authority revoked in the same tx) and the ShopStream Launchpad
// rail's lpBuildMintCreatePlan (the extension + metadata set,
// byte-verified against @solana-program/token-2022 0.20.1 in
// qa_round250). Every layout below was ALSO cross-checked
// byte-for-byte against the program authors' own clients
// (@solana/spl-token + @solana/spl-token-metadata) — the fixtures
// are pinned in test/launch.test.ts. Nothing here is a guessed
// layout.
//
// Extension judgment (each judged, none adopted silently):
//  - TokenMetadata + MetadataPointer: YES — a launched token
//    carries its name/symbol/URI on the mint itself.
//  - TransferFeeConfig: YES — the issuer's own term, withheld to
//    the issuer (Stocklana + ShopStream both carry it).
//  - MintCloseAuthority: YES — lets a zero-supply mint be closed
//    and its rent reclaimed; authority is the issuer wallet.
//  - NonTransferable: YES as an option — soulbound instruments
//    (the Sendapay bearer shape); recipient token accounts must
//    carry the NonTransferableAccount extension, named wherever
//    the option is offered.
//  - ConfidentialTransferMint: YES, with terms (Aries pass,
//    2026-12-24 — the standing refusal this builder carried is
//    ANSWERED, not routed around; TOKEN3-DESIGN §4/§5 is the
//    record). The refusal's two reasons, answered: (1) "born
//    watched" is preserved on the PUBLIC leg — a CT token
//    account's public amount stays exactly as readable as any
//    token's, so kept-state reads and deposit detection read
//    the public leg unchanged, and deposits/withdrawals (the
//    edges where value crosses) are public amounts by the
//    protocol's own construction; only the confidential leg
//    is unreadable to the read path, and amount visibility
//    moves to the mint's AUDITOR key, held by the house —
//    visible to the house, hidden from the public. (2) The
//    ElGamal-key wall (the key a builder "cannot generate")
//    is machinery now: the auditor keypair is derived from a
//    dedicated house signer through the solana-zk-sdk
//    derivation (design §5.3), so the secret is never a loose
//    key — custody is custody of the signer. The judged terms
//    live at the door (handler.ts): a CT launch REQUIRES the
//    auditor term, the easy flavor refuses CT by name, and a
//    fee'd CT launch refuses by name (the ConfidentialTransfer
//    fee extensions are not adopted — design §3).
//  - PermanentDelegate: NOT offered — a delegate that can seize
//    or burn any holder's tokens from any account is not a term
//    a house launch sells; refused by name at the door.
//  - DefaultAccountState / InterestBearingConfig / TransferHook:
//    NOT offered in this pass — default-frozen breaks receiving,
//    interest-bearing rewrites accounting semantics the reserve
//    law reads 1:1, and a transfer hook is a separate program
//    the launch would have to ship and audit. Named, not built.

export const RENT_SYSVAR_ID = 'SysvarRent111111111111111111111111111111111';

/** TLV value sizes (bytes) of the Token-2022 mint extensions
 *  this builder can write — the program authors' getTypeLen. */
export const TOKEN2022_EXTENSION_VALUE_LEN: Record<string, number> = {
  transfer_fee_config: 108,
  mint_close_authority: 32,
  metadata_pointer: 64,
  non_transferable: 0,
  confidential_transfer_mint: 65,
};

/** TLV value sizes (bytes) of the Token-2022 ACCOUNT
 *  extensions a mint's extension set forces onto its token
 *  accounts — @solana/spl-token's getTypeLen for the account
 *  side. ConfidentialTransferAccount is 295 (design §3's
 *  layout: approved 1 ‖ elgamal pubkey 32 ‖ pending lo/hi
 *  ciphertexts 64+64 ‖ available ciphertext 64 ‖ decryptable
 *  balance 36 ‖ credit flags 1+1 ‖ four PodU64 counters 32);
 *  NonTransferableAccount is a zero-length marker. */
export const TOKEN2022_ACCOUNT_EXTENSION_VALUE_LEN: Record<string, number> = {
  confidential_transfer_mint: 295,
  non_transferable: 0,
};

/** The exact account size a token account of a mint with
 *  these extensions occupies — @solana/spl-token's
 *  getAccountLenForMint reproduced over the same two-length
 *  discipline as token2022MintSpace: no account extensions →
 *  the bare 165-byte account; with any, the base gains the
 *  1-byte account-type field + a 4-byte TLV header per
 *  extension. A CT mint's accounts are 465 bytes — the figure
 *  the launch judge must price (the ATA program creates the
 *  account at this length and debits its rent from the
 *  funder, so a judge priced at 165 would understate a CT
 *  launch's true cost by the extension's rent). */
export function token2022AccountSpace(mintExtensions: string[]): number {
  const names = [...new Set(mintExtensions)];
  const accountExts = names.filter((n) => TOKEN2022_ACCOUNT_EXTENSION_VALUE_LEN[n] !== undefined);
  if (!accountExts.length) return 165;
  let len = 165 + 1;
  for (const name of accountExts) len += 4 + TOKEN2022_ACCOUNT_EXTENSION_VALUE_LEN[name];
  if (len === 355) len += 2;
  return len;
}

/** The packed length of a TokenMetadata value (the variable
 *  extension's payload): update authority (32) ‖ mint (32) ‖
 *  name ‖ symbol ‖ uri as u32-length-prefixed strings ‖ the
 *  additional-metadata count (u32, zero — this builder writes
 *  none). Mirrors @solana/spl-token-metadata's pack(). */
export function tokenMetadataPackedLen(meta: { name: string; symbol: string; uri: string }): number {
  const enc = new TextEncoder();
  return 32 + 32 + 4 + enc.encode(meta.name).length + 4 + enc.encode(meta.symbol).length
    + 4 + enc.encode(meta.uri).length + 4;
}

/** The exact account size a Token-2022 mint with these
 *  extensions occupies — @solana/spl-token's getMintLen,
 *  reproduced: no extensions → the bare 82-byte mint; with
 *  extensions the base is the 165-byte ACCOUNT size + 1
 *  account-type byte + a 4-byte TLV header per extension (+ the
 *  packed metadata length), and a total that lands exactly on
 *  the multisig size (355) grows by the 2-byte type field.
 *  Called WITH metadata this is the FINAL size (the rent basis
 *  and the read-back expectation); called with null metadata
 *  over the same extension set it is the FIXED-extension
 *  length — the only length a CreateAccount for the mint may
 *  carry (see buildToken2022MintPlan's two-length note). */
export function token2022MintSpace(
  extensions: string[],
  metadata: { name: string; symbol: string; uri: string } | null,
): number {
  const names = [...new Set(extensions)];
  if (!names.length && !metadata) return 82;
  let len = 165 + 1;
  for (const name of names) {
    const valueLen = TOKEN2022_EXTENSION_VALUE_LEN[name];
    if (valueLen === undefined) throw new Error(`unknown Token-2022 extension: ${name}`);
    len += 4 + valueLen;
  }
  if (metadata) len += 4 + tokenMetadataPackedLen(metadata);
  if (len === 355) len += 2;
  return len;
}

function cOptionPubkey(address: string | null): Uint8Array {
  if (!address) return new Uint8Array([0]);
  const out = new Uint8Array(33);
  out[0] = 1;
  out.set(base58Decode(address), 1);
  return out;
}

function borshString(s: string): Uint8Array {
  const bytes = new TextEncoder().encode(s);
  return concatBytes([new Uint8Array(u32le(bytes.length)), bytes]);
}

const TOKEN_METADATA_INITIALIZE_DISC = new Uint8Array([210, 225, 30, 162, 88, 184, 77, 141]);
const TOKEN_METADATA_UPDATE_FIELD_DISC = new Uint8Array([221, 233, 49, 45, 181, 202, 220, 200]);
/** A URI longer than this rides an UpdateField instruction after
 *  the initialize instead (the ShopStream builder's law: the
 *  initialize stays small; the field update carries the rest). */
export const TOKEN_METADATA_URI_INLINE_MAX = 64;

export interface Token2022MintTerms {
  /** The fee payer + mint/freeze/config authority wallet. */
  payer: string;
  /** The fresh mint address (its keypair signs CreateAccount). */
  mint: string;
  decimals: number;
  /** Whole supply, raw base units, minted in the creation tx. */
  supplyRaw: string;
  /** Where the supply lands: this owner's ATA of the new mint. */
  supplyOwner: string;
  /** 'revoke' — setAuthority(MintTokens → null) in the same tx
   *  (the Stocklana shape: provably fixed supply). 'retain' —
   *  the payer stays mint authority; top-ups run through the
   *  launch mint door under policy + the reserve cap.
   *  'multisig' — the supply is minted under the payer's
   *  authority in this tx, then the mint authority is handed
   *  to a fresh Token-2022 multisig account (terms.multisig)
   *  in the same tx: from that moment minting needs m-of-n of
   *  the named external signers, and Coffer holds no minting
   *  power at all — the authority structure for launches whose
   *  issuance must answer to a committee, not a wallet. */
  mintAuthorityMode: 'revoke' | 'retain' | 'multisig';
  /** The multisig handover (mode 'multisig'): the fresh
   *  multisig account (its keypair signs its CreateAccount),
   *  the signer set, the threshold, and the account's rent.
   *  The account is 355 bytes (MULTISIG_SIZE: m + n + flag +
   *  11 signer slots), initialized by InitializeMultisig —
   *  byte-verified against @solana/spl-token's
   *  createInitializeMultisigInstruction (data [2, m]; keys
   *  [multisig(w), rent, ...signers]). */
  multisig?: {
    address: string;
    signers: string[];
    required: number;
    rentLamports: number;
  };
  /** null — no freeze authority exists (the default, and the
   *  strongest holder protection). Otherwise the payer. */
  freezeAuthority: string | null;
  transferFee: { bps: number; maxFeeRaw: string } | null;
  /** The payer as mint-close authority (default in the service). */
  mintCloseAuthority: boolean;
  nonTransferable: boolean;
  /** The Confidential Transfer terms (Aries pass, design §5.1):
   *  null — the mint carries no CT extension. Present — the
   *  plan writes InitializeConfidentialTransferMint before
   *  InitializeMint, carrying: the configuration authority (a
   *  Solana address — it may rotate the auditor key and change
   *  the approval posture; it cannot mint, freeze, or move
   *  tokens), the auto-approve posture for new holder
   *  accounts, and the AUDITOR ElGamal pubkey as base58 of the
   *  raw 32 bytes of the compressed Ristretto point — an
   *  ElGamal pubkey is NOT a Solana address and is never
   *  validated or rendered as one. The auditor term is
   *  REQUIRED by the door for any CT launch (a house CT mint
   *  without the house auditor key is refused by name there);
   *  the builder refuses a malformed pubkey here. */
  confidentialTransfer?: {
    authority: string;
    autoApproveNewAccounts: boolean;
    auditorElgamalPubkey: string;
  } | null;
  /** On-mint metadata; the MetadataPointer (to the mint itself)
   *  is implied whenever this is present. */
  metadata: { name: string; symbol: string; uri: string } | null;
  /** Rent for the mint account, read from the cluster. */
  mintRentLamports: number;
  /** Rent for the supply ATA (a bare 165-byte token account). */
  ataRentLamports: number;
}

/** The creation plan: account space + the exact instruction
 *  list, in the program's own order — CreateAccount, extension
 *  initializers, InitializeMint, metadata, ATA, mint, revoke.
 *
 *  TWO lengths, deliberately (the SolSend finding, 2026-12-24,
 *  HYLO — proven on devnet three times): `space` is the FINAL
 *  account size (fixed extensions + the packed TokenMetadata),
 *  and it prices the rent — the account is funded at the full
 *  final size's rent. But the CreateAccount itself must carry
 *  `createSpace`, the FIXED-extension length only (the final
 *  size minus the variable-length TokenMetadata entry):
 *  InitializeMint validates the account length against the
 *  fixed extensions, and an account created at the full final
 *  size is refused with InvalidAccountData. The TokenMetadata
 *  Initialize instruction reallocates the account to the final
 *  size inside the same transaction (the lamports are already
 *  there), and UpdateField reallocates again when it carries a
 *  longer URI. The corrected construction is the one the
 *  SolSend devnet twin was minted with (create 270, funded at
 *  the 465-byte rent, read back at exactly 465 bytes —
 *  ~/workspace/coffer-coin-two/SOLSEND-LAUNCH-RECORD.md). */
export function buildToken2022MintPlan(terms: Token2022MintTerms): { space: number; createSpace: number; instructions: ProgramInstructionShape[] } {
  const extensions: string[] = [];
  if (terms.transferFee) extensions.push('transfer_fee_config');
  if (terms.mintCloseAuthority) extensions.push('mint_close_authority');
  if (terms.nonTransferable) extensions.push('non_transferable');
  if (terms.confidentialTransfer) extensions.push('confidential_transfer_mint');
  if (terms.metadata) extensions.push('metadata_pointer');
  const space = token2022MintSpace(extensions, terms.metadata);
  const createSpace = terms.metadata ? token2022MintSpace(extensions, null) : space;
  const mintWritable = { pubkey: terms.mint, signer: false, writable: true };
  const ixs: ProgramInstructionShape[] = [];
  // System CreateAccount: u32 0 · u64 lamports (the FULL final
  // size's rent, from terms) · u64 space (createSpace — the
  // fixed-extension length, NOT the final size) · owner.
  ixs.push({
    programId: SYSTEM_PROGRAM_ID,
    accounts: [
      { pubkey: terms.payer, signer: true, writable: true },
      { pubkey: terms.mint, signer: true, writable: true },
    ],
    data: concatBytes([
      new Uint8Array(u32le(0)), new Uint8Array(u64le(BigInt(terms.mintRentLamports))),
      new Uint8Array(u64le(BigInt(createSpace))), base58Decode(TOKEN_2022_PROGRAM_ID),
    ]),
  });
  if (terms.transferFee) {
    // TransferFeeExtension 26 · InitializeTransferFeeConfig 0:
    // COption config authority · COption withdraw authority ·
    // u16 bps · u64 maximum fee. Both authorities are the payer.
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable],
      data: concatBytes([
        new Uint8Array([26, 0]), cOptionPubkey(terms.payer), cOptionPubkey(terms.payer),
        new Uint8Array([terms.transferFee.bps & 0xff, (terms.transferFee.bps >> 8) & 0xff]),
        new Uint8Array(u64le(BigInt(terms.transferFee.maxFeeRaw))),
      ]),
    });
  }
  if (terms.mintCloseAuthority) {
    // InitializeMintCloseAuthority 25: COption close authority.
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable],
      data: concatBytes([new Uint8Array([25]), cOptionPubkey(terms.payer)]),
    });
  }
  if (terms.nonTransferable) {
    // InitializeNonTransferableMint 32 (the whole instruction).
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable],
      data: new Uint8Array([32]),
    });
  }
  if (terms.confidentialTransfer) {
    // ConfidentialTransferExtension 27 · InitializeMint 0:
    // authority as a flat OptionalNonZeroPubkey (32 bytes,
    // zeroed = none) · auto-approve as a PodBool · the auditor
    // ElGamal pubkey as a flat OptionalNonZeroElGamalPubkey
    // (32 raw bytes of the compressed Ristretto point — the
    // same 65-byte payload the extension state carries,
    // TOKEN3-DESIGN §3). The layout is the program's own
    // ConfidentialTransferMint state serialization.
    const auditor = base58Decode(terms.confidentialTransfer.auditorElgamalPubkey);
    if (auditor.length !== 32) {
      throw new Error('confidentialTransfer.auditorElgamalPubkey must be base58 of exactly 32 bytes (a compressed Ristretto point — not a Solana address)');
    }
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable],
      data: concatBytes([
        new Uint8Array([27, 0]),
        base58Decode(terms.confidentialTransfer.authority),
        new Uint8Array([terms.confidentialTransfer.autoApproveNewAccounts ? 1 : 0]),
        auditor,
      ]),
    });
  }
  if (terms.metadata) {
    // MetadataPointerExtension 39 · Initialize 0: authority and
    // metadata address as FLAT 32-byte slots (zeroed = none) —
    // the pointer names the mint itself, the authority the payer.
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable],
      data: concatBytes([
        new Uint8Array([39, 0]), base58Decode(terms.payer), base58Decode(terms.mint),
      ]),
    });
  }
  // InitializeMint 0: decimals · mint authority · COption freeze.
  ixs.push({
    programId: TOKEN_2022_PROGRAM_ID,
    accounts: [mintWritable, { pubkey: RENT_SYSVAR_ID, signer: false, writable: false }],
    data: concatBytes([
      new Uint8Array([0, terms.decimals]), base58Decode(terms.payer), cOptionPubkey(terms.freezeAuthority),
    ]),
  });
  if (terms.metadata) {
    // TokenMetadata Initialize: the interface discriminator,
    // then name/symbol/uri as borsh strings. A URI over the
    // inline max is written empty here and set by UpdateField
    // (field 2 = Uri, as a u32 data-enum tag) in the same tx.
    const inlineUri = new TextEncoder().encode(terms.metadata.uri).length <= TOKEN_METADATA_URI_INLINE_MAX
      ? terms.metadata.uri : '';
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [
        { pubkey: terms.mint, signer: false, writable: true },
        { pubkey: terms.payer, signer: false, writable: false },
        { pubkey: terms.mint, signer: false, writable: false },
        { pubkey: terms.payer, signer: true, writable: false },
      ],
      data: concatBytes([
        TOKEN_METADATA_INITIALIZE_DISC,
        borshString(terms.metadata.name), borshString(terms.metadata.symbol), borshString(inlineUri),
      ]),
    });
    if (inlineUri !== terms.metadata.uri) {
      ixs.push({
        programId: TOKEN_2022_PROGRAM_ID,
        accounts: [
          { pubkey: terms.mint, signer: false, writable: true },
          { pubkey: terms.payer, signer: true, writable: false },
        ],
        data: concatBytes([
          TOKEN_METADATA_UPDATE_FIELD_DISC, new Uint8Array(u32le(2)), borshString(terms.metadata.uri),
        ]),
      });
    }
  }
  if (terms.multisig) {
    // The multisig account is created + initialized BEFORE
    // the mint's supply exists, so the handover at the end of
    // the plan names an initialized account: CreateAccount
    // (355 bytes, Token-2022-owned), then InitializeMultisig
    // (disc 2 · u8 threshold; keys [multisig, rent, signers]).
    ixs.push({
      programId: SYSTEM_PROGRAM_ID,
      accounts: [
        { pubkey: terms.payer, signer: true, writable: true },
        { pubkey: terms.multisig.address, signer: true, writable: true },
      ],
      data: concatBytes([
        new Uint8Array(u32le(0)), new Uint8Array(u64le(BigInt(terms.multisig.rentLamports))),
        new Uint8Array(u64le(355n)), base58Decode(TOKEN_2022_PROGRAM_ID),
      ]),
    });
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [
        { pubkey: terms.multisig.address, signer: false, writable: true },
        { pubkey: RENT_SYSVAR_ID, signer: false, writable: false },
        ...terms.multisig.signers.map((s) => ({ pubkey: s, signer: false, writable: false })),
      ],
      data: new Uint8Array([2, terms.multisig.required]),
    });
  }
  const supplyAta = associatedTokenAddress(terms.supplyOwner, terms.mint, TOKEN_2022_PROGRAM_ID);
  ixs.push(ixCreateAssociatedTokenAccount(terms.payer, supplyAta, terms.supplyOwner, terms.mint));
  ixs.push(ixMintToChecked(terms.mint, supplyAta, terms.payer, terms.supplyRaw, terms.decimals));
  if (terms.mintAuthorityMode === 'revoke') {
    // SetAuthority 6 · MintTokens (0) · COption(null): no mint
    // authority exists anywhere after this transaction.
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable, { pubkey: terms.payer, signer: true, writable: false }],
      data: new Uint8Array([6, 0, 0]),
    });
  }
  if (terms.mintAuthorityMode === 'multisig' && terms.multisig) {
    // SetAuthority 6 · MintTokens (0) · COption(some multisig):
    // the mint authority leaves Coffer entirely, to the
    // committee account initialized above.
    ixs.push({
      programId: TOKEN_2022_PROGRAM_ID,
      accounts: [mintWritable, { pubkey: terms.payer, signer: true, writable: false }],
      data: concatBytes([new Uint8Array([6, 0]), cOptionPubkey(terms.multisig.address)]),
    });
  }
  return { space, createSpace, instructions: ixs };
}

/** ConfidentialTransferExtension 27 · UpdateMint 1 — the
 *  auditor-rotation instruction (design §5.3: rotation is the
 *  program's own UpdateMint, executed under the mint's CT
 *  authority): new authority as a flat OptionalNonZeroPubkey
 *  (32 bytes, zeroed = none) · auto-approve PodBool · the new
 *  auditor ElGamal pubkey as a flat OptionalNonZeroElGamalPubkey
 *  (32 raw bytes, zeroed = no auditor — the launch door refuses
 *  that shape for a house mint before this builder is reached;
 *  the builder carries it because the program does). Keys:
 *  [mint (w), authority (signer)]. */
export function ixUpdateConfidentialTransferMint(input: {
  mint: string;
  authority: string;
  newAuthority: string | null;
  autoApproveNewAccounts: boolean;
  newAuditorElgamalPubkey: string | null;
}): ProgramInstructionShape {
  const newAuthority = input.newAuthority ? base58Decode(input.newAuthority) : new Uint8Array(32);
  if (newAuthority.length !== 32) throw new Error('newAuthority must be a Solana address (32 bytes) or null');
  const newAuditor = input.newAuditorElgamalPubkey ? base58Decode(input.newAuditorElgamalPubkey) : new Uint8Array(32);
  if (newAuditor.length !== 32) {
    throw new Error('newAuditorElgamalPubkey must be base58 of exactly 32 bytes (a compressed Ristretto point — not a Solana address) or null');
  }
  return {
    programId: TOKEN_2022_PROGRAM_ID,
    accounts: [
      { pubkey: input.mint, signer: false, writable: true },
      { pubkey: input.authority, signer: true, writable: false },
    ],
    data: concatBytes([
      new Uint8Array([27, 1]), newAuthority,
      new Uint8Array([input.autoApproveNewAccounts ? 1 : 0]),
      newAuditor,
    ]),
  };
}

/** Create the associated token account (the ATA program's
 *  idempotent-by-construction create; empty data). */
export function ixCreateAssociatedTokenAccount(
  funder: string, ata: string, owner: string, mint: string,
): ProgramInstructionShape {
  return {
    programId: ATA_PROGRAM_ID,
    accounts: [
      { pubkey: funder, signer: true, writable: true },
      { pubkey: ata, signer: false, writable: true },
      { pubkey: owner, signer: false, writable: false },
      { pubkey: mint, signer: false, writable: false },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: TOKEN_2022_PROGRAM_ID, signer: false, writable: false },
    ],
    data: new Uint8Array(0),
  };
}

/** BurnChecked 15: u64 amount · u8 decimals. The account's
 *  owner signs; the mint's supply falls by the amount. Byte
 *  shape cross-checked against @solana/spl-token's
 *  createBurnCheckedInstruction (fixture pinned in
 *  test/token-launch-flavors.test.ts). */
export function ixBurnChecked(
  mint: string, account: string, owner: string, amountRaw: string, decimals: number,
): ProgramInstructionShape {
  return {
    programId: TOKEN_2022_PROGRAM_ID,
    accounts: [
      { pubkey: account, signer: false, writable: true },
      { pubkey: mint, signer: false, writable: true },
      { pubkey: owner, signer: true, writable: false },
    ],
    data: concatBytes([new Uint8Array([15]), new Uint8Array(u64le(BigInt(amountRaw))), new Uint8Array([decimals])]),
  };
}

/** MintToChecked 14: u64 amount · u8 decimals. */
export function ixMintToChecked(
  mint: string, destination: string, authority: string, amountRaw: string, decimals: number,
): ProgramInstructionShape {
  return {
    programId: TOKEN_2022_PROGRAM_ID,
    accounts: [
      { pubkey: mint, signer: false, writable: true },
      { pubkey: destination, signer: false, writable: true },
      { pubkey: authority, signer: true, writable: false },
    ],
    data: concatBytes([new Uint8Array([14]), new Uint8Array(u64le(BigInt(amountRaw))), new Uint8Array([decimals])]),
  };
}

/** Create an associated token account under a NAMED token
 *  program. The standing ixCreateAssociatedTokenAccount is
 *  Token-2022-shaped (it passes the 2022 program as the
 *  account's program); the venue doors create classic-program
 *  ATAs too (WSOL, USDC, the CPMM LP mint), whose addresses
 *  derive from the classic program — creating one through
 *  the 2022-shaped instruction would put the account at the
 *  wrong address. Same account list, the program named. */
export function ixCreateAssociatedTokenAccountFor(
  funder: string, ata: string, owner: string, mint: string, tokenProgramId: string,
): ProgramInstructionShape {
  return {
    programId: ATA_PROGRAM_ID,
    accounts: [
      { pubkey: funder, signer: true, writable: true },
      { pubkey: ata, signer: false, writable: true },
      { pubkey: owner, signer: false, writable: false },
      { pubkey: mint, signer: false, writable: false },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: tokenProgramId, signer: false, writable: false },
    ],
    data: new Uint8Array(0),
  };
}

/** System Program Transfer (disc 2) as a bare instruction —
 *  the pool-create composition wraps native SOL into a WSOL
 *  account with this + ixSyncNative. */
export function ixSystemTransfer(from: string, to: string, lamports: bigint): ProgramInstructionShape {
  return {
    programId: SYSTEM_PROGRAM_ID,
    accounts: [
      { pubkey: from, signer: true, writable: true },
      { pubkey: to, signer: false, writable: true },
    ],
    data: concatBytes([new Uint8Array(u32le(2)), new Uint8Array(u64le(lamports))]),
  };
}

/** TransferChecked (disc 12) as a bare instruction against
 *  either token program — the trade door's house-fee leg. */
export function ixTransferChecked(
  source: string, mint: string, destination: string, owner: string,
  amountRaw: string, decimals: number, tokenProgramId: string,
): ProgramInstructionShape {
  return {
    programId: tokenProgramId,
    accounts: [
      { pubkey: source, signer: false, writable: true },
      { pubkey: mint, signer: false, writable: false },
      { pubkey: destination, signer: false, writable: true },
      { pubkey: owner, signer: true, writable: false },
    ],
    data: concatBytes([new Uint8Array([12]), new Uint8Array(u64le(BigInt(amountRaw))), new Uint8Array([decimals])]),
  };
}

/** SyncNative (disc 17): re-sync a native (wrapped SOL) token
 *  account's balance to its lamport balance. */
export function ixSyncNative(account: string): ProgramInstructionShape {
  return {
    programId: TOKEN_PROGRAM_ID,
    accounts: [{ pubkey: account, signer: false, writable: true }],
    data: new Uint8Array([17]),
  };
}

// ---- Venue machinery (token-launch venue pass, 2026-12-24) ----
//
// A launched coin must TRADE, not just exist. Two venue paths,
// both built from the venues' own published sources, in the
// house fixture discipline (byte shapes cross-checked against
// the authors' own clients before they are trusted):
//
// 1. Raydium CPMM (constant-product, no orderbook) — the pool
//    a launch is born tradable through on the majors. Program
//    ids + fee accounts + the index-0 amm configs are
//    Raydium's own published values (raydium-sdk-v2
//    programId.ts; the config ids read from Raydium's own v3
//    API, mainnet + devnet, 2026-12-24). Instruction layouts
//    from the official IDL (raydium-io/raydium-idl,
//    raydium_cpmm/raydium_cp_swap.json, spec 0.2.0):
//    initialize disc afaf6d1f0d989bed, swap_base_input disc
//    8fbe5adac41e33de.
// 2. pump.fun create_v2 — the easy flavor's graduation path,
//    integrated from ShopStream Round 337's in-app rail, whose
//    layout was verified there against pump's own published
//    sources (pump-fun/pump-public-docs COIN_CREATION.md:
//    discriminator d4904cec5f8b31b4, 16 accounts in IDL order,
//    mayhem off). Mainnet-only: pump's program does not exist
//    on devnet.

export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export interface CpmmVenue {
  program: string;
  feeAccount: string;
  /** The venue's index-0 amm config on this cluster (Raydium's
   *  own published default; a launch may name another config). */
  ammConfig: string;
}

export const RAYDIUM_CPMM: Record<string, CpmmVenue> = {
  'mainnet-beta': {
    program: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
    feeAccount: 'DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8',
    ammConfig: 'D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2',
  },
  devnet: {
    program: 'DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb',
    feeAccount: '3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy',
    ammConfig: '5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy',
  },
};

const seedBytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const pdaB58 = (seeds: Uint8Array[], program: string): string =>
  base58Encode(findProgramAddress(seeds, base58Decode(program)));

export function cpmmAuthority(program: string): string {
  return pdaB58([seedBytes('vault_and_lp_mint_auth_seed')], program);
}
export function cpmmPoolState(program: string, ammConfig: string, token0Mint: string, token1Mint: string): string {
  return pdaB58([seedBytes('pool'), base58Decode(ammConfig), base58Decode(token0Mint), base58Decode(token1Mint)], program);
}
export function cpmmLpMint(program: string, poolState: string): string {
  return pdaB58([seedBytes('pool_lp_mint'), base58Decode(poolState)], program);
}
export function cpmmVault(program: string, poolState: string, mint: string): string {
  return pdaB58([seedBytes('pool_vault'), base58Decode(poolState), base58Decode(mint)], program);
}
export function cpmmObservation(program: string, poolState: string): string {
  return pdaB58([seedBytes('observation'), base58Decode(poolState)], program);
}

/** Raydium's mint ordering for a pair: the SDK sorts the two
 *  mints by base58 string, and every pool on the venue follows
 *  it — token_0 is the lexicographically smaller mint. */
export function cpmmSortPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

const CPMM_INITIALIZE_DISC = new Uint8Array([0xaf, 0xaf, 0x6d, 0x1f, 0x0d, 0x98, 0x9b, 0xed]);
const CPMM_SWAP_BASE_INPUT_DISC = new Uint8Array([0x8f, 0xbe, 0x5a, 0xda, 0xc4, 0x1e, 0x33, 0xde]);

/** CPMM initialize: creates the pool state, both vaults, the
 *  LP mint and the observation state, and deposits the
 *  creator's two initial amounts in one instruction. Account
 *  order is the IDL's. The creator's token + LP accounts are
 *  ATAs the caller ensures (ixCreateAssociatedTokenAccount). */
export function ixCpmmInitialize(input: {
  program: string; creator: string; ammConfig: string;
  token0Mint: string; token1Mint: string;
  token0Program: string; token1Program: string;
  creatorToken0: string; creatorToken1: string;
  amount0: bigint; amount1: bigint; openTime: bigint;
  feeAccount: string;
}): ProgramInstructionShape {
  const authority = cpmmAuthority(input.program);
  const poolState = cpmmPoolState(input.program, input.ammConfig, input.token0Mint, input.token1Mint);
  const lpMint = cpmmLpMint(input.program, poolState);
  const creatorLpToken = associatedTokenAddress(input.creator, lpMint, TOKEN_PROGRAM_ID);
  return {
    programId: input.program,
    accounts: [
      { pubkey: input.creator, signer: true, writable: true },
      { pubkey: input.ammConfig, signer: false, writable: false },
      { pubkey: authority, signer: false, writable: false },
      { pubkey: poolState, signer: false, writable: true },
      { pubkey: input.token0Mint, signer: false, writable: false },
      { pubkey: input.token1Mint, signer: false, writable: false },
      { pubkey: lpMint, signer: false, writable: true },
      { pubkey: input.creatorToken0, signer: false, writable: true },
      { pubkey: input.creatorToken1, signer: false, writable: true },
      { pubkey: creatorLpToken, signer: false, writable: true },
      { pubkey: cpmmVault(input.program, poolState, input.token0Mint), signer: false, writable: true },
      { pubkey: cpmmVault(input.program, poolState, input.token1Mint), signer: false, writable: true },
      { pubkey: input.feeAccount, signer: false, writable: true },
      { pubkey: cpmmObservation(input.program, poolState), signer: false, writable: true },
      { pubkey: TOKEN_PROGRAM_ID, signer: false, writable: false },
      { pubkey: input.token0Program, signer: false, writable: false },
      { pubkey: input.token1Program, signer: false, writable: false },
      { pubkey: ATA_PROGRAM_ID, signer: false, writable: false },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: 'SysvarRent111111111111111111111111111111111', signer: false, writable: false },
    ],
    data: concatBytes([
      CPMM_INITIALIZE_DISC,
      new Uint8Array(u64le(input.amount0)),
      new Uint8Array(u64le(input.amount1)),
      new Uint8Array(u64le(input.openTime)),
    ]),
  };
}

/** CPMM swap_base_input: amount_in of the input mint for at
 *  least minimum_amount_out of the output mint, against the
 *  pool's constant product. Account order is the IDL's. */
export function ixCpmmSwapBaseInput(input: {
  program: string; payer: string; ammConfig: string; poolState: string;
  inputTokenAccount: string; outputTokenAccount: string;
  inputVault: string; outputVault: string;
  inputTokenProgram: string; outputTokenProgram: string;
  inputMint: string; outputMint: string;
  amountIn: bigint; minimumAmountOut: bigint;
}): ProgramInstructionShape {
  return {
    programId: input.program,
    accounts: [
      { pubkey: input.payer, signer: true, writable: false },
      { pubkey: cpmmAuthority(input.program), signer: false, writable: false },
      { pubkey: input.ammConfig, signer: false, writable: false },
      { pubkey: input.poolState, signer: false, writable: true },
      { pubkey: input.inputTokenAccount, signer: false, writable: true },
      { pubkey: input.outputTokenAccount, signer: false, writable: true },
      { pubkey: input.inputVault, signer: false, writable: true },
      { pubkey: input.outputVault, signer: false, writable: true },
      { pubkey: input.inputTokenProgram, signer: false, writable: false },
      { pubkey: input.outputTokenProgram, signer: false, writable: false },
      { pubkey: input.inputMint, signer: false, writable: false },
      { pubkey: input.outputMint, signer: false, writable: false },
      { pubkey: cpmmObservation(input.program, input.poolState), signer: false, writable: true },
    ],
    data: concatBytes([
      CPMM_SWAP_BASE_INPUT_DISC,
      new Uint8Array(u64le(input.amountIn)),
      new Uint8Array(u64le(input.minimumAmountOut)),
    ]),
  };
}

export const PUMP_PROGRAM_ID = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
export const PUMP_MAYHEM_PROGRAM_ID = 'MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e';
const PUMP_CREATE_V2_DISC = new Uint8Array([0xd4, 0x90, 0x4c, 0xec, 0x5f, 0x8b, 0x31, 0xb4]);

export function pumpBondingCurve(mint: string): string {
  return pdaB58([seedBytes('bonding-curve'), base58Decode(mint)], PUMP_PROGRAM_ID);
}
export function pumpMintAuthority(): string {
  return pdaB58([seedBytes('mint-authority')], PUMP_PROGRAM_ID);
}
export function pumpAssociatedBondingCurve(mint: string): string {
  return associatedTokenAddress(pumpBondingCurve(mint), mint, TOKEN_2022_PROGRAM_ID);
}

/** pump.fun create_v2 — the easy flavor's graduation path.
 *  Layout + account order are pump's published IDL order as
 *  integrated by ShopStream Round 337 (verified there against
 *  pump-fun/pump-public-docs COIN_CREATION.md): disc +
 *  borsh(name, symbol, uri) + creator + mayhem byte 0, the
 *  trailing cashback/custom-fee/holder-reward optionals
 *  omitted (the program reads them off). The mint keypair
 *  signs beside the creator — the caller composes the
 *  transaction and partial-signs. */
export function ixPumpCreateV2(input: {
  creator: string; mint: string; name: string; symbol: string; uri: string;
}): ProgramInstructionShape {
  const mintAuthority = pdaB58([seedBytes('mint-authority')], PUMP_PROGRAM_ID);
  const bondingCurve = pumpBondingCurve(input.mint);
  const associatedBondingCurve = pumpAssociatedBondingCurve(input.mint);
  const global = pdaB58([seedBytes('global')], PUMP_PROGRAM_ID);
  const eventAuthority = pdaB58([seedBytes('__event_authority')], PUMP_PROGRAM_ID);
  const mayhemGlobalParams = pdaB58([seedBytes('global-params')], PUMP_MAYHEM_PROGRAM_ID);
  const mayhemSolVault = pdaB58([seedBytes('sol-vault')], PUMP_MAYHEM_PROGRAM_ID);
  const mayhemState = pdaB58([seedBytes('mayhem-state'), base58Decode(input.mint)], PUMP_MAYHEM_PROGRAM_ID);
  const mayhemTokenVault = associatedTokenAddress(mayhemSolVault, input.mint, TOKEN_2022_PROGRAM_ID);
  return {
    programId: PUMP_PROGRAM_ID,
    accounts: [
      { pubkey: input.mint, signer: true, writable: true },
      { pubkey: mintAuthority, signer: false, writable: false },
      { pubkey: bondingCurve, signer: false, writable: true },
      { pubkey: associatedBondingCurve, signer: false, writable: true },
      { pubkey: global, signer: false, writable: false },
      { pubkey: input.creator, signer: true, writable: true },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: TOKEN_2022_PROGRAM_ID, signer: false, writable: false },
      { pubkey: ATA_PROGRAM_ID, signer: false, writable: false },
      { pubkey: PUMP_MAYHEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: mayhemGlobalParams, signer: false, writable: false },
      { pubkey: mayhemSolVault, signer: false, writable: true },
      { pubkey: mayhemState, signer: false, writable: true },
      { pubkey: mayhemTokenVault, signer: false, writable: true },
      { pubkey: eventAuthority, signer: false, writable: false },
      { pubkey: PUMP_PROGRAM_ID, signer: false, writable: false },
    ],
    data: concatBytes([
      PUMP_CREATE_V2_DISC,
      borshString(input.name), borshString(input.symbol), borshString(input.uri),
      base58Decode(input.creator),
      new Uint8Array([0]),
    ]),
  };
}

/** The destinations of a wallet's outflows in a parsed
 *  transaction, one entry per transfer-class instruction the
 *  wallet funds or authorizes (the escrow judge's input — the
 *  outflow extractors above answer "how much"; this answers
 *  "to whom"). Native: System transfer (disc 2) from the wallet →
 *  destination is the recipient account. Token: transfer (disc 3,
 *  mint not named in the instruction → mint null) and
 *  transferChecked(/WithFee) (disc 12/26, mint named) authorized
 *  by the wallet → destination is the recipient TOKEN account
 *  (an ATA — the judge resolves it against the allowed owner's
 *  ATAs, it is never compared to a wallet address directly). */
export interface SolanaTransferDestination {
  kind: 'native' | 'token';
  destination: string;
  mint: string | null;
  /** The token program id for token entries (Token vs Token-2022
   *  derive different ATAs); the system program id for native. */
  program: string;
  amount: bigint;
}

export function solanaTransferDestinations(parts: SolanaTxParts, walletPubkey: Uint8Array): SolanaTransferDestination[] {
  const systemHex = bytesToHex(base58Decode(SYSTEM_PROGRAM_ID));
  const tokenHex = bytesToHex(base58Decode(TOKEN_PROGRAM_ID));
  const token22Hex = bytesToHex(base58Decode(TOKEN_2022_PROGRAM_ID));
  const walletHex = bytesToHex(walletPubkey);
  const walletIndex = parts.accountKeys.findIndex((k) => bytesToHex(k) === walletHex);
  if (walletIndex < 0) return [];
  const keyAt = (index: number | undefined): string | null => {
    if (index === undefined) return null;
    const key = parts.accountKeys[index];
    return key ? base58Encode(key) : null;
  };
  const out: SolanaTransferDestination[] = [];
  for (const ix of solanaMessageInstructions(parts)) {
    const program = parts.accountKeys[ix.programIdIndex];
    if (!program) continue;
    const programHex = bytesToHex(program);
    if (programHex === systemHex) {
      if (ix.data.length !== 12) continue;
      const disc = new DataView(ix.data.buffer, ix.data.byteOffset, 4).getUint32(0, true);
      if (disc !== 2) continue;
      if (ix.accountIndices[0] !== walletIndex) continue;
      const destination = keyAt(ix.accountIndices[1]);
      if (!destination) continue;
      out.push({
        kind: 'native', destination, mint: null, program: SYSTEM_PROGRAM_ID,
        amount: new DataView(ix.data.buffer, ix.data.byteOffset + 4, 8).getBigUint64(0, true),
      });
      continue;
    }
    if (programHex === tokenHex || programHex === token22Hex) {
      const disc = ix.data[0];
      // transfer: [source, destination, owner]
      // transferChecked(/WithFee): [source, mint, destination, owner]
      const layout = disc === 3 ? { dest: 1, owner: 2, mint: -1 }
        : (disc === 12 || disc === 26) ? { dest: 2, owner: 3, mint: 1 } : null;
      if (!layout || ix.data.length < 9) continue;
      const owner = keyAt(ix.accountIndices[layout.owner]);
      if (owner === null || owner !== base58Encode(walletPubkey)) continue;
      const destination = keyAt(ix.accountIndices[layout.dest]);
      if (!destination) continue;
      out.push({
        kind: 'token', destination,
        mint: layout.mint >= 0 ? keyAt(ix.accountIndices[layout.mint]) : null,
        program: programHex === token22Hex ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID,
        amount: new DataView(ix.data.buffer, ix.data.byteOffset + 1, 8).getBigUint64(0, true),
      });
    }
  }
  return out;
}

/** The blockhash a parsed transaction's message carries (base58). */
export function solanaTxBlockhash(txBase64: string): string {
  const parts = parseSolanaTransaction(txBase64);
  const headerAt = parts.version === 'legacy' ? 0 : 1;
  const keyCount = readShortvec(parts.message, headerAt + 3);
  const at = keyCount.next + keyCount.value * 32;
  return base58Encode(parts.message.subarray(at, at + 32));
}

/** Restamp an UNSIGNED Solana transaction with a fresh blockhash
 *  (the swap-blockhash fix, 2026-12-25). Venue builds (Jupiter
 *  swaps, deBridge) embed the blockhash the VENUE fetched when it
 *  built the transaction; measured live, that blockhash can
 *  already be expired when the build reaches the signer —
 *  isBlockhashValid false, simulation answering BlockhashNotFound
 *  seconds after the door returned the build. A transaction
 *  signed over a dead blockhash can never land, yet a send race
 *  can still answer its signature (Jito returns the signature of
 *  a transaction the cluster never processes), so the submit
 *  reported a landing that did not exist — three phantom swap
 *  signatures on 2026-12-25 (invocations 12/15/16 of the $1
 *  trade) before the cause was read out of a live build.
 *  Coffer's own transfer builds fetch their blockhash at build
 *  time in the same request and never showed the defect; the
 *  invariant this restamp enforces is the same one for every
 *  build Coffer signs: the blockhash is fetched in the signing
 *  request, seconds before broadcast. The transform is purely
 *  structural — the 32 blockhash bytes inside the message are
 *  replaced; instructions, accounts, lookup tables and amounts
 *  are untouched — and it REFUSES a transaction that already
 *  carries any signature, because restamping would silently
 *  invalidate a co-signer's signature. */
export function refreshSolanaBlockhash(txBase64: string, freshBlockhash: string): string {
  const parts = parseSolanaTransaction(txBase64);
  const sigStart = readShortvec(parts.wire, 0).next;
  for (let i = 0; i < parts.signatureCount; i++) {
    const slot = parts.wire.subarray(sigStart + i * 64, sigStart + (i + 1) * 64);
    if (slot.some((b) => b !== 0)) {
      throw new Error('refusing to restamp the blockhash of a transaction that already carries a signature');
    }
  }
  const fresh = base58Decode(freshBlockhash);
  if (fresh.length !== 32) throw new Error('fresh blockhash is not 32 bytes');
  const headerAt = parts.version === 'legacy' ? 0 : 1;
  const keyCount = readShortvec(parts.message, headerAt + 3);
  const at = parts.messageOffset + keyCount.next + keyCount.value * 32;
  const wire = new Uint8Array(parts.wire);
  wire.set(fresh, at);
  return b64(wire);
}

/** Sign a base64 Solana transaction with the wallet's secret key.
 *  The wallet must be a required signer; its signature lands in
 *  its own slot (other slots are preserved as-is). Returns the
 *  signed wire (base64) and the wallet's signature (base58). */
export function signSolanaTransaction(secretKey64: Uint8Array, txBase64: string): { signedTransaction: string; signature: string } {
  const parts = parseSolanaTransaction(txBase64);
  const pubkey = secretKey64.length === 64 ? secretKey64.subarray(32) : ed25519.getPublicKey(secretKey64.subarray(0, 32));
  const pubHex = bytesToHex(pubkey);
  const slot = parts.accountKeys.findIndex((k, i) => i < parts.numRequiredSignatures && bytesToHex(k) === pubHex);
  if (slot < 0) throw new Error('this wallet is not a required signer of the transaction');
  const signature = signEd25519(secretKey64, parts.message);
  const wire = new Uint8Array(parts.wire);
  const sigStart = readShortvec(wire, 0).next + slot * 64;
  wire.set(signature, sigStart);
  return { signedTransaction: b64(wire), signature: base58Encode(signature) };
}

// ---- EVM signing (RLP + EIP-155 / EIP-191) ----

type RlpItem = Uint8Array | RlpItem[];

function rlpLengthPrefix(length: number, offset: number): number[] {
  if (length < 56) return [offset + length];
  const lenBytes: number[] = [];
  let v = length;
  while (v > 0) { lenBytes.unshift(v & 0xff); v >>= 8; }
  return [offset + 55 + lenBytes.length, ...lenBytes];
}

function rlpEncode(item: RlpItem): Uint8Array {
  if (Array.isArray(item)) {
    const payload = concatBytes(item.map(rlpEncode));
    return new Uint8Array([...rlpLengthPrefix(payload.length, 0xc0), ...payload]);
  }
  if (item.length === 1 && item[0] < 0x80) return item;
  return new Uint8Array([...rlpLengthPrefix(item.length, 0x80), ...item]);
}

function quantityBytes(v: string | number | bigint): Uint8Array {
  let n: bigint;
  if (typeof v === 'string') {
    if (!/^0x[0-9a-fA-F]*$/.test(v) && !/^\d+$/.test(v)) throw new Error(`bad quantity: ${v}`);
    n = BigInt(v === '0x' ? '0' : v);
  } else n = BigInt(v);
  if (n === 0n) return new Uint8Array(0);
  const hex = n.toString(16);
  return hexToBytes(hex.length % 2 ? '0' + hex : hex);
}

export interface EvmTxObject {
  to?: string | null;
  value?: string | number;
  data?: string;
  chainId?: string | number;
  nonce?: string | number;
  gas?: string | number;
  gasPrice?: string | number;
  from?: string;
}

/** Sign an EVM transaction object as a legacy (type-0, EIP-155)
 *  transaction — the exact object shape Coffer's transfer builds
 *  return. Returns the raw signed transaction hex + its hash. */
export function signEvmTransaction(privateKey: Uint8Array, tx: EvmTxObject): { rawTransaction: string; txHash: string } {
  if (privateKey.length !== 32) throw new Error('EVM private key must be 32 bytes');
  const chainId = tx.chainId === undefined ? 1 : Number(BigInt(tx.chainId as string));
  const to = tx.to ? hexToBytes((tx.to as string).replace(/^0x/, '')) : new Uint8Array(0);
  const data = tx.data && tx.data !== '0x' ? hexToBytes(tx.data.replace(/^0x/, '')) : new Uint8Array(0);
  const fields: RlpItem[] = [
    quantityBytes(tx.nonce ?? 0),
    quantityBytes(tx.gasPrice ?? 0),
    quantityBytes(tx.gas ?? 21000),
    to,
    quantityBytes(tx.value ?? 0),
    data,
  ];
  const sighash = keccak_256(rlpEncode([...fields, quantityBytes(chainId), new Uint8Array(0), new Uint8Array(0)]));
  const sig = secp256k1.sign(sighash, privateKey, { prehash: false, format: 'recovered' });
  // noble curves 2.x 'recovered' layout is [recovery ‖ r ‖ s].
  const v = BigInt(chainId * 2 + 35 + sig[0]);
  const raw = rlpEncode([...fields, quantityBytes(v), quantityBytes('0x' + bytesToHex(sig.subarray(1, 33))), quantityBytes('0x' + bytesToHex(sig.subarray(33, 65)))]);
  return { rawTransaction: '0x' + bytesToHex(raw), txHash: '0x' + bytesToHex(keccak_256(raw)) };
}

/** EIP-191 personal_sign over a UTF-8 message. Returns the
 *  65-byte signature as 0x hex (r ‖ s ‖ v, v = 27 + recovery). */
export function signEvmMessage(privateKey: Uint8Array, message: string): string {
  return signEvmMessageBytes(privateKey, enc.encode(message));
}

export function signEvmMessageBytes(privateKey: Uint8Array, msgBytes: Uint8Array): string {
  if (privateKey.length !== 32) throw new Error('EVM private key must be 32 bytes');
  const prefix = enc.encode(`\x19Ethereum Signed Message:\n${msgBytes.length}`);
  const digest = keccak_256(concatBytes([prefix, msgBytes]));
  const sig = secp256k1.sign(digest, privateKey, { prehash: false, format: 'recovered' });
  // noble curves 2.x 'recovered' layout is [recovery ‖ r ‖ s];
  // the EVM wire form is [r ‖ s ‖ v].
  const out = new Uint8Array(65);
  out.set(sig.subarray(1, 65), 0);
  out[64] = 27 + sig[0];
  return '0x' + bytesToHex(out);
}

/**
 * Coffer Program Launch Engine — BPF Upgradeable Loader v3 signing,
 * owner policy, double mainnet guard, resumable chunked deploy jobs,
 * and secret-free launch receipts for Cloudflare Workers + Durable Object SQLite.
 *
 * Designed for Worker CPU and subrequest limits: small ELFs complete in one
 * request (200 LaunchReceipt), while large ELFs (e.g. ~368 KB / ~410 chunks)
 * persist a sealed resumable job in Durable Object SQLite and advance via
 * POST /v1/wallets/:id/launch-jobs/:jobId/step until finalized.
 */

import {
  b64,
  unb64,
  sha256hex,
  base58Encode,
  base58Decode,
  findProgramAddress,
  generateSolanaKeypair,
  buildSolanaProgramTx,
  signSolanaTransaction,
  sealBytes,
  openBytes,
  type AeadPacket,
  type ProgramInstructionShape,
} from './crypto.js';

export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const SYSVAR_RENT_ID = 'SysvarRent111111111111111111111111111111111';
export const SYSVAR_CLOCK_ID = 'SysvarC1ock11111111111111111111111111111111';
export const BPF_UPGRADEABLE_LOADER_ID = 'BPFLoaderUpgradeab1e11111111111111111111111';

export const PROGRAM_ACCOUNT_SIZE = 36;
export const BUFFER_METADATA_SIZE = 37;
export const PROGRAMDATA_METADATA_SIZE = 45;
export const DEFAULT_WRITE_CHUNK_SIZE = 900;
export const DEFAULT_MAX_CHUNKS_PER_STEP = 16;
export const MAX_CHUNKS_PER_STEP_CAP = 32;
export const MAX_ELF_BYTES = 8 * 1024 * 1024; // 8 MiB hard safety cap
export const ESTIMATED_TX_FEE_LAMPORTS = 5_000n;
export const LAUNCH_RECEIPT_SCHEMA = 'coffer.launch-receipt.v1';

export const KNOWN_GENESIS_HASHES: Record<'devnet' | 'mainnet-beta', string> = {
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
  'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
};

export type ProgramLaunchNetwork = 'devnet' | 'mainnet-beta';
export type ProgramLaunchAction = 'deploy' | 'upgrade' | 'set-authority' | 'close-buffer';

const VALID_NETWORKS = new Set<string>(['devnet', 'mainnet-beta']);
const VALID_ACTIONS = new Set<string>(['deploy', 'upgrade', 'set-authority', 'close-buffer']);
const OP_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/;
const POLICY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;

export interface ProgramDeployPolicy {
  policyId: string;
  wallet: string;
  allowedNetworks: ProgramLaunchNetwork[];
  allowedActions: ProgramLaunchAction[];
  maxSolPerOpLamports: string;
  expires: number; // unix seconds
  allowMainnet: boolean;
  programAllowlist?: string[];
  updatedAt?: string;
}

export interface ProgramLaunchEstimate {
  network: ProgramLaunchNetwork;
  genesisHash: string;
  elfSha256: string;
  mode: 'deploy' | 'upgrade';
  elfBytes: number;
  maxDataLen: number;
  chunkCount: number;
  chunkSize: number;
  maxChunksPerStep: number;
  requiresChunkedJob: boolean;
  programRentLamports: string;
  programDataRentLamports: string;
  bufferRentLamports: string;
  estimatedFeeLamports: string;
  peakRequiredLamports: string;
  netCostLamports: string;
  peakRequiredSol: string;
  netCostSol: string;
}

export interface ProgramLaunchReceipt {
  schema: string;
  timestamp: string;
  operationId: string;
  jobId?: string | null;
  network: ProgramLaunchNetwork;
  genesisHash: string;
  action: ProgramLaunchAction;
  wallet: string;
  programId: string | null;
  programDataAddress?: string | null;
  bufferAddress?: string | null;
  upgradeAuthority?: string | null;
  elfSha256?: string | null;
  signature: string;
  slot: number | null;
  confirmationStatus: string | null;
  costs?: {
    balanceBeforeLamports?: string;
    balanceAfterLamports?: string;
    netCostLamports?: string;
    reclaimedLamports?: string;
  } | null;
  policyId?: string | null;
  budgetId?: string | null;
}

export interface ProgramLaunchJobView {
  jobId: string;
  operationId: string;
  walletId: string;
  wallet: string;
  network: ProgramLaunchNetwork;
  action: 'deploy' | 'upgrade';
  status: 'in_progress' | 'completed' | 'aborted' | 'failed';
  elfSha256: string;
  maxDataLen: number;
  totalChunks: number;
  writtenChunks: number;
  remainingChunks: number;
  chunkSize: number;
  bufferAddress: string;
  programId: string;
  programDataAddress: string;
  estimatedPeakLamports: string;
  policyId: string | null;
  budgetId: string | null;
  lastSignature: string | null;
  error: string | null;
  nextStepUrl: string | null;
  createdAt: string;
  updatedAt: string;
  receipt?: ProgramLaunchReceipt | null;
}

export interface ProgramLaunchSqlExec {
  exec(statement: string, ...params: unknown[]): { toArray(): Record<string, unknown>[] };
}

export interface ProgramLaunchDeps {
  sql: ProgramLaunchSqlExec;
  accountId: string;
  walletRow: Record<string, unknown>;
  walletNetwork: string;
  now: number;
  getDek: () => Promise<Uint8Array>;
  unsealWallet: () => Promise<Uint8Array>;
  rpc: (network: ProgramLaunchNetwork, method: string, params: unknown[]) => Promise<unknown>;
  judgeWalletSpend: (amountLamports: string | null, action: string) => void;
  audit: (event: string, detail: Record<string, unknown>) => void;
  fail: (status: number, message: string, code: string, hint: string) => never;
}

export function initProgramLaunchSchema(sql: ProgramLaunchSqlExec): void {
  sql.exec(`CREATE TABLE IF NOT EXISTS program_deploy_policies(
    walletId TEXT PRIMARY KEY,
    accountId TEXT NOT NULL,
    policyId TEXT NOT NULL,
    policyJson TEXT NOT NULL,
    updatedAt INTEGER NOT NULL
  )`);
  sql.exec(`CREATE TABLE IF NOT EXISTS program_launch_jobs(
    jobId TEXT PRIMARY KEY,
    operationId TEXT NOT NULL,
    accountId TEXT NOT NULL,
    walletId TEXT NOT NULL,
    network TEXT NOT NULL,
    action TEXT NOT NULL,
    status TEXT NOT NULL,
    elfSha256 TEXT NOT NULL,
    elfBase64 TEXT,
    maxDataLen INTEGER NOT NULL,
    totalChunks INTEGER NOT NULL,
    writtenChunks INTEGER NOT NULL,
    chunkSize INTEGER NOT NULL,
    bufferAddress TEXT NOT NULL,
    programId TEXT NOT NULL,
    programDataAddress TEXT NOT NULL,
    bufferSecretPacket TEXT,
    programSecretPacket TEXT,
    estimatedPeakLamports TEXT NOT NULL,
    balanceBeforeLamports TEXT NOT NULL,
    policyId TEXT,
    budgetId TEXT,
    confirmMainnetToken TEXT,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    lastSignature TEXT,
    error TEXT
  )`);
  sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS program_launch_jobs_op ON program_launch_jobs(accountId, walletId, operationId)`);
  sql.exec(`CREATE INDEX IF NOT EXISTS program_launch_jobs_wallet ON program_launch_jobs(accountId, walletId, createdAt)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS program_launch_receipts(
    operationId TEXT NOT NULL,
    accountId TEXT NOT NULL,
    walletId TEXT NOT NULL,
    action TEXT NOT NULL,
    network TEXT NOT NULL,
    receiptJson TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    PRIMARY KEY(accountId, walletId, operationId)
  )`);
}

// ---- Encoding helpers ----

function u32le(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
}

function u64le(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n, true);
  return b;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function formatSol(lamports: bigint): string {
  const whole = lamports / 1_000_000_000n;
  const frac = (lamports % 1_000_000_000n).toString().padStart(9, '0');
  return `${whole}.${frac}`;
}

export function isValidSolanaPubkey(addr: unknown): addr is string {
  if (typeof addr !== 'string' || addr.length < 32 || addr.length > 44) return false;
  try {
    return base58Decode(addr).length === 32;
  } catch {
    return false;
  }
}

export function deriveProgramDataAddress(programId: string): string {
  const pda = findProgramAddress(
    [base58Decode(programId)],
    base58Decode(BPF_UPGRADEABLE_LOADER_ID),
  );
  return base58Encode(pda);
}

export function validateElfBytes(bytes: Uint8Array): void {
  if (bytes.length < 64) {
    throw new Error(`ELF binary too small (${bytes.length} bytes; minimum 64)`);
  }
  if (bytes.length > MAX_ELF_BYTES) {
    throw new Error(`ELF binary exceeds ${MAX_ELF_BYTES} byte limit (${bytes.length} bytes)`);
  }
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    throw new Error('Invalid ELF header: missing 0x7f E L F magic bytes');
  }
  if (bytes[4] !== 2) {
    throw new Error(`Invalid ELF class: expected 64-bit (2), got ${bytes[4]}`);
  }
  if (bytes[5] !== 1) {
    throw new Error(`Invalid ELF endianness: expected little-endian (1), got ${bytes[5]}`);
  }
  const machine = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(18, true);
  if (machine !== 247 && machine !== 263) {
    throw new Error(`Invalid ELF e_machine: expected Solana BPF/sBPF (247 or 263), got ${machine}`);
  }
}

export function decodeAndValidateElf(elfBase64: unknown): { bytes: Uint8Array; sha256: string } {
  if (typeof elfBase64 !== 'string' || elfBase64.trim().length < 8) {
    throw new Error('elfBase64 must be a non-empty base64-encoded Solana BPF ELF binary');
  }
  let bytes: Uint8Array;
  try {
    bytes = unb64(elfBase64.trim());
  } catch {
    throw new Error('elfBase64 is not valid base64');
  }
  validateElfBytes(bytes);
  return { bytes, sha256: sha256hex(bytes) };
}

export function mainnetConfirmPhrase(operationId: string, walletAddress: string): string {
  return `MAINNET-DEPLOY:${operationId}:${walletAddress}`;
}

// ---- BPF Upgradeable Loader v3 Instruction Builders ----

export function ixSystemCreateAccount(
  payer: string,
  newAccount: string,
  lamports: bigint,
  space: number,
  owner: string,
): ProgramInstructionShape {
  return {
    programId: SYSTEM_PROGRAM_ID,
    accounts: [
      { pubkey: payer, signer: true, writable: true },
      { pubkey: newAccount, signer: true, writable: true },
    ],
    data: concatBytes(u32le(0), u64le(lamports), u64le(BigInt(space)), base58Decode(owner)),
  };
}

export function ixInitializeBuffer(buffer: string, authority: string): ProgramInstructionShape {
  return {
    programId: BPF_UPGRADEABLE_LOADER_ID,
    accounts: [
      { pubkey: buffer, signer: false, writable: true },
      { pubkey: authority, signer: false, writable: false },
    ],
    data: u32le(0),
  };
}

export function ixWriteBuffer(
  buffer: string,
  authority: string,
  offset: number,
  chunk: Uint8Array,
): ProgramInstructionShape {
  return {
    programId: BPF_UPGRADEABLE_LOADER_ID,
    accounts: [
      { pubkey: buffer, signer: false, writable: true },
      { pubkey: authority, signer: true, writable: false },
    ],
    data: concatBytes(u32le(1), u32le(offset), u64le(BigInt(chunk.length)), chunk),
  };
}

export function ixDeployWithMaxDataLen(
  payer: string,
  programData: string,
  program: string,
  buffer: string,
  authority: string,
  maxDataLen: number,
): ProgramInstructionShape {
  return {
    programId: BPF_UPGRADEABLE_LOADER_ID,
    accounts: [
      { pubkey: payer, signer: true, writable: true },
      { pubkey: programData, signer: false, writable: true },
      { pubkey: program, signer: false, writable: true },
      { pubkey: buffer, signer: false, writable: true },
      { pubkey: SYSVAR_RENT_ID, signer: false, writable: false },
      { pubkey: SYSVAR_CLOCK_ID, signer: false, writable: false },
      { pubkey: SYSTEM_PROGRAM_ID, signer: false, writable: false },
      { pubkey: authority, signer: true, writable: false },
    ],
    data: concatBytes(u32le(2), u64le(BigInt(maxDataLen))),
  };
}

export function ixUpgradeProgram(
  programData: string,
  program: string,
  buffer: string,
  spill: string,
  authority: string,
): ProgramInstructionShape {
  return {
    programId: BPF_UPGRADEABLE_LOADER_ID,
    accounts: [
      { pubkey: programData, signer: false, writable: true },
      { pubkey: program, signer: false, writable: true },
      { pubkey: buffer, signer: false, writable: true },
      { pubkey: spill, signer: false, writable: true },
      { pubkey: SYSVAR_RENT_ID, signer: false, writable: false },
      { pubkey: SYSVAR_CLOCK_ID, signer: false, writable: false },
      { pubkey: authority, signer: true, writable: false },
    ],
    data: u32le(3),
  };
}

export function ixSetUpgradeAuthority(
  programData: string,
  currentAuthority: string,
  newAuthority: string | null,
): ProgramInstructionShape {
  const accounts = [
    { pubkey: programData, signer: false, writable: true },
    { pubkey: currentAuthority, signer: true, writable: false },
  ];
  if (newAuthority) {
    accounts.push({ pubkey: newAuthority, signer: false, writable: false });
  }
  return {
    programId: BPF_UPGRADEABLE_LOADER_ID,
    accounts,
    data: u32le(4),
  };
}

export function ixCloseBufferOrProgram(
  closeAccount: string,
  recipient: string,
  authority: string,
  program?: string | null,
): ProgramInstructionShape {
  const accounts = [
    { pubkey: closeAccount, signer: false, writable: true },
    { pubkey: recipient, signer: false, writable: true },
    { pubkey: authority, signer: true, writable: false },
  ];
  if (program) {
    accounts.push({ pubkey: program, signer: false, writable: true });
  }
  return {
    programId: BPF_UPGRADEABLE_LOADER_ID,
    accounts,
    data: u32le(5),
  };
}

// ---- Policy & Validation ----

function parsePositiveBigInt(v: unknown, name: string): bigint {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v <= 0) throw new Error(`${name} must be a positive integer`);
    return BigInt(v);
  }
  if (typeof v === 'string' && /^\d+$/.test(v.trim())) {
    const out = BigInt(v.trim());
    if (out <= 0n) throw new Error(`${name} must be positive`);
    return out;
  }
  throw new Error(`${name} must be a positive integer string`);
}

export function normalizeDeployPolicy(raw: Record<string, unknown>, walletAddress: string, nowMs: number): ProgramDeployPolicy {
  const policyId = typeof raw.policyId === 'string' && POLICY_ID_RE.test(raw.policyId)
    ? raw.policyId
    : `pol_${sha256hex(`${walletAddress}:${nowMs}`).slice(0, 12)}`;

  const rawNets = Array.isArray(raw.allowedNetworks) && raw.allowedNetworks.length > 0
    ? raw.allowedNetworks
    : ['devnet'];
  const allowedNetworks: ProgramLaunchNetwork[] = [];
  for (const n of rawNets) {
    if (typeof n !== 'string' || !VALID_NETWORKS.has(n)) {
      throw new Error(`Unsupported network in policy: ${String(n)}`);
    }
    if (!allowedNetworks.includes(n as ProgramLaunchNetwork)) {
      allowedNetworks.push(n as ProgramLaunchNetwork);
    }
  }

  const rawActions = Array.isArray(raw.allowedActions) && raw.allowedActions.length > 0
    ? raw.allowedActions
    : ['deploy', 'upgrade', 'set-authority', 'close-buffer'];
  const allowedActions: ProgramLaunchAction[] = [];
  for (const a of rawActions) {
    if (typeof a !== 'string' || !VALID_ACTIONS.has(a)) {
      throw new Error(`Unsupported action in policy: ${String(a)}`);
    }
    if (!allowedActions.includes(a as ProgramLaunchAction)) {
      allowedActions.push(a as ProgramLaunchAction);
    }
  }

  const maxSolPerOpLamports = parsePositiveBigInt(raw.maxSolPerOpLamports, 'maxSolPerOpLamports');
  const nowSec = Math.floor(nowMs / 1000);
  const expires = typeof raw.expires === 'number' && Number.isSafeInteger(raw.expires)
    ? raw.expires
    : nowSec + 30 * 86_400;
  if (expires <= nowSec) {
    throw new Error('Policy expires must be a future unix timestamp (seconds)');
  }

  const allowMainnet = raw.allowMainnet === true;
  if (allowMainnet && !allowedNetworks.includes('mainnet-beta')) {
    throw new Error('allowMainnet requires "mainnet-beta" in allowedNetworks');
  }

  let programAllowlist: string[] | undefined;
  if (raw.programAllowlist !== undefined && raw.programAllowlist !== null) {
    if (!Array.isArray(raw.programAllowlist)) {
      throw new Error('programAllowlist must be an array of Solana public keys');
    }
    programAllowlist = [];
    for (const p of raw.programAllowlist) {
      if (!isValidSolanaPubkey(p)) {
        throw new Error(`Invalid program ID in programAllowlist: ${String(p)}`);
      }
      programAllowlist.push(p);
    }
  }

  return {
    policyId,
    wallet: walletAddress,
    allowedNetworks,
    allowedActions,
    maxSolPerOpLamports: maxSolPerOpLamports.toString(),
    expires,
    allowMainnet,
    ...(programAllowlist ? { programAllowlist } : {}),
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export function loadDeployPolicy(sql: ProgramLaunchSqlExec, accountId: string, walletId: string): ProgramDeployPolicy | null {
  const rows = sql.exec(
    'SELECT policyJson FROM program_deploy_policies WHERE walletId = ? AND accountId = ?',
    walletId,
    accountId,
  ).toArray();
  if (!rows.length || typeof rows[0].policyJson !== 'string') return null;
  return JSON.parse(rows[0].policyJson) as ProgramDeployPolicy;
}

function enforceDeployPolicy(
  deps: ProgramLaunchDeps,
  policy: ProgramDeployPolicy | null,
  params: {
    network: ProgramLaunchNetwork;
    action: ProgramLaunchAction;
    operationId: string;
    walletAddress: string;
    estimatedLamports: bigint;
    programId?: string | null;
    confirmMainnetDeploy?: string | null;
  },
): ProgramDeployPolicy {
  if (!policy) {
    deps.audit('program_launch.refused', {
      reason: 'policy_missing',
      action: params.action,
      network: params.network,
      operationId: params.operationId,
    });
    deps.fail(
      403,
      'Program deploy policy is required before launching or mutating Solana programs from this wallet',
      'PROGRAM_POLICY_REQUIRED',
      'Configure an owner deploy policy first via POST /v1/wallets/:id/deploy-policy with allowedNetworks, maxSolPerOpLamports, and expires.',
    );
  }
  const nowSec = Math.floor(deps.now / 1000);
  if (policy.expires <= nowSec) {
    deps.audit('program_launch.refused', {
      reason: 'policy_expired',
      policyId: policy.policyId,
      action: params.action,
      network: params.network,
      operationId: params.operationId,
    });
    deps.fail(
      403,
      `Program deploy policy "${policy.policyId}" has expired`,
      'PROGRAM_POLICY_EXPIRED',
      'Renew the wallet deploy policy via POST /v1/wallets/:id/deploy-policy.',
    );
  }
  if (!policy.allowedNetworks.includes(params.network)) {
    deps.audit('program_launch.refused', {
      reason: 'network_not_allowed',
      policyId: policy.policyId,
      network: params.network,
      operationId: params.operationId,
    });
    deps.fail(
      403,
      `Network "${params.network}" is not permitted by policy "${policy.policyId}"`,
      'PROGRAM_POLICY_NETWORK_DENIED',
      `Allowed networks: ${policy.allowedNetworks.join(', ')}.`,
    );
  }
  if (!policy.allowedActions.includes(params.action)) {
    deps.audit('program_launch.refused', {
      reason: 'action_not_allowed',
      policyId: policy.policyId,
      action: params.action,
      operationId: params.operationId,
    });
    deps.fail(
      403,
      `Action "${params.action}" is not permitted by policy "${policy.policyId}"`,
      'PROGRAM_POLICY_ACTION_DENIED',
      `Allowed actions: ${policy.allowedActions.join(', ')}.`,
    );
  }
  const cap = BigInt(policy.maxSolPerOpLamports);
  if (params.estimatedLamports > cap) {
    deps.audit('program_launch.refused', {
      reason: 'spend_cap_exceeded',
      policyId: policy.policyId,
      estimatedLamports: params.estimatedLamports.toString(),
      capLamports: cap.toString(),
      operationId: params.operationId,
    });
    deps.fail(
      403,
      `Estimated peak cost (${params.estimatedLamports} lamports) exceeds policy cap (${cap} lamports)`,
      'PROGRAM_POLICY_CAP_EXCEEDED',
      'Reduce maxDataLen or raise maxSolPerOpLamports on the wallet deploy policy.',
    );
  }
  if (
    params.programId
    && Array.isArray(policy.programAllowlist)
    && policy.programAllowlist.length > 0
    && !policy.programAllowlist.includes(params.programId)
  ) {
    deps.audit('program_launch.refused', {
      reason: 'program_not_allowlisted',
      policyId: policy.policyId,
      programId: params.programId,
      operationId: params.operationId,
    });
    deps.fail(
      403,
      `Program "${params.programId}" is not in policy "${policy.policyId}" programAllowlist`,
      'PROGRAM_POLICY_ALLOWLIST_DENIED',
      'Add the program ID to programAllowlist via POST /v1/wallets/:id/deploy-policy.',
    );
  }
  if (params.network === 'mainnet-beta') {
    if (!policy.allowMainnet) {
      deps.audit('program_launch.refused', {
        reason: 'mainnet_not_enabled_in_policy',
        policyId: policy.policyId,
        operationId: params.operationId,
      });
      deps.fail(
        403,
        'Mainnet program operations require allowMainnet: true in the wallet deploy policy (guard 1 of 2)',
        'MAINNET_POLICY_GUARD_DENIED',
        'Enable allowMainnet: true and include "mainnet-beta" in allowedNetworks on POST /v1/wallets/:id/deploy-policy.',
      );
    }
    const expected = mainnetConfirmPhrase(params.operationId, params.walletAddress);
    if (params.confirmMainnetDeploy !== expected) {
      deps.audit('program_launch.refused', {
        reason: 'mainnet_confirm_mismatch',
        policyId: policy.policyId,
        operationId: params.operationId,
      });
      deps.fail(
        403,
        'Mainnet program operations require explicit confirmMainnetDeploy phrase (guard 2 of 2)',
        'MAINNET_CONFIRM_GUARD_DENIED',
        `Pass confirmMainnetDeploy: "${expected}".`,
      );
    }
  }
  // Also enforce Coffer's core wallet spend policy (freeze, locked_until, wallet spend cap).
  deps.judgeWalletSpend(
    params.estimatedLamports > 0n ? params.estimatedLamports.toString() : null,
    `program-${params.action}`,
  );
  return policy;
}

// ---- RPC helpers ----

async function verifyGenesisHash(deps: ProgramLaunchDeps, network: ProgramLaunchNetwork): Promise<string> {
  const genesis = String(await deps.rpc(network, 'getGenesisHash', []));
  const expected = KNOWN_GENESIS_HASHES[network];
  if (genesis !== expected) {
    deps.fail(
      502,
      `RPC genesis hash mismatch for ${network}: got ${genesis}, expected ${expected}`,
      'RPC_GENESIS_MISMATCH',
      'Refusing to sign or estimate against an RPC whose genesis hash does not match the target network.',
    );
  }
  return genesis;
}

async function getLatestBlockhash(deps: ProgramLaunchDeps, network: ProgramLaunchNetwork): Promise<string> {
  const res = await deps.rpc(network, 'getLatestBlockhash', [{ commitment: 'confirmed' }]) as {
    value?: { blockhash?: string };
  } | null;
  const bh = res?.value?.blockhash;
  if (!bh || typeof bh !== 'string') {
    deps.fail(503, 'Could not fetch recent Solana blockhash', 'RPC_BLOCKHASH_UNAVAILABLE', 'Retry the request.');
  }
  return bh;
}

async function getBalanceLamports(deps: ProgramLaunchDeps, network: ProgramLaunchNetwork, address: string): Promise<bigint> {
  const res = await deps.rpc(network, 'getBalance', [address, { commitment: 'confirmed' }]) as {
    value?: number;
  } | null;
  if (typeof res?.value !== 'number') {
    deps.fail(503, 'Could not fetch wallet SOL balance', 'RPC_BALANCE_UNAVAILABLE', 'Retry the request.');
  }
  return BigInt(res.value);
}

async function getRentExemptLamports(deps: ProgramLaunchDeps, network: ProgramLaunchNetwork, size: number): Promise<bigint> {
  const res = await deps.rpc(network, 'getMinimumBalanceForRentExemption', [size]);
  if (typeof res !== 'number' && typeof res !== 'string') {
    deps.fail(503, 'Could not fetch rent exemption from Solana RPC', 'RPC_RENT_UNAVAILABLE', 'Retry the request.');
  }
  return BigInt(res);
}

async function sendAndCheckTx(
  deps: ProgramLaunchDeps,
  network: ProgramLaunchNetwork,
  instructions: ProgramInstructionShape[],
  feePayer: string,
  signers: Uint8Array[],
  blockhash?: string,
): Promise<{ signature: string; slot: number | null; confirmationStatus: string | null }> {
  const bh = blockhash ?? (await getLatestBlockhash(deps, network));
  let tx = buildSolanaProgramTx({ feePayer, blockhash: bh, instructions });
  for (const secret of signers) {
    tx = signSolanaTransaction(secret, tx).signedTransaction;
  }
  const sig = String(await deps.rpc(network, 'sendTransaction', [
    tx,
    { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 3 },
  ]));
  const statusRes = await deps.rpc(network, 'getSignatureStatuses', [[sig], { searchTransactionHistory: false }]) as {
    value?: Array<{ slot?: number; confirmationStatus?: string | null; err?: unknown } | null>;
  } | null;
  const st = statusRes?.value?.[0] ?? null;
  if (st?.err) {
    deps.fail(
      502,
      `Transaction ${sig} failed on-chain: ${JSON.stringify(st.err)}`,
      'TX_ONCHAIN_ERROR',
      'Inspect the transaction signature and reclaim any open buffer via POST /v1/wallets/:id/close-buffer.',
    );
  }
  return {
    signature: sig,
    slot: typeof st?.slot === 'number' ? st.slot : null,
    confirmationStatus: st?.confirmationStatus ?? 'submitted',
  };
}

// ---- Estimate ----

export async function computeProgramEstimate(
  deps: ProgramLaunchDeps,
  params: {
    network: ProgramLaunchNetwork;
    elfBytes: Uint8Array;
    elfSha256: string;
    maxDataLen?: number;
    mode: 'deploy' | 'upgrade';
    maxChunksPerStep?: number;
  },
): Promise<ProgramLaunchEstimate> {
  const maxDataLen = params.maxDataLen !== undefined
    ? Number(params.maxDataLen)
    : params.elfBytes.length * 2;
  if (!Number.isSafeInteger(maxDataLen) || maxDataLen < params.elfBytes.length) {
    deps.fail(
      400,
      `maxDataLen (${String(params.maxDataLen)}) must be an integer >= ELF size (${params.elfBytes.length})`,
      'INVALID_MAX_DATA_LEN',
      'Omit maxDataLen to default to 2x ELF size, or pass an integer >= elfBytes.',
    );
  }
  const maxChunksPerStep = clampChunksPerStep(params.maxChunksPerStep);
  const chunkSize = DEFAULT_WRITE_CHUNK_SIZE;
  const chunkCount = Math.ceil(params.elfBytes.length / chunkSize);

  const [genesisHash, programRent, programDataRent, bufferRent] = await Promise.all([
    verifyGenesisHash(deps, params.network),
    getRentExemptLamports(deps, params.network, PROGRAM_ACCOUNT_SIZE),
    getRentExemptLamports(deps, params.network, PROGRAMDATA_METADATA_SIZE + maxDataLen),
    getRentExemptLamports(deps, params.network, BUFFER_METADATA_SIZE + params.elfBytes.length),
  ]);

  // Transactions: 1 create+init buffer + chunkCount writes + 1 deploy/upgrade
  const txCount = BigInt(chunkCount + 2);
  const estimatedFee = txCount * ESTIMATED_TX_FEE_LAMPORTS;
  const peakRequired = params.mode === 'deploy'
    ? programRent + programDataRent + bufferRent + estimatedFee
    : bufferRent + estimatedFee;
  const netCost = params.mode === 'deploy'
    ? programRent + programDataRent + estimatedFee
    : estimatedFee;

  return {
    network: params.network,
    genesisHash,
    elfSha256: params.elfSha256,
    mode: params.mode,
    elfBytes: params.elfBytes.length,
    maxDataLen,
    chunkCount,
    chunkSize,
    maxChunksPerStep,
    requiresChunkedJob: chunkCount > maxChunksPerStep,
    programRentLamports: programRent.toString(),
    programDataRentLamports: programDataRent.toString(),
    bufferRentLamports: bufferRent.toString(),
    estimatedFeeLamports: estimatedFee.toString(),
    peakRequiredLamports: peakRequired.toString(),
    netCostLamports: netCost.toString(),
    peakRequiredSol: formatSol(peakRequired),
    netCostSol: formatSol(netCost),
  };
}

function clampChunksPerStep(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_MAX_CHUNKS_PER_STEP;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CHUNKS_PER_STEP_CAP) {
    return DEFAULT_MAX_CHUNKS_PER_STEP;
  }
  return n;
}

function parseNetwork(deps: ProgramLaunchDeps, raw: unknown): ProgramLaunchNetwork {
  const net = typeof raw === 'string' && raw.trim() ? raw.trim() : 'devnet';
  if (!VALID_NETWORKS.has(net)) {
    deps.fail(400, `Unsupported network "${net}"`, 'INVALID_NETWORK', 'Use "devnet" or "mainnet-beta".');
  }
  if (deps.walletNetwork !== net) {
    deps.fail(
      409,
      `Wallet network ("${deps.walletNetwork}") does not match requested launch network ("${net}")`,
      'WALLET_NETWORK_MISMATCH',
      'Use a devnet Coffer wallet for devnet launches and a mainnet-beta Coffer wallet for mainnet launches.',
    );
  }
  return net as ProgramLaunchNetwork;
}

function parseOperationId(deps: ProgramLaunchDeps, raw: unknown): string {
  if (typeof raw !== 'string' || !OP_ID_RE.test(raw.trim())) {
    deps.fail(
      400,
      'operationId must be 8-64 characters matching [a-zA-Z0-9][a-zA-Z0-9_-]{7,63}',
      'INVALID_OPERATION_ID',
      'Pass a stable operationId in the JSON body or Idempotency-Key header.',
    );
  }
  return raw.trim();
}

function ensureSigningSolanaWallet(deps: ProgramLaunchDeps): string {
  const row = deps.walletRow;
  const type = String(row.type ?? '');
  if (type === 'watch' || type === 'evm' || type === 'bitcoin' || type === 'escrow' || type === 'receive') {
    deps.fail(
      409,
      `Wallet type "${type}" cannot sign Solana program launches`,
      'WALLET_NOT_LAUNCH_SIGNER',
      'Use a managed Solana signing wallet (operational, agent, production, hd, or burner).',
    );
  }
  const address = String(row.address ?? '');
  if (!isValidSolanaPubkey(address)) {
    deps.fail(409, 'Wallet does not hold a valid Solana public key', 'WALLET_NOT_SOLANA', 'Select a Solana wallet.');
  }
  return address;
}

function saveReceipt(
  sql: ProgramLaunchSqlExec,
  accountId: string,
  walletId: string,
  receipt: ProgramLaunchReceipt,
  now: number,
): void {
  sql.exec(
    `INSERT OR REPLACE INTO program_launch_receipts(operationId, accountId, walletId, action, network, receiptJson, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    receipt.operationId,
    accountId,
    walletId,
    receipt.action,
    receipt.network,
    JSON.stringify(receipt),
    now,
  );
}

function loadReceipt(
  sql: ProgramLaunchSqlExec,
  accountId: string,
  walletId: string,
  operationId: string,
): ProgramLaunchReceipt | null {
  const rows = sql.exec(
    'SELECT receiptJson FROM program_launch_receipts WHERE accountId = ? AND walletId = ? AND operationId = ?',
    accountId,
    walletId,
    operationId,
  ).toArray();
  if (!rows.length || typeof rows[0].receiptJson !== 'string') return null;
  return JSON.parse(rows[0].receiptJson) as ProgramLaunchReceipt;
}

function jobRowToView(row: Record<string, unknown>, walletAddress: string, receipt?: ProgramLaunchReceipt | null): ProgramLaunchJobView {
  const totalChunks = Number(row.totalChunks ?? 0);
  const writtenChunks = Number(row.writtenChunks ?? 0);
  const status = String(row.status) as ProgramLaunchJobView['status'];
  const walletId = String(row.walletId);
  const jobId = String(row.jobId);
  return {
    jobId,
    operationId: String(row.operationId),
    walletId,
    wallet: walletAddress,
    network: String(row.network) as ProgramLaunchNetwork,
    action: String(row.action) as 'deploy' | 'upgrade',
    status,
    elfSha256: String(row.elfSha256),
    maxDataLen: Number(row.maxDataLen),
    totalChunks,
    writtenChunks,
    remainingChunks: Math.max(0, totalChunks - writtenChunks),
    chunkSize: Number(row.chunkSize),
    bufferAddress: String(row.bufferAddress),
    programId: String(row.programId),
    programDataAddress: String(row.programDataAddress),
    estimatedPeakLamports: String(row.estimatedPeakLamports),
    policyId: row.policyId ? String(row.policyId) : null,
    budgetId: row.budgetId ? String(row.budgetId) : null,
    lastSignature: row.lastSignature ? String(row.lastSignature) : null,
    error: row.error ? String(row.error) : null,
    nextStepUrl: status === 'in_progress' ? `/v1/wallets/${walletId}/launch-jobs/${jobId}/step` : null,
    createdAt: new Date(Number(row.createdAt)).toISOString(),
    updatedAt: new Date(Number(row.updatedAt)).toISOString(),
    ...(receipt ? { receipt } : {}),
  };
}

// ---- Chunked Job Execution ----

async function advanceLaunchJob(
  deps: ProgramLaunchDeps,
  jobRow: Record<string, unknown>,
  maxChunksThisStep: number,
  confirmMainnetOverride?: string | null,
): Promise<{ status: number; value: ProgramLaunchReceipt | ProgramLaunchJobView }> {
  const walletId = String(deps.walletRow.id);
  const walletAddress = ensureSigningSolanaWallet(deps);
  const jobId = String(jobRow.jobId);
  const operationId = String(jobRow.operationId);
  const network = String(jobRow.network) as ProgramLaunchNetwork;
  const action = String(jobRow.action) as 'deploy' | 'upgrade';
  const status = String(jobRow.status);

  if (status === 'completed') {
    const existing = loadReceipt(deps.sql, deps.accountId, walletId, operationId);
    if (existing) return { status: 200, value: existing };
  }
  if (status === 'aborted' || status === 'failed') {
    deps.fail(
      409,
      `Launch job "${jobId}" is already ${status}`,
      'LAUNCH_JOB_TERMINAL',
      'Start a new operationId or close any open buffer via POST /v1/wallets/:id/close-buffer.',
    );
  }

  // Re-check owner policy on every step (expiry/revocation/mainnet guard)
  const policy = loadDeployPolicy(deps.sql, deps.accountId, walletId);
  const confirmToken = confirmMainnetOverride ?? (jobRow.confirmMainnetToken ? String(jobRow.confirmMainnetToken) : null);
  enforceDeployPolicy(deps, policy, {
    network,
    action,
    operationId,
    walletAddress,
    estimatedLamports: BigInt(String(jobRow.estimatedPeakLamports)),
    programId: action === 'upgrade' ? String(jobRow.programId) : null,
    confirmMainnetDeploy: confirmToken,
  });

  const elfB64 = String(jobRow.elfBase64 ?? '');
  if (!elfB64) {
    deps.fail(500, 'Launch job ELF payload missing', 'LAUNCH_JOB_CORRUPT', 'Abort the job and reclaim the buffer.');
  }
  const elfBytes = unb64(elfB64);
  const chunkSize = Number(jobRow.chunkSize);
  const totalChunks = Number(jobRow.totalChunks);
  let writtenChunks = Number(jobRow.writtenChunks);
  const bufferAddress = String(jobRow.bufferAddress);
  const programId = String(jobRow.programId);
  const programDataAddress = String(jobRow.programDataAddress);
  const maxDataLen = Number(jobRow.maxDataLen);

  const walletSecret = await deps.unsealWallet();
  const blockhash = await getLatestBlockhash(deps, network);
  let lastSig = jobRow.lastSignature ? String(jobRow.lastSignature) : null;

  const endChunk = Math.min(totalChunks, writtenChunks + maxChunksThisStep);
  for (let idx = writtenChunks; idx < endChunk; idx += 1) {
    const offset = idx * chunkSize;
    const slice = elfBytes.subarray(offset, Math.min(elfBytes.length, offset + chunkSize));
    const ix = ixWriteBuffer(bufferAddress, walletAddress, offset, slice);
    const res = await sendAndCheckTx(deps, network, [ix], walletAddress, [walletSecret], blockhash);
    lastSig = res.signature;
    writtenChunks = idx + 1;
  }

  if (writtenChunks < totalChunks) {
    deps.sql.exec(
      `UPDATE program_launch_jobs SET writtenChunks = ?, lastSignature = ?, updatedAt = ? WHERE jobId = ? AND accountId = ?`,
      writtenChunks,
      lastSig,
      deps.now,
      jobId,
      deps.accountId,
    );
    deps.audit('program_launch.job_step', {
      jobId,
      operationId,
      network,
      action,
      writtenChunks,
      totalChunks,
      lastSignature: lastSig,
    });
    const updatedRow = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE jobId = ? AND accountId = ?',
      jobId,
      deps.accountId,
    ).toArray()[0];
    return { status: 202, value: jobRowToView(updatedRow, walletAddress) };
  }

  // Finalize: DeployWithMaxDataLen or Upgrade
  const genesisHash = await verifyGenesisHash(deps, network);
  const dek = await deps.getDek();
  const finalBlockhash = await getLatestBlockhash(deps, network);
  let finalRes: { signature: string; slot: number | null; confirmationStatus: string | null };

  if (action === 'deploy') {
    const programPacketRaw = jobRow.programSecretPacket ? String(jobRow.programSecretPacket) : '';
    if (!programPacketRaw) {
      deps.fail(500, 'Sealed program keypair missing from deploy job', 'LAUNCH_JOB_CORRUPT', 'Abort and reclaim the buffer.');
    }
    const programSecret = await openBytes(dek, JSON.parse(programPacketRaw) as AeadPacket);
    const programRent = await getRentExemptLamports(deps, network, PROGRAM_ACCOUNT_SIZE);
    const createProgramIx = ixSystemCreateAccount(
      walletAddress,
      programId,
      programRent,
      PROGRAM_ACCOUNT_SIZE,
      BPF_UPGRADEABLE_LOADER_ID,
    );
    const deployIx = ixDeployWithMaxDataLen(
      walletAddress,
      programDataAddress,
      programId,
      bufferAddress,
      walletAddress,
      maxDataLen,
    );
    finalRes = await sendAndCheckTx(
      deps,
      network,
      [createProgramIx, deployIx],
      walletAddress,
      [programSecret, walletSecret],
      finalBlockhash,
    );
    programSecret.fill(0);
  } else {
    const upgradeIx = ixUpgradeProgram(
      programDataAddress,
      programId,
      bufferAddress,
      walletAddress,
      walletAddress,
    );
    finalRes = await sendAndCheckTx(
      deps,
      network,
      [upgradeIx],
      walletAddress,
      [walletSecret],
      finalBlockhash,
    );
  }

  const balanceBefore = BigInt(String(jobRow.balanceBeforeLamports));
  const balanceAfter = await getBalanceLamports(deps, network, walletAddress);
  const netCost = balanceBefore >= balanceAfter ? balanceBefore - balanceAfter : 0n;

  const receipt: ProgramLaunchReceipt = {
    schema: LAUNCH_RECEIPT_SCHEMA,
    timestamp: new Date(deps.now).toISOString(),
    operationId,
    jobId,
    network,
    genesisHash,
    action,
    wallet: walletAddress,
    programId,
    programDataAddress,
    bufferAddress,
    upgradeAuthority: walletAddress,
    elfSha256: String(jobRow.elfSha256),
    signature: finalRes.signature,
    slot: finalRes.slot,
    confirmationStatus: finalRes.confirmationStatus,
    costs: {
      balanceBeforeLamports: balanceBefore.toString(),
      balanceAfterLamports: balanceAfter.toString(),
      netCostLamports: netCost.toString(),
    },
    policyId: jobRow.policyId ? String(jobRow.policyId) : null,
    budgetId: jobRow.budgetId ? String(jobRow.budgetId) : null,
  };

  saveReceipt(deps.sql, deps.accountId, walletId, receipt, deps.now);
  // Wipe ephemeral secrets & ELF bytes on completion.
  deps.sql.exec(
    `UPDATE program_launch_jobs
     SET status = 'completed', writtenChunks = ?, lastSignature = ?, updatedAt = ?,
         bufferSecretPacket = NULL, programSecretPacket = NULL, elfBase64 = NULL, confirmMainnetToken = NULL
     WHERE jobId = ? AND accountId = ?`,
    totalChunks,
    finalRes.signature,
    deps.now,
    jobId,
    deps.accountId,
  );
  deps.audit(`program_launch.${action}_completed`, {
    jobId,
    operationId,
    network,
    programId,
    programDataAddress,
    bufferAddress,
    elfSha256: receipt.elfSha256,
    signature: finalRes.signature,
    netCostLamports: netCost.toString(),
    policyId: receipt.policyId,
  });

  return { status: 200, value: receipt };
}

// ---- Main Route Handler ----

export async function handleWalletProgramLaunchRoute(
  deps: ProgramLaunchDeps,
  method: string,
  subSegments: string[],
  body: Record<string, unknown> | null,
  idempotencyKey?: string | null,
): Promise<{ status: number; value: unknown } | null> {
  const [sub, subId, subAction] = subSegments;
  const walletId = String(deps.walletRow.id);
  const b = body ?? {};

  // GET /v1/wallets/:id/deploy-policy
  if (method === 'GET' && sub === 'deploy-policy' && subSegments.length === 1) {
    const policy = loadDeployPolicy(deps.sql, deps.accountId, walletId);
    return { status: 200, value: { walletId, policy } };
  }

  // POST /v1/wallets/:id/deploy-policy
  if (method === 'POST' && sub === 'deploy-policy' && subSegments.length === 1) {
    const walletAddress = ensureSigningSolanaWallet(deps);
    let policy: ProgramDeployPolicy;
    try {
      policy = normalizeDeployPolicy(b, walletAddress, deps.now);
    } catch (e) {
      deps.fail(400, e instanceof Error ? e.message : String(e), 'INVALID_DEPLOY_POLICY', 'Check allowedNetworks, allowedActions, maxSolPerOpLamports, and expires.');
    }
    deps.sql.exec(
      `INSERT OR REPLACE INTO program_deploy_policies(walletId, accountId, policyId, policyJson, updatedAt)
       VALUES (?, ?, ?, ?, ?)`,
      walletId,
      deps.accountId,
      policy.policyId,
      JSON.stringify(policy),
      deps.now,
    );
    deps.audit('program_launch.policy_set', {
      policyId: policy.policyId,
      allowedNetworks: policy.allowedNetworks,
      allowedActions: policy.allowedActions,
      maxSolPerOpLamports: policy.maxSolPerOpLamports,
      allowMainnet: policy.allowMainnet,
      expires: policy.expires,
    });
    return { status: 200, value: { walletId, policy } };
  }

  // POST /v1/wallets/:id/estimate
  if (method === 'POST' && sub === 'estimate' && subSegments.length === 1) {
    ensureSigningSolanaWallet(deps);
    const network = parseNetwork(deps, b.network);
    let decoded: { bytes: Uint8Array; sha256: string };
    try {
      decoded = decodeAndValidateElf(b.elfBase64);
    } catch (e) {
      deps.fail(400, e instanceof Error ? e.message : String(e), 'INVALID_ELF', 'Provide a base64-encoded 64-bit little-endian Solana BPF/sBPF ELF binary.');
    }
    const mode = b.mode === 'upgrade' ? 'upgrade' : 'deploy';
    const est = await computeProgramEstimate(deps, {
      network,
      elfBytes: decoded.bytes,
      elfSha256: decoded.sha256,
      maxDataLen: b.maxDataLen !== undefined ? Number(b.maxDataLen) : undefined,
      mode,
      maxChunksPerStep: b.maxChunksPerStep !== undefined ? Number(b.maxChunksPerStep) : undefined,
    });
    return { status: 200, value: est };
  }

  // GET /v1/wallets/:id/launch-receipts
  if (method === 'GET' && sub === 'launch-receipts' && subSegments.length === 1) {
    const rows = deps.sql.exec(
      'SELECT receiptJson FROM program_launch_receipts WHERE accountId = ? AND walletId = ? ORDER BY createdAt DESC LIMIT 50',
      deps.accountId,
      walletId,
    ).toArray();
    return {
      status: 200,
      value: {
        walletId,
        receipts: rows.map((r) => JSON.parse(String(r.receiptJson)) as ProgramLaunchReceipt),
      },
    };
  }

  // GET /v1/wallets/:id/launch-receipts/:operationId
  if (method === 'GET' && sub === 'launch-receipts' && subSegments.length === 2 && subId) {
    const receipt = loadReceipt(deps.sql, deps.accountId, walletId, subId);
    if (!receipt) deps.fail(404, `Launch receipt "${subId}" not found`, 'LAUNCH_RECEIPT_NOT_FOUND', 'Check the operationId.');
    return { status: 200, value: receipt };
  }

  // GET /v1/wallets/:id/launch-jobs
  if (method === 'GET' && sub === 'launch-jobs' && subSegments.length === 1) {
    const walletAddress = String(deps.walletRow.address ?? '');
    const rows = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE accountId = ? AND walletId = ? ORDER BY createdAt DESC LIMIT 50',
      deps.accountId,
      walletId,
    ).toArray();
    return {
      status: 200,
      value: {
        walletId,
        jobs: rows.map((r) => jobRowToView(r, walletAddress)),
      },
    };
  }

  // GET /v1/wallets/:id/launch-jobs/:jobId
  if (method === 'GET' && sub === 'launch-jobs' && subSegments.length === 2 && subId) {
    const walletAddress = String(deps.walletRow.address ?? '');
    const rows = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE jobId = ? AND accountId = ? AND walletId = ?',
      subId,
      deps.accountId,
      walletId,
    ).toArray();
    if (!rows.length) deps.fail(404, `Launch job "${subId}" not found`, 'LAUNCH_JOB_NOT_FOUND', 'Check the jobId.');
    const receipt = loadReceipt(deps.sql, deps.accountId, walletId, String(rows[0].operationId));
    return { status: 200, value: jobRowToView(rows[0], walletAddress, receipt) };
  }

  // POST /v1/wallets/:id/launch-jobs/:jobId/step
  if (method === 'POST' && sub === 'launch-jobs' && subSegments.length === 3 && subId && subAction === 'step') {
    const rows = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE jobId = ? AND accountId = ? AND walletId = ?',
      subId,
      deps.accountId,
      walletId,
    ).toArray();
    if (!rows.length) deps.fail(404, `Launch job "${subId}" not found`, 'LAUNCH_JOB_NOT_FOUND', 'Check the jobId.');
    const maxChunks = clampChunksPerStep(b.maxChunksPerStep);
    const confirmOverride = typeof b.confirmMainnetDeploy === 'string' ? b.confirmMainnetDeploy : null;
    return await advanceLaunchJob(deps, rows[0], maxChunks, confirmOverride);
  }

  // POST /v1/wallets/:id/launch-jobs/:jobId/abort
  if (method === 'POST' && sub === 'launch-jobs' && subSegments.length === 3 && subId && subAction === 'abort') {
    const walletAddress = ensureSigningSolanaWallet(deps);
    const rows = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE jobId = ? AND accountId = ? AND walletId = ?',
      subId,
      deps.accountId,
      walletId,
    ).toArray();
    if (!rows.length) deps.fail(404, `Launch job "${subId}" not found`, 'LAUNCH_JOB_NOT_FOUND', 'Check the jobId.');
    const jobRow = rows[0];
    if (String(jobRow.status) === 'completed') {
      deps.fail(409, 'Cannot abort a completed launch job', 'LAUNCH_JOB_COMPLETED', 'The program is already deployed/upgraded.');
    }
    deps.sql.exec(
      `UPDATE program_launch_jobs
       SET status = 'aborted', updatedAt = ?, error = 'aborted_by_caller',
           bufferSecretPacket = NULL, programSecretPacket = NULL, elfBase64 = NULL, confirmMainnetToken = NULL
       WHERE jobId = ? AND accountId = ?`,
      deps.now,
      subId,
      deps.accountId,
    );
    deps.audit('program_launch.job_aborted', {
      jobId: subId,
      operationId: String(jobRow.operationId),
      bufferAddress: String(jobRow.bufferAddress),
    });
    const updated = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE jobId = ? AND accountId = ?',
      subId,
      deps.accountId,
    ).toArray()[0];
    return { status: 200, value: jobRowToView(updated, walletAddress) };
  }

  // POST /v1/wallets/:id/deploy and POST /v1/wallets/:id/upgrade
  if (method === 'POST' && (sub === 'deploy' || sub === 'upgrade') && subSegments.length === 1) {
    const action = sub as 'deploy' | 'upgrade';
    const walletAddress = ensureSigningSolanaWallet(deps);
    const network = parseNetwork(deps, b.network);
    const operationId = parseOperationId(deps, b.operationId ?? idempotencyKey);

    // Idempotency check: existing receipt or in-progress job
    const existingReceipt = loadReceipt(deps.sql, deps.accountId, walletId, operationId);
    if (existingReceipt) return { status: 200, value: existingReceipt };

    const existingJob = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE accountId = ? AND walletId = ? AND operationId = ?',
      deps.accountId,
      walletId,
      operationId,
    ).toArray();
    if (existingJob.length > 0 && String(existingJob[0].status) === 'in_progress') {
      return { status: 202, value: jobRowToView(existingJob[0], walletAddress) };
    }

    let decoded: { bytes: Uint8Array; sha256: string };
    try {
      decoded = decodeAndValidateElf(b.elfBase64);
    } catch (e) {
      deps.fail(400, e instanceof Error ? e.message : String(e), 'INVALID_ELF', 'Provide a base64-encoded 64-bit little-endian Solana BPF/sBPF ELF binary.');
    }

    let targetProgramId: string | null = null;
    if (action === 'upgrade') {
      if (!isValidSolanaPubkey(b.programId)) {
        deps.fail(400, 'upgrade requires a valid Solana programId', 'INVALID_PROGRAM_ID', 'Pass programId as a base58 32-byte public key.');
      }
      targetProgramId = b.programId;
    }

    const maxChunksPerStep = clampChunksPerStep(b.maxChunksPerStep);
    const est = await computeProgramEstimate(deps, {
      network,
      elfBytes: decoded.bytes,
      elfSha256: decoded.sha256,
      maxDataLen: b.maxDataLen !== undefined ? Number(b.maxDataLen) : undefined,
      mode: action,
      maxChunksPerStep,
    });

    const policy = enforceDeployPolicy(deps, loadDeployPolicy(deps.sql, deps.accountId, walletId), {
      network,
      action,
      operationId,
      walletAddress,
      estimatedLamports: BigInt(est.peakRequiredLamports),
      programId: targetProgramId,
      confirmMainnetDeploy: typeof b.confirmMainnetDeploy === 'string' ? b.confirmMainnetDeploy : null,
    });

    const balanceBefore = await getBalanceLamports(deps, network, walletAddress);
    if (balanceBefore < BigInt(est.peakRequiredLamports)) {
      deps.audit('program_launch.refused', {
        reason: 'insufficient_balance',
        operationId,
        network,
        action,
        balanceLamports: balanceBefore.toString(),
        requiredLamports: est.peakRequiredLamports,
      });
      deps.fail(
        402,
        `Insufficient SOL balance (${formatSol(balanceBefore)} SOL) for peak launch requirement (${est.peakRequiredSol} SOL)`,
        'INSUFFICIENT_LAUNCH_BALANCE',
        `Fund wallet ${walletAddress} on ${network} with at least ${est.peakRequiredSol} SOL.`,
      );
    }

    // Create ephemeral buffer keypair (and program keypair for fresh deploy)
    const bufferKp = generateSolanaKeypair();
    const programKp = action === 'deploy' ? generateSolanaKeypair() : null;
    const programId = programKp ? programKp.address : (targetProgramId as string);
    const programDataAddress = deriveProgramDataAddress(programId);

    // Broadcast CreateAccount + InitializeBuffer for the buffer
    const walletSecret = await deps.unsealWallet();
    const bufferSpace = BUFFER_METADATA_SIZE + decoded.bytes.length;
    const createBufIx = ixSystemCreateAccount(
      walletAddress,
      bufferKp.address,
      BigInt(est.bufferRentLamports),
      bufferSpace,
      BPF_UPGRADEABLE_LOADER_ID,
    );
    const initBufIx = ixInitializeBuffer(bufferKp.address, walletAddress);
    const bufRes = await sendAndCheckTx(
      deps,
      network,
      [createBufIx, initBufIx],
      walletAddress,
      [bufferKp.secretKey64, walletSecret],
    );

    const jobId = `plj_${sha256hex(`${deps.accountId}:${walletId}:${operationId}:${deps.now}`).slice(0, 16)}`;
    const dek = await deps.getDek();
    const sealedProgram = programKp ? JSON.stringify(await sealBytes(dek, programKp.secretKey64)) : null;
    if (programKp) programKp.secretKey64.fill(0);
    bufferKp.secretKey64.fill(0);

    deps.sql.exec(
      `INSERT INTO program_launch_jobs(
        jobId, operationId, accountId, walletId, network, action, status,
        elfSha256, elfBase64, maxDataLen, totalChunks, writtenChunks, chunkSize,
        bufferAddress, programId, programDataAddress, bufferSecretPacket, programSecretPacket,
        estimatedPeakLamports, balanceBeforeLamports, policyId, budgetId, confirmMainnetToken,
        createdAt, updatedAt, lastSignature, error
      ) VALUES (?, ?, ?, ?, ?, ?, 'in_progress', ?, ?, ?, ?, 0, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      jobId,
      operationId,
      deps.accountId,
      walletId,
      network,
      action,
      decoded.sha256,
      b64(decoded.bytes),
      est.maxDataLen,
      est.chunkCount,
      est.chunkSize,
      bufferKp.address,
      programId,
      programDataAddress,
      sealedProgram,
      est.peakRequiredLamports,
      balanceBefore.toString(),
      policy.policyId,
      typeof b.budgetId === 'string' ? b.budgetId : null,
      typeof b.confirmMainnetDeploy === 'string' ? b.confirmMainnetDeploy : null,
      deps.now,
      deps.now,
      bufRes.signature,
    );

    deps.audit('program_launch.job_created', {
      jobId,
      operationId,
      network,
      action,
      programId,
      bufferAddress: bufferKp.address,
      totalChunks: est.chunkCount,
      estimatedPeakLamports: est.peakRequiredLamports,
      policyId: policy.policyId,
    });

    const jobRow = deps.sql.exec(
      'SELECT * FROM program_launch_jobs WHERE jobId = ? AND accountId = ?',
      jobId,
      deps.accountId,
    ).toArray()[0];

    // If caller explicitly requests chunked mode with 0 initial chunks, return 202 immediately;
    // otherwise execute the first step (which finishes small ELFs in one 200 call!).
    if (b.chunked === true && b.deferFirstStep === true) {
      return { status: 202, value: jobRowToView(jobRow, walletAddress) };
    }
    return await advanceLaunchJob(deps, jobRow, maxChunksPerStep, typeof b.confirmMainnetDeploy === 'string' ? b.confirmMainnetDeploy : null);
  }

  // POST /v1/wallets/:id/authority
  if (method === 'POST' && sub === 'authority' && subSegments.length === 1) {
    const walletAddress = ensureSigningSolanaWallet(deps);
    const network = parseNetwork(deps, b.network);
    const operationId = parseOperationId(deps, b.operationId ?? idempotencyKey);
    const existing = loadReceipt(deps.sql, deps.accountId, walletId, operationId);
    if (existing) return { status: 200, value: existing };

    if (!isValidSolanaPubkey(b.programId)) {
      deps.fail(400, 'authority requires a valid Solana programId', 'INVALID_PROGRAM_ID', 'Pass programId as a base58 32-byte public key.');
    }
    const newAuthority = b.newAuthority === null || b.newAuthority === undefined ? null : String(b.newAuthority);
    if (newAuthority !== null && !isValidSolanaPubkey(newAuthority)) {
      deps.fail(400, 'newAuthority must be a valid Solana public key or null (immutable)', 'INVALID_AUTHORITY', 'Pass a base58 public key or null to make the program immutable.');
    }

    const policy = enforceDeployPolicy(deps, loadDeployPolicy(deps.sql, deps.accountId, walletId), {
      network,
      action: 'set-authority',
      operationId,
      walletAddress,
      estimatedLamports: ESTIMATED_TX_FEE_LAMPORTS,
      programId: b.programId,
      confirmMainnetDeploy: typeof b.confirmMainnetDeploy === 'string' ? b.confirmMainnetDeploy : null,
    });

    const genesisHash = await verifyGenesisHash(deps, network);
    const programDataAddress = deriveProgramDataAddress(b.programId);
    const balanceBefore = await getBalanceLamports(deps, network, walletAddress);
    const walletSecret = await deps.unsealWallet();
    const ix = ixSetUpgradeAuthority(programDataAddress, walletAddress, newAuthority);
    const txRes = await sendAndCheckTx(deps, network, [ix], walletAddress, [walletSecret]);
    const balanceAfter = await getBalanceLamports(deps, network, walletAddress);

    const receipt: ProgramLaunchReceipt = {
      schema: LAUNCH_RECEIPT_SCHEMA,
      timestamp: new Date(deps.now).toISOString(),
      operationId,
      network,
      genesisHash,
      action: 'set-authority',
      wallet: walletAddress,
      programId: b.programId,
      programDataAddress,
      upgradeAuthority: newAuthority,
      signature: txRes.signature,
      slot: txRes.slot,
      confirmationStatus: txRes.confirmationStatus,
      costs: {
        balanceBeforeLamports: balanceBefore.toString(),
        balanceAfterLamports: balanceAfter.toString(),
        netCostLamports: (balanceBefore >= balanceAfter ? balanceBefore - balanceAfter : 0n).toString(),
      },
      policyId: policy.policyId,
      budgetId: typeof b.budgetId === 'string' ? b.budgetId : null,
    };
    saveReceipt(deps.sql, deps.accountId, walletId, receipt, deps.now);
    deps.audit('program_launch.authority_updated', {
      operationId,
      network,
      programId: b.programId,
      newAuthority,
      signature: txRes.signature,
      policyId: policy.policyId,
    });
    return { status: 200, value: receipt };
  }

  // POST /v1/wallets/:id/close-buffer
  if (method === 'POST' && sub === 'close-buffer' && subSegments.length === 1) {
    const walletAddress = ensureSigningSolanaWallet(deps);
    const network = parseNetwork(deps, b.network);
    const operationId = parseOperationId(deps, b.operationId ?? idempotencyKey);
    const existing = loadReceipt(deps.sql, deps.accountId, walletId, operationId);
    if (existing) return { status: 200, value: existing };

    if (!isValidSolanaPubkey(b.bufferAddress)) {
      deps.fail(400, 'close-buffer requires a valid Solana bufferAddress', 'INVALID_BUFFER_ADDRESS', 'Pass bufferAddress as a base58 32-byte public key.');
    }
    const recipient = b.recipient ? String(b.recipient) : walletAddress;
    if (!isValidSolanaPubkey(recipient)) {
      deps.fail(400, 'recipient must be a valid Solana public key', 'INVALID_RECIPIENT', 'Omit recipient to reclaim rent to the wallet itself.');
    }

    const policy = enforceDeployPolicy(deps, loadDeployPolicy(deps.sql, deps.accountId, walletId), {
      network,
      action: 'close-buffer',
      operationId,
      walletAddress,
      estimatedLamports: ESTIMATED_TX_FEE_LAMPORTS,
      confirmMainnetDeploy: typeof b.confirmMainnetDeploy === 'string' ? b.confirmMainnetDeploy : null,
    });

    const genesisHash = await verifyGenesisHash(deps, network);
    const balanceBefore = await getBalanceLamports(deps, network, walletAddress);
    const walletSecret = await deps.unsealWallet();
    const ix = ixCloseBufferOrProgram(b.bufferAddress, recipient, walletAddress);
    const txRes = await sendAndCheckTx(deps, network, [ix], walletAddress, [walletSecret]);
    const balanceAfter = await getBalanceLamports(deps, network, walletAddress);
    const reclaimed = balanceAfter > balanceBefore ? balanceAfter - balanceBefore : 0n;

    const receipt: ProgramLaunchReceipt = {
      schema: LAUNCH_RECEIPT_SCHEMA,
      timestamp: new Date(deps.now).toISOString(),
      operationId,
      network,
      genesisHash,
      action: 'close-buffer',
      wallet: walletAddress,
      programId: null,
      bufferAddress: b.bufferAddress,
      signature: txRes.signature,
      slot: txRes.slot,
      confirmationStatus: txRes.confirmationStatus,
      costs: {
        balanceBeforeLamports: balanceBefore.toString(),
        balanceAfterLamports: balanceAfter.toString(),
        reclaimedLamports: reclaimed.toString(),
      },
      policyId: policy.policyId,
      budgetId: typeof b.budgetId === 'string' ? b.budgetId : null,
    };
    saveReceipt(deps.sql, deps.accountId, walletId, receipt, deps.now);
    deps.audit('program_launch.buffer_closed', {
      operationId,
      network,
      bufferAddress: b.bufferAddress,
      recipient,
      reclaimedLamports: reclaimed.toString(),
      signature: txRes.signature,
      policyId: policy.policyId,
    });
    return { status: 200, value: receipt };
  }

  return null;
}

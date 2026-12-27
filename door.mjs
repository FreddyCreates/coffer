// Coffer Compute door — the house compute door on iron-01.
//
// Coffer Compute instances are NOT rented cloud VMs. This door is the
// fleet-side half: it registers named compute units, admits them
// against a virtual-core envelope (the MESIE shape: sizes are virtual
// tiers mapped onto this iron, never physical box claims), and gives
// each instance a long-lived lifecycle in the CAPSULA shape:
//
//   created → running ⇄ stopped → destroyed
//   every transition appended to the instance's own SHA-256 hash
//   chain (kept here, mirrored into Coffer's ledger by the Worker;
//   either side recomputes independently).
//
// Two runtimes, named exactly as they are:
// - invoke runtime (node-20 / wasm-kernel images): runs execute
//   through the KILN compute plane's invoke primitive (POST
//   /v1/compute/invoke on 127.0.0.1:18787) — JS source in a real
//   Linux sandbox with capability grants and node-side signed
//   receipt chains. One-shot by physics: invoke caps at 300 s and
//   holds no process between calls.
// - daemon runtime (daemon-node image): a supervised RESIDENT
//   process on this host running the fixed house daemon program
//   (./daemon-program.mjs — heartbeat + persistent state + log; the
//   CAPSULA heartbeat/stable-memory shape). The door supervises it
//   the way the KILN worker supervises an app: spawn, watch, crash-
//   restart with exponential backoff and a restart budget, logs on
//   disk. Customer code NEVER runs resident — custom code executes
//   only as sandboxed invocations. The resident program is trusted
//   house code, named as such, not a sandbox claim.
//
// Persistent per-instance state (CAPSULA's stable memory, journaled):
// every instance carries a state object. A run receives it as
// args.state and may return {state} — the returned state commits
// only when the run succeeds; a failed run leaves state untouched.
// For daemon instances the state lives in the program's own state
// file, so it survives process and door restarts alike.
//
// Schedules (CAPSULA's global timer): an instance may carry one
// standing schedule — a workload the door fires on an interval as a
// state-journaled run, each tick chained. Stop pauses it; start
// resumes it; destroy clears it.
//
// The swarm operator token never leaves this host: this door reads
// ~/.kiln-swarm/api.token at call time and presents its OWN key
// (COFFER_COMPUTE_DOOR_KEY file) to callers. When the KILN daemon is
// down, runs answer 503 KILN_UNAVAILABLE — the Doctor owns daemon
// recovery; this door never starts it and never fakes a result.
//
// State (§8 Step 7): ./chains/<id>.jsonl per instance (append-only)
// + ./instances-meta.json (records + state checkpoints), written
// atomically. Migrated from the v1 whole-file state.json, kept as
// state.json.v1-backup.
// Daemon instance files: ./instances/<id>/{state.json,daemon.log}.
//
// Deep build (v1.6.0, 2026-11-29) — the machine layer, on the same
// door/plane machinery (nothing below reinvents an executor):
// - Runs use the plane's real envelope: per-size timeouts up to
//   its 300 s max (was a hardcoded 60 s), and async runs decouple
//   the HTTP response from execution (submit → poll → result).
// - Every run commits args/code/result hashes (not only blind
//   runs), non-blind run specs are retained door-side, and a run
//   can be REPLAY-VERIFIED: re-executed in the sandbox from its
//   recorded (code, args, state) and judged by hash comparison —
//   refereed re-execution, the Truebit/Gensyn shape at our scale.
// - Volumes: a per-instance file store (./instances/<id>/files/)
//   that runs read and write through a journaled files protocol —
//   real persistent storage beside the 64 KB state object.
// - Snapshots capture state + volume + config; restore rewinds a
//   machine; clone forks it into a new machine with its own chain.
// - Map: the plane's fan-out (≤64 items) as a machine capability,
//   with an optional reducer run that commits the merged state.
// - Chain triggers: the door polls real chains (blocks cadence,
//   address activity) and fires journaled runs with live chain
//   data as args — machines react to chains, not only clocks.
// - brain44 is a built-in workload: our own 44-region engine,
//   embedded, deterministic (noiseStd 0), its learned weights
//   carried in the machine's journaled state across runs.
// - Machine-to-machine calls: a machine with peers set gets a
//   per-run scoped call token (hashed at rest, route allowlist,
//   TTL) and may call peer machines' ingress routes through this
//   door over loopback — composition with capability tokens.
// - Service machines (image "service"): a forge repo deployed
//   through the plane's apps primitive — a standing supervised
//   process with a port, readiness, logs, and an HTTP serve door
//   here. HONEST SHAPE: app code is TRUSTED code (the plane's
//   apps run unsandboxed under worker supervision, KILN audit
//   §4.3) — only a machine's owner deploys one, from their repo.
//
// v1.7.0 (2026-11-29) — the parity + metering layer:
// - Usage metering: every plane invocation (runs of every origin,
//   map items, replay verifications), every service call, and
//   machine reservation time is recorded per account in an
//   append-only ledger (./usage-ledger.jsonl) and served at
//   GET /v1/usage in the Coffer locked model's shape (10,000 free
//   units/mo, $0.25 per 1,000 after) with live_charging FALSE —
//   the ledger meters; it never charges. Pricing is the
//   architect's gate, exactly as it has been since the service
//   was ordered.
// - Public ingress grants: a grant may carry public:true — the
//   owner's explicit, chained, revocable act that makes THAT ONE
//   route serve without a door credential (still sandboxed,
//   still chained, via:"public" on the run). Every other route
//   at this door still refuses the unauthenticated. This is the
//   network door's public half (tree branch 9), opened loudly
//   per-route, never quietly.
// - Clone-from-snapshot: POST /v1/instances/:id/snapshots/:name/
//   clone forks a machine from a snapshot's state + volume (the
//   snapshots-as-images shape), with the snapshot's head as the
//   fork's provenance.

import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, appendFileSync, readdirSync, statSync, unlinkSync, rmSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { BRAIN44_SOURCE } from './brain44-workload.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.COFFER_COMPUTE_PORT || 8971);
const KEY_FILE = process.env.COFFER_COMPUTE_KEY_FILE || join(HERE, 'door.key');
const STATE_FILE = process.env.COFFER_COMPUTE_STATE || join(HERE, 'state.json');
const INSTANCES_DIR = process.env.COFFER_COMPUTE_INSTANCES_DIR || join(HERE, 'instances');
const DAEMON_PROGRAM = join(HERE, 'daemon-program.mjs');
const SWARM_URL = process.env.KILN_SWARM_URL || 'http://127.0.0.1:18787';
const SWARM_TOKEN_FILE = process.env.KILN_SWARM_TOKEN_FILE || '/home/hatch/.kiln-swarm/api.token';
const DOOR_VERSION = '1.7.0';

// Virtual-core tiers (mirror of the Coffer catalog): vcores are the
// MESIE-style virtual mapping; invoke_mb is what a run actually
// requests from the KILN sandbox (its own documented envelope:
// 64–2048 MB). timeout_ms is the per-size run ceiling (deep build):
// the plane's own max is 300000 — the door's old hardcoded 60000
// was a door choice, not a plane limit, and it is gone.
const SIZES = {
  nano: { vcores: 1, ram_mb: 512, disk_gb: 10, invoke_mb: 256, timeout_ms: 60000 },
  micro: { vcores: 1, ram_mb: 1024, disk_gb: 20, invoke_mb: 512, timeout_ms: 120000 },
  standard: { vcores: 2, ram_mb: 2048, disk_gb: 40, invoke_mb: 1024, timeout_ms: 240000 },
  large: { vcores: 4, ram_mb: 4096, disk_gb: 80, invoke_mb: 2048, timeout_ms: 300000 },
};
const PLANE_MAX_TIMEOUT_MS = 300000;
// Volumes (deep build): per-instance file store limits, named in
// the refusal when hit. Files move through runs as args/results,
// so the per-file cap respects the plane's 1 MB result ceiling.
const FILE_MAX_BYTES = 262144; // 256 KB per file
const FILES_MAX_COUNT = 64;
const FILES_MAX_TOTAL_BYTES = 4194304; // 4 MB per instance volume
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// Chain triggers (deep build): the door polls on this cadence;
// a trigger's effective granularity is the poll, named in its view.
const TRIGGER_POLL_MS = 15000;
const CHAIN_RPCS = {
  solana: 'https://api.mainnet-beta.solana.com',
  ethereum: 'https://ethereum-rpc.publicnode.com',
  robinhood: 'https://rpc.mainnet.chain.robinhood.com',
  base: 'https://mainnet.base.org',
};
// Service machines (deep build): door-assigned loopback ports for
// plane apps deployed as BVM service machines.
const SERVICE_PORT_BASE = 9100;
const SERVICE_PORT_MAX = 9199;
// Admission envelope for registered live instances on iron-01: the
// reservation ledger, stated plainly. KILN enforces the real
// concurrency bound (8) at execution time; this caps reservations.
const ENVELOPE = { max_instances: 12, max_reserved_ram_mb: 6144 };
// Resident daemon processes are real processes on a 4-vCPU host:
// at most this many run at once, named in the refusal when hit.
const MAX_RESIDENT_DAEMONS = 4;
const DAEMON_QUOTA_PER_ACCOUNT = 2; // §8 Step 9 / §5.3: per-project daemon cap, checked before the fleet cap
const DAEMON_MAX_RESTARTS = 100;
const STATE_MAX_BYTES = 65536;
const SCHEDULE_MIN_SECONDS = 10;
const SCHEDULE_MAX_SECONDS = 3600;

// Daemon profiles (the five uses, ARCHITECTURE.md §6.1): a profile
// is a shape, not a label — each validates and defaults
// differently. (Named `profile`, not `purpose`: Coffer instances
// already carry a free-text identity purpose.) schedule_required purposes must carry a schedule at
// create unless they run resident (daemon-node): a backend that
// never ticks is a file.
const PROFILES = {
  'agent-worker': { schedule_required: false },
  'trader': { schedule_required: false, envelope_required: true },
  'app-backend': { schedule_required: true },
  'watcher': { schedule_required: true },
  'chain-infra': { schedule_required: true },
};

// The WASM hash kernel: compute(seed: i64, rounds: i32) -> i64 —
// acc = seed; each round acc = acc*C1 + C2 (Knuth LCG constants),
// acc ^= acc >> 33 (logical). Hand-encoded, verified byte-for-byte
// against a JS reference implementation (compute(42,1000) =
// -5791875089800858850 in both). 111 bytes.
const WASM_KERNEL_B64 = 'AGFzbQEAAAABBwFgAn5/AX4DAgEABwsBB2NvbXB1dGUAAApLAUkCAX4BfyAAIQJBACEDAkADQCADIAFODQEgAkKt/tXk1IX9qNgAfkLPgp677+/eghR8IgIgAkIhiIUhAiADQQFqIQMMAAsLIAIL';

const WORKLOAD_SOURCES = {
  'hash-kernel': `const bytes = Uint8Array.from(atob(${JSON.stringify(WASM_KERNEL_B64)}), (c) => c.charCodeAt(0));
export async function main(args) {
  const seed = BigInt(args?.seed ?? 0);
  const rounds = Math.max(0, Math.min(5000000, Math.floor(Number(args?.rounds ?? 1000))));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const out = instance.exports.compute(seed, rounds);
  return { kernel: 'wasm-hash-lcg', seed: String(seed), rounds, result: out.toString() };
}`,
  'matrix-kernel': `export function main(args) {
  const n = Math.max(1, Math.min(96, Math.floor(Number(args?.n ?? 32))));
  let s = (Number(args?.seed ?? 7) >>> 0) || 7;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const A = Array.from({ length: n }, () => Array.from({ length: n }, rnd));
  const B = Array.from({ length: n }, () => Array.from({ length: n }, rnd));
  let checksum = 0;
  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) { const a = A[i][k]; for (let j = 0; j < n; j++) checksum += a * B[k][j]; }
  return { kernel: 'matrix-multiply-checksum', n, checksum };
}`,
  // Our own model as a workload (deep build): the Brain44 engine
  // (44-region connectome, cycle + learn with plastic weights),
  // embedded from the brain44 repo with its topology. It reads
  // args.observations, optionally learns from args.learn, and its
  // learned state (weights, route values, working memory) rides
  // the machine's journaled state — a machine that thinks with a
  // persistent brain. Deterministic (noiseStd 0): replay-verifiable.
  'brain44': BRAIN44_SOURCE,
};

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
function canonJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
}
const stateHashOf = (state) => sha256hex(canonJson(state ?? {}));
const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// Store (§8 Step 7, scale axis 4): per-instance append-only chain
// files + a metadata file, replacing the single whole-file
// state.json the door rewrote on every mutation. Layout, beside
// the door: chains/<id>.jsonl (one chain entry per line, appended
// by chainAppend, never rewritten) and instances-meta.json (the
// instance records WITHOUT their chains — each instance's
// persistent `state` object rides inline there as its checkpoint).
// External behavior is unchanged: chains are assembled in memory
// at load and served exactly as before. First boot on the new code
// migrates state.json into the layout and renames it
// state.json.v1-backup (kept, never deleted).
const STORE_DIR = dirname(STATE_FILE);
const META_FILE = join(STORE_DIR, 'instances-meta.json');
const CHAINS_DIR = join(STORE_DIR, 'chains');
const chainFile = (id) => join(CHAINS_DIR, `${id}.jsonl`);
const stripChain = (inst) => { const { chain, ...rest } = inst; return rest; };

function writeMeta(state) {
  const out = { instances: {} };
  for (const [id, inst] of Object.entries(state.instances)) out.instances[id] = stripChain(inst);
  const tmp = `${META_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 1));
  renameSync(tmp, META_FILE);
}
function retireV1() {
  if (!existsSync(STATE_FILE)) return;
  let bak = `${STATE_FILE}.v1-backup`;
  if (existsSync(bak)) bak = `${STATE_FILE}.v1-backup-${Date.now()}`;
  renameSync(STATE_FILE, bak);
}
function loadState() {
  mkdirSync(CHAINS_DIR, { recursive: true });
  if (existsSync(META_FILE)) {
    try {
      const meta = JSON.parse(readFileSync(META_FILE, 'utf8'));
      const db = { instances: {} };
      for (const [id, rec] of Object.entries(meta.instances || {})) {
        let chain = [];
        if (existsSync(chainFile(id))) {
          chain = readFileSync(chainFile(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
        }
        db.instances[id] = { ...rec, chain };
      }
      retireV1(); // a crash mid-migration leaves both; the layout wins
      return db;
    } catch { return { instances: {} }; }
  }
  if (existsSync(STATE_FILE)) {
    // Migrate v1 -> the Step 7 layout: chain files first, meta
    // second, the v1 file retired last — any crash point leaves a
    // bootable store (v1 intact, or the layout complete).
    try {
      const v1 = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      const db = { instances: v1.instances || {} };
      for (const [id, inst] of Object.entries(db.instances)) {
        writeFileSync(chainFile(id), (inst.chain || []).map((e) => JSON.stringify(e)).join('\n') + ((inst.chain || []).length ? '\n' : ''));
      }
      writeMeta(db);
      retireV1();
      console.log(`store migrated: ${Object.keys(db.instances).length} instances -> chains/*.jsonl + instances-meta.json (state.json retired to backup)`);
      return db;
    } catch { return { instances: {} }; }
  }
  return { instances: {} };
}
function saveState(state) { writeMeta(state); }
function doorKey() {
  if (!existsSync(KEY_FILE)) {
    mkdirSync(dirname(KEY_FILE), { recursive: true });
    writeFileSync(KEY_FILE, randomBytes(24).toString('hex'), { mode: 0o600 });
  }
  return readFileSync(KEY_FILE, 'utf8').trim();
}
const DOOR_KEY = doorKey();

// Per-project door keys (§8 Step 2): the operator key above remains
// the fleet operator's own. A project key is bound to ONE account
// stamp; only its SHA-256 is stored here — the secret is shown once
// at issue and lives in the project's environment, named by keyEnv
// in its kiln.services.json (the Brain/model-routes pattern).
const KEYS_FILE = process.env.COFFER_COMPUTE_KEYS_FILE || join(HERE, 'project-keys.json');
function loadKeys() {
  if (!existsSync(KEYS_FILE)) return { keys: {} };
  try { const k = JSON.parse(readFileSync(KEYS_FILE, 'utf8')); return { keys: k.keys || {} }; } catch { return { keys: {} }; }
}
function saveKeys(db) {
  const tmp = `${KEYS_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600 });
  renameSync(tmp, KEYS_FILE);
}
const KEYDB = loadKeys();

// One mutable in-memory copy of the state file; every mutation is
// saved atomically before the response that reports it.
const DB = loadState();
for (const inst of Object.values(DB.instances)) {
  if (typeof inst.version !== 'number') inst.version = Math.max(1, inst.chain?.length ?? 1);
  if (!isPlainObject(inst.state)) inst.state = {};
  if (inst.schedule === undefined) inst.schedule = null;
  if (inst.daemon === undefined) inst.daemon = null;
  if (inst.blind === undefined) inst.blind = false;
  if (!Array.isArray(inst.ingress)) inst.ingress = [];
  if (inst.trigger === undefined) inst.trigger = null;
  if (!Array.isArray(inst.peers)) inst.peers = [];
  if (!isPlainObject(inst.files)) inst.files = {};
  if (!isPlainObject(inst.snapshots)) inst.snapshots = {};
  if (inst.service === undefined) inst.service = null;
}
const persist = () => saveState(DB);

// ---- usage metering (v1.7.0) ----
// An append-only ledger beside the store: one line per metered
// event, written at the moment the work happens (never at read
// time, never reconstructed). GET /v1/usage aggregates it per
// account. The billing block mirrors Coffer's LOCKED pricing
// model (free 10,000 units/month, $0.25 per 1,000 after) with
// live_charging FALSE: amounts shown are reference arithmetic
// over real records; amount_due is always 0 and nothing is ever
// charged from this ledger. The unit is one plane invocation —
// a run (any origin), one map item, one replay verification.
// Service calls and reserved machine time are metered as their
// own counters, not folded into invocation units.
const USAGE_FILE = join(STORE_DIR, 'usage-ledger.jsonl');
const BILLING_MODEL = {
  model: 'coffer-locked', unit: 'invocation',
  free_units_per_month: 10000, rate_after_free_per_1000_usd: 0.25,
  live_charging: false,
  note: 'Metering only. The model shape is Coffer\'s locked pricing (10,000 free units/mo, $0.25 per 1,000 after) applied to BVM invocations; liveCharging stays false and amount_due is always 0 — pricing and charging are the architect\'s gate.',
};
function recordUsage(inst, rec) {
  try {
    appendFileSync(USAGE_FILE, JSON.stringify({ at: Date.now(), account: inst.account ?? null, instance: inst.id, size: inst.size, ...rec }) + '\n');
  } catch { /* metering never breaks the work it meters */ }
}
function readUsageEvents() {
  try { return readFileSync(USAGE_FILE, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
  catch { return []; }
}
function summarizeUsage(account, from, to, bucketMs, withSeries = true) {
  const events = readUsageEvents().filter((e) => e.account === account && e.at >= from && e.at < to);
  const byKind = {};
  let invocations = 0, gbSeconds = 0, serviceCalls = 0;
  for (const e of events) {
    byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    invocations += e.units || 0;
    if (typeof e.gb_seconds === 'number') gbSeconds += e.gb_seconds;
    if (e.kind === 'service_call') serviceCalls += 1;
  }
  const mine = Object.values(DB.instances).filter((i) => i.account === account);
  let ramMbHours = 0, createdInPeriod = 0;
  for (const inst of mine) {
    if (inst.created_at >= from && inst.created_at < to) createdInPeriod += 1;
    let end = to;
    if (inst.status === 'destroyed') {
      const d = [...inst.chain].reverse().find((e) => e.kind === 'destroyed');
      end = d ? d.at : inst.created_at;
    }
    const overlap = Math.max(0, Math.min(end, to) - Math.max(inst.created_at, from));
    ramMbHours += (overlap / 3600000) * (SIZES[inst.size]?.ram_mb ?? 0);
  }
  const series = [];
  if (withSeries) {
    for (let t = from; t < to; t += bucketMs) {
      const inBucket = events.filter((e) => e.at >= t && e.at < t + bucketMs);
      series.push({ at: t, invocations: inBucket.reduce((s, e) => s + (e.units || 0), 0), gb_seconds: Math.round(inBucket.reduce((s, e) => s + (typeof e.gb_seconds === 'number' ? e.gb_seconds : 0), 0) * 1000) / 1000, events: inBucket.length });
    }
  }
  const billable = Math.max(0, invocations - BILLING_MODEL.free_units_per_month);
  return {
    account,
    period: { from, to, month: new Date(from).toISOString().slice(0, 7) },
    totals: {
      invocations,
      by_kind: byKind,
      gb_seconds: Math.round(gbSeconds * 1000) / 1000,
      service_calls: serviceCalls,
      events: events.length,
    },
    machines: {
      created_in_period: createdInPeriod,
      total: mine.length,
      live: mine.filter((i) => i.status !== 'destroyed').length,
      ram_mb_hours: Math.round(ramMbHours * 1000) / 1000,
    },
    ...(withSeries ? { series } : {}),
    billing: {
      ...BILLING_MODEL,
      billable_units_reference: billable,
      reference_usd: Math.round((billable / 1000) * BILLING_MODEL.rate_after_free_per_1000_usd * 10000) / 10000,
      amount_due: 0,
    },
  };
}

function chainAppend(inst, kind, detail) {
  const prev = inst.chain.length ? inst.chain[inst.chain.length - 1].hash : 'genesis';
  const at = Date.now();
  const hash = sha256hex(`${prev}|${kind}|${at}|${JSON.stringify(detail)}`);
  const entry = { seq: inst.chain.length, kind, at, prev, hash, detail };
  inst.chain.push(entry);
  appendFileSync(chainFile(inst.id), JSON.stringify(entry) + '\n'); // append-only (§8 Step 7)
  inst.version = inst.chain.length; // CAPSULA §1.3 shape: version == committed events
  return hash;
}

// ---- volumes, snapshots, run specs (deep build) ----
// Volume contents live on disk under the instance's own dir;
// inst.files is the manifest (name -> {sha256, bytes, encoding,
// updated_at}) and rides in instances-meta.json with the record.
const filesDir = (id) => join(INSTANCES_DIR, id, 'files');
const filePath = (id, name) => join(filesDir(id), name);
const snapshotsDir = (id) => join(INSTANCES_DIR, id, 'snapshots');
const RUNS_DIR = join(STORE_DIR, 'runs');
function filesTotalBytes(inst) { return Object.values(inst.files || {}).reduce((s, f) => s + (f.bytes || 0), 0); }
function readFileContent(inst, name) {
  const rec = (inst.files || {})[name];
  if (!rec) return null;
  try {
    const buf = readFileSync(filePath(inst.id, name));
    return rec.encoding === 'base64' ? buf.toString('base64') : buf.toString('utf8');
  } catch { return null; }
}
// Write one volume file (manifest + disk together). Caller has
// already judged sizes/counts — this is the commit step.
function writeFileContent(inst, name, content, encoding) {
  mkdirSync(filesDir(inst.id), { recursive: true });
  const buf = encoding === 'base64' ? Buffer.from(String(content), 'base64') : Buffer.from(String(content), 'utf8');
  writeFileSync(filePath(inst.id, name), buf);
  inst.files[name] = { sha256: sha256hex(buf), bytes: buf.length, encoding: encoding === 'base64' ? 'base64' : 'utf8', updated_at: Date.now() };
  return inst.files[name];
}
function deleteFileContent(inst, name) {
  try { unlinkSync(filePath(inst.id, name)); } catch { /* already gone */ }
  delete inst.files[name];
}
// Run-spec sidecar: for NON-blind instances the door retains what a
// run executed (code, caller args, the state it saw, its network
// grant) so the run can be replay-verified later. Blind instances
// retain nothing — their owner supplies the spec at verify time
// and the door checks it against the chained hashes before running.
const runSpecPath = (id, seq) => join(RUNS_DIR, id, `${seq}.json`);
function saveRunSpec(id, seq, spec) {
  try {
    mkdirSync(join(RUNS_DIR, id), { recursive: true });
    writeFileSync(runSpecPath(id, seq), JSON.stringify(spec));
  } catch { /* a lost spec loses replay for that run, never the run itself */ }
}
function loadRunSpec(id, seq) {
  try { return JSON.parse(readFileSync(runSpecPath(id, seq), 'utf8')); } catch { return null; }
}

// ---- daemon supervision (runtime-only handles) ----
const procs = new Map(); // id -> { child, stopping, backoffTimer }

const isDaemon = (inst) => inst.image === 'daemon-node';
const daemonDir = (id) => join(INSTANCES_DIR, id);
const daemonStatePath = (id) => join(daemonDir(id), 'state.json');
const daemonLogPath = (id) => join(daemonDir(id), 'daemon.log');

function readDaemonState(inst) {
  try {
    const s = JSON.parse(readFileSync(daemonStatePath(inst.id), 'utf8'));
    if (isPlainObject(s)) return s;
  } catch { /* no state file yet */ }
  return null;
}
// The instance's effective persistent state: daemon instances keep
// theirs in the program's state file; invoke instances in the door
// record. stateHash commits whichever it is.
function effectiveState(inst) {
  if (isDaemon(inst)) return readDaemonState(inst) ?? inst.state ?? {};
  return inst.state ?? {};
}

function residentCount() {
  let n = 0;
  for (const inst of Object.values(DB.instances)) {
    if (isDaemon(inst) && inst.status === 'running') n++;
  }
  return n;
}

function spawnDaemon(inst, reason) {
  const prev = procs.get(inst.id);
  if (prev?.backoffTimer) { clearTimeout(prev.backoffTimer); prev.backoffTimer = null; }
  mkdirSync(daemonDir(inst.id), { recursive: true });
  const cfg = inst.daemon ?? { interval_ms: 5000, label: '' };
  const child = spawn(process.execPath, [
    DAEMON_PROGRAM,
    '--state', daemonStatePath(inst.id),
    '--log', daemonLogPath(inst.id),
    '--instance', inst.id,
    '--interval', String(cfg.interval_ms ?? 5000),
    '--label', String(cfg.label ?? ''),
    ...(cfg.policy ? ['--policy', JSON.stringify(cfg.policy)] : []),
  ], { stdio: ['ignore', 'ignore', 'ignore'], detached: false });
  const rec = { child, dead: false, stopping: false, backoffTimer: null };
  procs.set(inst.id, rec);
  child.on('exit', (code, signal) => {
    // NB: a signal death leaves child.exitCode === null, so liveness
    // is tracked by this flag, never inferred from the child handle.
    rec.dead = true;
    if (rec.stopping || inst.status !== 'running') { // intentional stop already chained
      if (procs.get(inst.id) === rec) procs.delete(inst.id);
      return;
    }
    const st = effectiveState(inst);
    inst.daemon_restarts = (inst.daemon_restarts ?? 0) + 1;
    if (inst.daemon_restarts > DAEMON_MAX_RESTARTS) {
      inst.status = 'crashed';
      chainAppend(inst, 'crashed', { exit_code: code, signal, beats: st.beats ?? null, state_hash: stateHashOf(st), restart_budget_exhausted: true });
      persist();
      if (procs.get(inst.id) === rec) procs.delete(inst.id);
      return;
    }
    chainAppend(inst, 'crashed', { exit_code: code, signal, beats: st.beats ?? null, state_hash: stateHashOf(st), restart_attempt: inst.daemon_restarts });
    persist();
    const backoff = Math.min(30000, 2000 * 2 ** Math.min(inst.daemon_restarts - 1, 4));
    rec.backoffTimer = setTimeout(() => {
      if (inst.status !== 'running' || daemonAlive(inst)) return;
      spawnDaemon(inst, 'crash-restart');
      chainAppend(inst, 'restarted', { reason: 'crash', attempt: inst.daemon_restarts, state_hash: stateHashOf(effectiveState(inst)) });
      persist();
    }, backoff);
  });
  return child;
}

function daemonAlive(inst) {
  const rec = procs.get(inst.id);
  return !!(rec && !rec.dead && rec.child && rec.child.exitCode === null && rec.child.signalCode === null);
}

async function stopDaemonProcess(inst) {
  const rec = procs.get(inst.id);
  if (!rec) return;
  if (rec.backoffTimer) { clearTimeout(rec.backoffTimer); rec.backoffTimer = null; }
  const child = rec.child;
  if (!child || rec.dead) { procs.delete(inst.id); return; }
  rec.stopping = true;
  await new Promise((resolve) => {
    const to = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(to); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(to); resolve(); }
  });
  procs.delete(inst.id);
}

function daemonRuntimeView(inst) {
  if (!isDaemon(inst)) return { kind: 'invoke' };
  const rec = procs.get(inst.id);
  const alive = daemonAlive(inst);
  const st = readDaemonState(inst);
  let status = inst.status;
  if (inst.status === 'running' && !alive) status = rec?.backoffTimer ? 'restarting' : 'crashed';
  return {
    kind: 'daemon',
    program: 'house-daemon (heartbeat + persistent state + log; fixed house code — customer code never runs resident)',
    alive,
    pid: alive ? rec.child.pid : null,
    status,
    beats: st?.beats ?? 0,
    last_beat_at: st?.last_beat_at ?? null,
    restarts: inst.daemon_restarts ?? 0,
    interval_ms: inst.daemon?.interval_ms ?? 5000,
  };
}

function instanceView(inst) {
  const st = effectiveState(inst);
  // The Trinity organs, read from the daemon's own state file: the
  // heart it stamps every beat, and its brain's recent decisions.
  // Invoke instances carry no resident heart — theirs is null, and
  // the Keeper derives their liveness from the chain instead.
  let heart = null;
  let brain = null;
  if (isDaemon(inst)) {
    if (st && isPlainObject(st.heart)) {
      heart = { ...st.heart, state_hash: st.heart.state_hash ?? stateHashOf(st) };
    } else if (st) {
      heart = { alive: daemonAlive(inst), last_tick_at: st.last_beat_at ?? null, tick_count: st.beats ?? 0, state_hash: stateHashOf(st), last_decision: null, last_decision_at: null, last_decision_reason: null, keeper_page: false, interval_ms: inst.daemon?.interval_ms ?? 5000 };
    }
    if (st && isPlainObject(st.brain)) {
      brain = {
        policy: st.brain.policy ?? null,
        last_decision: st.brain.last_decision ?? null,
        decisions: Array.isArray(st.brain.decisions) ? st.brain.decisions.slice(-5) : [],
      };
    }
  }
  return {
    id: inst.id, name: inst.name, size: inst.size, image: inst.image, region: inst.region,
    account: inst.account ?? null,
    profile: inst.profile ?? null,
    blind: !!inst.blind,
    envelope: inst.envelope ?? null,
    status: isDaemon(inst) ? daemonRuntimeView(inst).status : inst.status,
    version: inst.version,
    state: st, state_hash: stateHashOf(st),
    heart, brain,
    schedule: inst.schedule ? { every_seconds: inst.schedule.every_seconds, workload: inst.schedule.workload, next_due_at: inst.schedule.next_due_at ?? null } : null,
    ingress: (inst.ingress || []).map((g) => ({ route: g.route, network: !!g.network, public: !!g.public, code_hash: g.code_hash, granted_at: g.granted_at })),
    // Deep-build surfaces (v1.6.0): volume manifest summary, chain
    // trigger, peer machines, snapshots, service runtime, and the
    // size's real run ceiling.
    files: { count: Object.keys(inst.files || {}).length, bytes: filesTotalBytes(inst), manifest: Object.entries(inst.files || {}).map(([name, f]) => ({ name, sha256: f.sha256, bytes: f.bytes, encoding: f.encoding, updated_at: f.updated_at })) },
    trigger: inst.trigger ? { chain: inst.trigger.chain, mode: inst.trigger.mode, every_blocks: inst.trigger.every_blocks ?? null, address: inst.trigger.address ?? null, workload: inst.trigger.workload, last_block: inst.trigger.last_block ?? null, last_signal: inst.trigger.last_signal ?? null, fires: inst.trigger.fires ?? 0, poll_ms: TRIGGER_POLL_MS } : null,
    peers: inst.peers || [],
    snapshots: Object.entries(inst.snapshots || {}).map(([name, s]) => ({ name, at: s.at, state_hash: s.state_hash, chain_head: s.chain_head, files: Object.keys(s.files || {}).length })),
    service: inst.service ? serviceView(inst) : null,
    run_timeout_ms: SIZES[inst.size]?.timeout_ms ?? null,
    runtime: daemonRuntimeView(inst),
    created_at: inst.created_at,
    chain_length: inst.chain.length,
  };
}

// ---- schedules: the due-work table (§8 Step 9, scale Axis 3) ----
// Was: one in-process setInterval per instance — a door restart
// lost the phase, and a tick that fell while the door was down
// vanished silently. Now: each schedule carries a persisted
// next_due_at (it rides in instances-meta.json with the record),
// and ONE ticker walks the table every second. A due instance runs
// exactly once per due tick; intervals that passed while the door
// was down are chained as run_failed misses (capped per pass, so a
// long outage writes a bounded, honest gap — not a flood), and the
// table advances past them. Start/restart re-arms fresh (a stopped
// machine's silence is not a failure); boot recovery deliberately
// does NOT re-arm — surviving a door restart with the misses
// visible is the point of the table.
const ticking = new Set();
function armSchedule(inst) {
  if (!inst.schedule || inst.status !== 'running') return;
  if (typeof inst.schedule.next_due_at !== 'number') {
    inst.schedule.next_due_at = Date.now() + Math.max(SCHEDULE_MIN_SECONDS, inst.schedule.every_seconds) * 1000;
  }
}
function disarmSchedule(id) { ticking.delete(id); } // the ticker keys off status + the table; nothing else to disarm
async function scheduleTick() {
  const now = Date.now();
  for (const inst of Object.values(DB.instances)) {
    if (!inst.schedule || inst.status !== 'running' || ticking.has(inst.id)) continue;
    const every = Math.max(SCHEDULE_MIN_SECONDS, inst.schedule.every_seconds) * 1000;
    if (typeof inst.schedule.next_due_at !== 'number') { armSchedule(inst); persist(); continue; }
    if (inst.schedule.next_due_at > now) continue;
    ticking.add(inst.id);
    try {
      const missed = Math.floor((now - inst.schedule.next_due_at) / every);
      for (let i = 0; i < Math.min(missed, 10); i++) {
        chainAppend(inst, 'run_failed', { workload: inst.schedule.workload, scheduled: true, missed: true, reason: 'tick fell while the door was down or busy — chained as a miss per §8 Step 9' });
      }
      if (missed > 10) chainAppend(inst, 'run_failed', { workload: inst.schedule.workload, scheduled: true, missed: true, missed_count: missed, reason: `${missed} ticks fell while the door was down; 10 chained individually, the count recorded here` });
      inst.schedule.next_due_at += every * (missed + 1);
      persist();
      await runInstance(inst, inst.schedule.workload, inst.schedule.args ?? {}, inst.schedule.code ?? null, { scheduled: true });
    } catch (e) {
      // A failed tick is chained as its own event — the ledger
      // shows the miss instead of hiding it.
      chainAppend(inst, 'run_failed', { workload: inst.schedule?.workload ?? null, scheduled: true, error: String(e?.message ?? e).slice(0, 200) });
      persist();
    } finally { ticking.delete(inst.id); }
  }
}

// ---- execution ----
let lastInvoke = { at: null, ok: null }; // plane telemetry for /v1/capacity (§8 Step 8)
// One door to the plane for every primitive (invoke, map, apps):
// same token discipline as before — the swarm token is read at
// call time and never leaves this host.
async function kilnPlane(method, path, body) {
  let token;
  try { token = readFileSync(SWARM_TOKEN_FILE, 'utf8').trim(); } catch {
    const e = new Error('KILN swarm token unreadable on this host'); e.status = 503; e.code = 'KILN_UNAVAILABLE'; throw e;
  }
  let res;
  try {
    res = await fetch(`${SWARM_URL}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    const e = new Error('KILN compute plane unreachable — the swarm daemon is down (its Doctor owns recovery)'); e.status = 503; e.code = 'KILN_UNAVAILABLE'; throw e;
  }
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
const INVOKE_TERMINAL = new Set(['done', 'failed', 'error']);
async function kilnInvoke(code, args, memoryMB, network = false, timeoutMs = 60000) {
  const t = Math.max(100, Math.min(PLANE_MAX_TIMEOUT_MS, Math.floor(timeoutMs) || 60000));
  const { status, json } = await kilnPlane('POST', '/v1/compute/invoke', { name: 'coffer-compute', code, args, timeoutMs: t, memoryMB, waitMs: Math.min(t + 30000, PLANE_MAX_TIMEOUT_MS), ...(network ? { network: true } : {}) });
  lastInvoke = { at: Date.now(), ok: status === 200 || status === 201 };
  if (status === 429) { const e = new Error(json.error || 'KILN compute at capacity'); e.status = 429; e.code = 'KILN_CAPACITY'; throw e; }
  if (status !== 200 && status !== 201) { const e = new Error(json.error || `KILN invoke answered ${status}`); e.status = 502; e.code = 'KILN_ERROR'; throw e; }
  let view = json;
  // waitMs is capped at the plane's 300 s; a run at the ceiling can
  // still be mid-flight when the wait elapses. Poll the invocation
  // record (the plane's own door for this) until it is terminal or
  // the run's own deadline + grace passes — never fake a result.
  const invId = view.invocationId ?? view.id ?? null;
  const deadline = Date.now() + t + 90000;
  while (invId && !INVOKE_TERMINAL.has(view.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const polled = await kilnPlane('GET', `/v1/compute/invocations/${invId}`);
    if (polled.status === 200) view = polled.json;
  }
  if (invId && !INVOKE_TERMINAL.has(view.status)) {
    const e = new Error(`KILN invocation ${invId} did not reach a terminal state within its deadline`); e.status = 504; e.code = 'KILN_TIMEOUT'; throw e;
  }
  return view;
}
// Map (deep build): the plane's fan-out, driven to completion here.
// Each item is a full args object for the same code; the map record
// is polled until every item is terminal (or the deadline passes,
// in which case the partial truth is returned, never hidden).
async function kilnMap(code, items, memoryMB, network = false, timeoutMs = 60000) {
  const t = Math.max(100, Math.min(PLANE_MAX_TIMEOUT_MS, Math.floor(timeoutMs) || 60000));
  const { status, json } = await kilnPlane('POST', '/v1/compute/map', { name: 'coffer-compute', code, items, timeoutMs: t, memoryMB, ...(network ? { network: true } : {}) });
  if (status === 429) { const e = new Error(json.error || 'KILN compute at capacity'); e.status = 429; e.code = 'KILN_CAPACITY'; throw e; }
  if (status !== 200 && status !== 201) { const e = new Error(json.error || `KILN map answered ${status}`); e.status = 502; e.code = 'KILN_ERROR'; throw e; }
  const mapId = json.mapId;
  const deadline = Date.now() + t + 300000; // items run in waves of 8; the tail waits for slots
  let view = json;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const polled = await kilnPlane('GET', `/v1/compute/map/${mapId}`);
    if (polled.status === 200) view = polled.json;
    const results = view.results || [];
    if (results.length >= items.length && results.every((r) => INVOKE_TERMINAL.has(r.status))) break;
  }
  return { mapId, results: view.results || [], counts: view.counts ?? null };
}

// ---- service machines (deep build): plane apps as BVM instances ----
// The service env VALUES live only in this 0600 file (the
// project-keys.json discipline) — instances-meta.json carries the
// key NAMES. Redeploy on start needs the values; nothing else does.
const SERVICE_ENV_FILE = process.env.COFFER_COMPUTE_SERVICE_ENV_FILE || join(HERE, 'service-env.json');
function loadServiceEnv() {
  try { return JSON.parse(readFileSync(SERVICE_ENV_FILE, 'utf8')); } catch { return {}; }
}
function saveServiceEnv(db) {
  const tmp = `${SERVICE_ENV_FILE}.tmp`;
  writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  renameSync(tmp, SERVICE_ENV_FILE);
}
const isService = (inst) => inst.image === 'service';
// Runtime app-status cache: instanceView is synchronous, so a
// poller refreshes this map and the view reads it. The serve proxy
// (async) refreshes on demand before proxying.
const serviceStatus = new Map(); // id -> { app_status, ready, port, at }
async function refreshServiceStatus(inst) {
  if (!isService(inst) || !inst.service?.app_id) { serviceStatus.delete(inst.id); return null; }
  const { status, json } = await kilnPlane('GET', `/v1/compute/apps/${inst.service.app_id}`);
  if (status !== 200) { const v = { app_status: 'unknown', ready: false, port: inst.service.port, at: Date.now() }; serviceStatus.set(inst.id, v); return v; }
  const app = json.app || json;
  const v = { app_status: app.status ?? 'unknown', ready: !!app.ready, port: inst.service.port, at: Date.now() };
  serviceStatus.set(inst.id, v);
  return v;
}
function serviceView(inst) {
  const s = inst.service;
  const live = serviceStatus.get(inst.id);
  return {
    kind: 'service',
    trust: 'trusted code — the repo runs unsandboxed under the plane worker\'s supervision (KILN audit §4.3); only the machine\'s owner deploys one, from their own repo',
    repo: s.repo, command: s.command, args: s.args || [], env_keys: Object.keys(s.env || {}),
    port: s.port, app_id: s.app_id ?? null,
    app_status: s.app_id ? (live?.app_status ?? 'unknown') : 'undeployed',
    ready: s.app_id ? !!(live?.ready) : false,
    serves_at: `/v1/instances/${inst.id}/service`,
    calls: s.calls ?? 0,
  };
}
async function deployServiceApp(inst) {
  const s = inst.service;
  const envDb = loadServiceEnv();
  const { status, json } = await kilnPlane('POST', '/v1/compute/apps', {
    name: `bvm-${inst.id}`,
    repo: `http://127.0.0.1:18787/git/${s.repo}`,
    command: s.command, args: s.args || [],
    env: envDb[inst.id] || {},
    port: s.port,
  });
  if (status !== 200 && status !== 201) { const e = new Error(json.error || `KILN app deploy answered ${status}`); e.status = 502; e.code = 'KILN_ERROR'; throw e; }
  s.app_id = json.appId || json.app?.appId || null;
  if (!s.app_id) { const e = new Error('KILN app deploy answered without an appId'); e.status = 502; e.code = 'KILN_ERROR'; throw e; }
  return s.app_id;
}
async function undeployServiceApp(inst) {
  if (!inst.service?.app_id) return;
  const appId = inst.service.app_id;
  inst.service.app_id = null;
  serviceStatus.delete(inst.id);
  await kilnPlane('DELETE', `/v1/compute/apps/${appId}`).catch(() => {});
}

// ---- machine-to-machine call tokens (deep build) ----
// A run whose machine has peers set receives ONE token scoped to
// exactly those (instance, route) pairs. Only its SHA-256 is kept
// here; the token itself rides the run's args and dies with the
// run (TTL + use cap). Chained at mint on the caller's chain.
const CALL_TOKENS = new Map(); // sha256 -> { from, scope: Map key `${inst}|${route}`, expires_at, uses_left }
function mintCallToken(fromId, peers) {
  const token = `bvmcall_${randomBytes(24).toString('hex')}`;
  const scope = new Set();
  for (const p of peers) for (const r of (p.routes || [])) scope.add(`${p.instance}|${r}`);
  CALL_TOKENS.set(sha256hex(token), { from: fromId, scope, expires_at: Date.now() + 10 * 60000, uses_left: 64 });
  return token;
}
function resolveCallToken(given) {
  if (!given || !given.startsWith('bvmcall_')) return null;
  const rec = CALL_TOKENS.get(sha256hex(given));
  if (!rec) return null;
  if (rec.expires_at < Date.now() || rec.uses_left <= 0) { CALL_TOKENS.delete(sha256hex(given)); return null; }
  return rec;
}

// One state-journaled run: the workload receives the instance's
// persistent state as args.state; a returned {state} commits only on
// success (CAPSULA's stable-memory journal). Every run — manual or
// scheduled — extends the chain.
//
// Deep build (v1.6.0): the run also (a) executes under the size's
// real timeout (opts.timeoutMs may raise it up to the size ceiling,
// never past the plane max), (b) reads/writes the instance volume
// through the files protocol — opts.files names the files injected
// as args.files; a returned {files}/{files_b64} write set commits
// with the run, judged as a whole before any byte moves, (c)
// commits args/code/RESULT hashes on EVERY run (blind runs keep
// contents out of the chain exactly as before; the hashes were
// previously blind-only), (d) retains a replay spec for non-blind
// instances, and (e) when the machine has peers, mints a scoped
// call token and injects args.__bvm so the run can call peer
// machines' ingress routes through this door (network on for that
// run — the peer set IS the grant, chained here).
async function runInstance(inst, workload, args, code, detail = {}, opts = {}) {
  let src;
  if (workload === 'custom') {
    if (typeof code !== 'string' || !code) { const e = new Error('custom workload needs code'); e.status = 400; throw e; }
    src = code;
  } else if (WORKLOAD_SOURCES[workload]) {
    src = WORKLOAD_SOURCES[workload];
  } else {
    const e = new Error(`unknown workload "${workload}"`); e.status = 400; throw e;
  }
  const stateBefore = effectiveState(inst);
  // Files protocol — reads judged before the run starts.
  const filesRead = Array.isArray(opts.files) ? opts.files : [];
  const invokeArgs = { ...(args ?? {}), state: stateBefore };
  if (filesRead.length) {
    const bag = {};
    for (const name of filesRead) {
      if (!FILE_NAME_RE.test(name) || !(name in (inst.files || {}))) { const e = new Error(`volume file "${name}" is not on this machine`); e.status = 400; e.code = 'FILE_NOT_FOUND'; throw e; }
      bag[name] = readFileContent(inst, name);
    }
    invokeArgs.files = bag;
  }
  // Peers — the run's capability to call other machines here.
  const peers = Array.isArray(inst.peers) ? inst.peers : [];
  let network = !!opts.network;
  if (peers.length) {
    const token = mintCallToken(inst.id, peers);
    invokeArgs.__bvm = {
      door_url: `http://127.0.0.1:${PORT}`,
      call_token: token,
      calls: peers.flatMap((p) => (p.routes || []).map((r) => ({ instance: p.instance, route: r, method: 'POST', url: `http://127.0.0.1:${PORT}/v1/instances/${p.instance}/ingress/${r}`, header: 'authorization: Bearer <call_token>' }))),
    };
    network = true;
  }
  const timeoutMs = Math.min(SIZES[inst.size].timeout_ms, Math.max(1000, Math.floor(opts.timeoutMs ?? SIZES[inst.size].timeout_ms)));
  const view = await kilnInvoke(src, invokeArgs, SIZES[inst.size].invoke_mb, network, timeoutMs);
  if (view.error || (view.status && !['done', 'completed', 'success', 'succeeded'].includes(view.status))) {
    const e = new Error(view.error || `KILN invocation ended with status "${view.status}"`); e.status = 502; e.code = 'KILN_RUN_FAILED'; throw e;
  }
  const result = view.result ?? view.output ?? null;
  // Hashes on every run (deep build): the chain commits to what
  // ran (code_hash), what it was given (args_hash over the CALLER's
  // args — door-injected state/files/__bvm are not the caller's),
  // and what it produced (result_hash). Content-blind records
  // (§8 Step 3) keep their meaning: for a blind instance contents
  // never enter the chain; the hashes are how its owner verifies.
  const argsHash = sha256hex(canonJson(args ?? {}));
  const codeHash = sha256hex(src);
  const resultHash = sha256hex(canonJson(result ?? null));
  let stateCommitted = false;
  if (!isDaemon(inst) && isPlainObject(result) && isPlainObject(result.state)) {
    const candidate = JSON.stringify(result.state);
    if (candidate.length <= STATE_MAX_BYTES) { inst.state = result.state; stateCommitted = true; }
  }
  // Files protocol — writes judged as a whole, then committed with
  // the run. A bad write set applies NOTHING and is reported on the
  // run (files_error), never silently half-applied.
  let filesWritten = null;
  let filesError = null;
  if (!isDaemon(inst) && isPlainObject(result) && (isPlainObject(result.files) || isPlainObject(result.files_b64))) {
    const writes = [];
    for (const [name, content] of Object.entries(result.files || {})) writes.push({ name, content, encoding: 'utf8' });
    for (const [name, content] of Object.entries(result.files_b64 || {})) writes.push({ name, content, encoding: 'base64' });
    try {
      const projected = { ...(inst.files || {}) };
      for (const w of writes) {
        if (!FILE_NAME_RE.test(w.name)) throw new Error(`bad file name "${w.name}"`);
        if (w.content !== null && typeof w.content !== 'string') throw new Error(`file "${w.name}" content must be a string or null`);
        if (w.content === null) { delete projected[w.name]; continue; }
        const bytes = w.encoding === 'base64' ? Buffer.from(w.content, 'base64').length : Buffer.byteLength(w.content, 'utf8');
        if (bytes > FILE_MAX_BYTES) throw new Error(`file "${w.name}" is ${bytes} bytes — the per-file cap is ${FILE_MAX_BYTES}`);
        projected[w.name] = { bytes };
      }
      const names = Object.keys(projected);
      const total = names.reduce((s, n) => s + (projected[n].bytes || 0), 0);
      if (names.length > FILES_MAX_COUNT) throw new Error(`volume would hold ${names.length} files — the cap is ${FILES_MAX_COUNT}`);
      if (total > FILES_MAX_TOTAL_BYTES) throw new Error(`volume would hold ${total} bytes — the cap is ${FILES_MAX_TOTAL_BYTES}`);
      filesWritten = {};
      for (const w of writes) {
        if (w.content === null) { deleteFileContent(inst, w.name); filesWritten[w.name] = null; }
        else { const rec = writeFileContent(inst, w.name, w.content, w.encoding); filesWritten[w.name] = rec.sha256; }
      }
    } catch (e) { filesError = String(e.message || e).slice(0, 200); filesWritten = null; }
  }
  const head = chainAppend(inst, 'run', {
    workload,
    kiln_invocation: view.invocationId ?? view.id ?? null,
    state_hash: stateHashOf(effectiveState(inst)),
    args_hash: argsHash, code_hash: codeHash, result_hash: resultHash,
    ...(stateCommitted ? { state_committed: true } : {}),
    ...(inst.blind ? { blind: true } : {}),
    ...(filesRead.length ? { files_read: filesRead } : {}),
    ...(filesWritten ? { files_written: filesWritten } : {}),
    ...(filesError ? { files_error: filesError } : {}),
    ...(peers.length ? { peers: peers.map((p) => p.instance) } : {}),
    ...detail,
  });
  if (!inst.blind) {
    const seq = inst.chain.length - 1;
    saveRunSpec(inst.id, seq, { workload, code: workload === 'custom' ? src : undefined, builtin: workload !== 'custom' ? workload : undefined, args: args ?? {}, state_before: stateBefore, network, timeout_ms: timeoutMs, files_read: filesRead });
  }
  persist();
  const metrics = view.metrics ?? (view.wallMs !== undefined ? { wall_ms: view.wallMs } : null);
  const wallMs = typeof metrics?.wall_ms === 'number' ? metrics.wall_ms : typeof metrics?.wallMs === 'number' ? metrics.wallMs : null;
  recordUsage(inst, {
    kind: detail.ingress ? 'ingress_serve' : detail.trigger ? 'trigger_run' : detail.scheduled ? 'scheduled_run' : 'run',
    workload, units: 1,
    wall_ms: wallMs,
    cpu_ms: typeof metrics?.cpuMs === 'number' ? metrics.cpuMs : null,
    peak_rss_bytes: typeof metrics?.peakRssBytes === 'number' ? metrics.peakRssBytes : null,
    gb_seconds: wallMs !== null ? Math.round((SIZES[inst.size].invoke_mb / 1024) * (wallMs / 1000) * 1000) / 1000 : null,
    ...(detail.ingress ? { ingress: detail.ingress } : {}),
    ...(detail.via ? { via: detail.via } : {}),
  });
  return { result, metrics, kiln_invocation: view.invocationId ?? view.id ?? null, chain_hash: head, status: view.status ?? 'completed', state: effectiveState(inst), state_hash: stateHashOf(effectiveState(inst)), version: inst.version, args_hash: argsHash, code_hash: codeHash, result_hash: resultHash, ...(filesWritten ? { files_written: filesWritten } : {}), ...(filesError ? { files_error: filesError } : {}) };
}

// ---- async runs (deep build) ----
// A long run should not hold an HTTP response hostage: submit
// returns a run_id at once; the run executes through the same
// runInstance path (same journaling, same chain), and the record
// is readable at /runs/:run_id. run_started is chained at submit
// and the run (or run_failed) entry completes the record — if the
// door dies mid-run, the chain shows a started run with no
// completion, which is the truth. Records are runtime-only; the
// chain is the durable record. One async run per machine at a
// time (a second submit is refused, not queued silently).
const ASYNC_RUNS = new Map();
const asyncInFlight = new Set();
function startAsyncRun(inst, workload, args, code, opts = {}) {
  if (asyncInFlight.has(inst.id)) { const e = new Error(`machine ${inst.id} already has an async run in flight — poll it or run synchronously`); e.status = 409; e.code = 'RUN_IN_FLIGHT'; throw e; }
  const run_id = `run_${randomBytes(6).toString('hex')}`;
  const rec = { run_id, instance: inst.id, workload, status: 'running', started_at: Date.now(), finished_at: null, result: null, error: null, chain_hash: null, kiln_invocation: null };
  ASYNC_RUNS.set(run_id, rec);
  asyncInFlight.add(inst.id);
  chainAppend(inst, 'run_started', { run_id, workload, async: true });
  persist();
  (async () => {
    try {
      const out = await runInstance(inst, workload, args, code, { async: true, run_id }, opts);
      rec.status = 'done'; rec.result = out.result; rec.chain_hash = out.chain_hash; rec.kiln_invocation = out.kiln_invocation; rec.state_hash = out.state_hash;
    } catch (e) {
      rec.status = 'failed'; rec.error = String(e?.message ?? e).slice(0, 300);
      try { chainAppend(inst, 'run_failed', { run_id, async: true, workload, error: rec.error }); persist(); } catch { /* chain write failed — the record still tells the truth */ }
    } finally { rec.finished_at = Date.now(); asyncInFlight.delete(inst.id); }
  })();
  return rec;
}

// ---- chain triggers (deep build) ----
// The door polls real chains itself (plain fetch from the door
// process reaches the public RPCs — probed) and fires journaled
// runs with live chain data as args. In-sandbox egress does NOT
// work on this iron (the sandbox env is scrubbed and the cell's
// egress intercept breaks direct TLS from inside — probed), so
// chain awareness lives here at the door, by design, and reaches
// workloads as data. Watermarks advance only on a successful read
// (+ a successful run); a failed tick is chained, never silent.
async function chainRpc(chain, method, params) {
  const res = await fetch(CHAIN_RPCS[chain], {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (j.error) throw new Error(`chain RPC ${method} on ${chain}: ${j.error.message || 'error'}`);
  return j.result;
}
async function chainHead(chain) {
  if (chain === 'solana') return Number(await chainRpc(chain, 'getSlot', []));
  return parseInt(await chainRpc(chain, 'eth_blockNumber', []), 16);
}
async function chainAddressSignal(chain, address) {
  if (chain === 'solana') {
    const sigs = await chainRpc(chain, 'getSignaturesForAddress', [address, { limit: 1 }]);
    return Array.isArray(sigs) && sigs.length ? sigs[0].signature : 'none';
  }
  return parseInt(await chainRpc(chain, 'eth_getTransactionCount', [address, 'latest']), 16);
}
const triggerBusy = new Set();
async function triggerTick() {
  for (const inst of Object.values(DB.instances)) {
    const tr = inst.trigger;
    if (!tr || inst.status !== 'running' || triggerBusy.has(inst.id)) continue;
    triggerBusy.add(inst.id);
    try {
      if (tr.mode === 'blocks') {
        const head = await chainHead(tr.chain);
        if (typeof tr.last_block !== 'number') { tr.last_block = head; persist(); continue; }
        if (head - tr.last_block >= (tr.every_blocks || 1)) {
          const prevBlock = tr.last_block;
          await runInstance(inst, tr.workload, { ...(tr.args ?? {}), chain: { chain: tr.chain, block: head, prev_block: prevBlock, blocks: head - prevBlock } }, tr.code ?? null, { trigger: 'blocks', chain: tr.chain, block: head });
          tr.last_block = head; tr.fires = (tr.fires || 0) + 1;
          chainAppend(inst, 'trigger_fired', { chain: tr.chain, mode: 'blocks', block: head, prev_block: prevBlock });
          persist();
        }
      } else if (tr.mode === 'address') {
        const sig = await chainAddressSignal(tr.chain, tr.address);
        if (tr.last_signal === null || tr.last_signal === undefined) { tr.last_signal = sig; persist(); continue; }
        if (sig !== tr.last_signal) {
          const prevSignal = tr.last_signal;
          await runInstance(inst, tr.workload, { ...(tr.args ?? {}), chain: { chain: tr.chain, address: tr.address, signal: sig, prev_signal: prevSignal } }, tr.code ?? null, { trigger: 'address', chain: tr.chain, address: tr.address });
          tr.last_signal = sig; tr.fires = (tr.fires || 0) + 1;
          chainAppend(inst, 'trigger_fired', { chain: tr.chain, mode: 'address', address: tr.address, signal: String(sig).slice(0, 44) });
          persist();
        }
      }
    } catch (e) {
      try { chainAppend(inst, 'run_failed', { trigger: tr.mode, chain: tr.chain, error: String(e?.message ?? e).slice(0, 200) }); persist(); } catch { /* the ticker never dies on one machine */ }
    } finally { triggerBusy.delete(inst.id); }
  }
}

function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}
const httpErr = (status, message, code) => { const e = new Error(message); e.status = status; if (code) e.code = code; return e; };

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://door');
  const parts = url.pathname.split('/').filter(Boolean);
  if (req.method === 'GET' && url.pathname === '/health') {
    return send(res, 200, { ok: true, service: 'coffer-compute-door', version: DOOR_VERSION, executor: 'kiln-compute-plane' });
  }
  const auth = req.headers.authorization || '';
  const given = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  // Principal resolution: the fleet operator key, or a per-project
  // key (§8 Step 2). A project principal is scoped at this door to
  // its own account's machines — refused here, not merely invisible
  // in a project ledger.
  let principal = null;
  if (given && given.length === DOOR_KEY.length && timingSafeEqual(Buffer.from(given), Buffer.from(DOOR_KEY))) {
    principal = { kind: 'operator', account: null, key_id: null };
  } else if (given) {
    const h = sha256hex(given);
    for (const [kid, rec] of Object.entries(KEYDB.keys)) {
      if (!rec.revoked && rec.hash.length === h.length && timingSafeEqual(Buffer.from(rec.hash), Buffer.from(h))) {
        principal = { kind: 'project', account: rec.account, key_id: kid };
        break;
      }
    }
  }
  // Third principal kind (deep build): a machine-to-machine call
  // token, minted for one run of one machine and scoped to named
  // (instance, route) pairs. It is NOT an account credential: the
  // guards below fence it to the ingress-serve route alone.
  if (!principal && given) {
    const callRec = resolveCallToken(given);
    if (callRec) principal = { kind: 'call', account: null, key_id: null, call: callRec };
  }
  // Public ingress (v1.7.0): the ONE unauthenticated shape at this
  // door. A grant the machine's owner explicitly created with
  // public:true serves its route without a credential — the grant
  // is the owner's chained, revocable act, judged here at the door
  // itself (never by a proxy's promise). The fence is exact: POST,
  // the ingress-serve path shape, the machine running, the named
  // route's grant carrying public === true. Everything else
  // unauthenticated still dies at the 401 below.
  if (!principal && req.method === 'POST' && parts.length === 5 && parts[0] === 'v1' && parts[1] === 'instances' && parts[3] === 'ingress') {
    const pinst = DB.instances[parts[2]];
    const pgrant = pinst && pinst.status === 'running' ? (pinst.ingress || []).find((g) => g.route === parts[4]) : null;
    if (pgrant && pgrant.public === true) principal = { kind: 'public', account: null, key_id: null };
  }
  if (!principal) {
    return send(res, 401, { error: 'unauthorized' });
  }
  if (principal.kind === 'call' && !(parts[0] === 'v1' && parts[1] === 'instances')) {
    return send(res, 403, { error: 'a machine call token serves peer ingress routes and nothing else', code: 'CALL_SCOPE' });
  }
  let body = {};
  if (req.method !== 'GET' && req.method !== 'DELETE') {
    const raw = await new Promise((resolve) => { let d = ''; req.on('data', (c) => { d += c; }); req.on('end', () => resolve(d)); });
    try { body = raw ? JSON.parse(raw) : {}; } catch { return send(res, 400, { error: 'body must be JSON' }); }
  }
  try {
    // ---- per-project key management (operator only) ----
    if (parts[0] === 'v1' && parts[1] === 'keys') {
      if (principal.kind !== 'operator') return send(res, 403, { error: 'project keys are issued and revoked by the fleet operator', code: 'OPERATOR_ONLY' });
      if (req.method === 'POST' && parts.length === 2) {
        const account = typeof body.account === 'string' ? body.account.trim() : '';
        if (!account) return send(res, 400, { error: 'account is required — a project key is bound to exactly one account stamp' });
        const key_id = `pk_${randomBytes(4).toString('hex')}`;
        const secret = `vmk_${randomBytes(24).toString('hex')}`;
        KEYDB.keys[key_id] = { account, hash: sha256hex(secret), created_at: Date.now(), revoked: false };
        saveKeys(KEYDB);
        return send(res, 201, { key_id, account, key: secret, note: 'shown once — the door stores only its SHA-256; keep the secret in the project environment and name its env var as keyEnv in kiln.services.json' });
      }
      if (req.method === 'GET' && parts.length === 2) {
        return send(res, 200, { keys: Object.entries(KEYDB.keys).map(([key_id, r]) => ({ key_id, account: r.account, created_at: r.created_at, revoked: !!r.revoked })) });
      }
      if (req.method === 'DELETE' && parts.length === 3) {
        const rec = KEYDB.keys[parts[2]];
        if (!rec) return send(res, 404, { error: 'no such key' });
        rec.revoked = true;
        saveKeys(KEYDB);
        return send(res, 200, { revoked: parts[2], account: rec.account });
      }
      return send(res, 404, { error: 'not found' });
    }
    // Capacity read (§8 Step 8): envelope + daemon + plane
    // telemetry — everything the placement router needs, already
    // computed by the door. Any valid principal may read it.
    if (req.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'capacity') {
      const all = Object.values(DB.instances);
      const live = all.filter((i) => i.status !== 'destroyed');
      return send(res, 200, {
        host: 'iron-01',
        door_version: DOOR_VERSION,
        envelope: {
          instances_live: live.length,
          instances_max: ENVELOPE.max_instances,
          ram_reserved_mb: live.reduce((s, i) => s + (SIZES[i.size]?.ram_mb ?? 0), 0),
          ram_max_mb: ENVELOPE.max_reserved_ram_mb,
        },
        daemons: { resident: residentCount(), max: MAX_RESIDENT_DAEMONS, per_account_quota: DAEMON_QUOTA_PER_ACCOUNT },
        accounts: new Set(all.map((i) => i.account).filter(Boolean)).size,
        sizes: Object.fromEntries(Object.entries(SIZES).map(([k, v]) => [k, { ram_mb: v.ram_mb, invoke_mb: v.invoke_mb, timeout_ms: v.timeout_ms }])),
        plane: { url: SWARM_URL, last_invoke_at: lastInvoke.at, last_invoke_ok: lastInvoke.ok },
      });
    }
    // Usage metering read (v1.7.0): per-account records over the
    // metering ledger + the instance store. A project key reads
    // exactly its own account (asking for another is refused, not
    // silently narrowed); the operator reads one account or the
    // fleet grouped by account. Metering only — the billing block
    // carries live_charging:false and amount_due:0 by construction.
    if (req.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'usage') {
      let account = url.searchParams.get('account');
      if (principal.kind === 'project') {
        if (account && account !== principal.account) {
          return send(res, 403, { error: `this project key is bound to account "${principal.account}" — it cannot read usage for "${account}"`, code: 'ACCOUNT_MISMATCH' });
        }
        account = principal.account;
      }
      if (principal.kind === 'call' || principal.kind === 'public') {
        return send(res, 403, { error: 'usage is an account read', code: 'CALL_SCOPE' });
      }
      const monthParam = url.searchParams.get('month');
      let from, to;
      if (monthParam) {
        const mm = /^(\d{4})-(\d{2})$/.exec(monthParam);
        if (!mm) return send(res, 400, { error: 'month must be YYYY-MM', code: 'BAD_MONTH' });
        from = Date.UTC(Number(mm[1]), Number(mm[2]) - 1, 1);
        to = Date.UTC(Number(mm[1]), Number(mm[2]), 1);
      } else {
        const n = new Date();
        from = Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1);
        to = Date.UTC(n.getUTCFullYear(), n.getUTCMonth() + 1, 1);
      }
      const bucketMs = url.searchParams.get('series') === 'hour' ? 3600000 : 86400000;
      if (account) return send(res, 200, summarizeUsage(account, from, to, bucketMs));
      const accounts = [...new Set(Object.values(DB.instances).map((i) => i.account).filter(Boolean))].sort();
      return send(res, 200, {
        period: { from, to, month: new Date(from).toISOString().slice(0, 7) },
        accounts: accounts.map((a) => summarizeUsage(a, from, to, bucketMs, false)),
        billing_model: BILLING_MODEL,
      });
    }
    if (req.method === 'POST' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'instances') {
      const { id, name, size, image, region } = body;
      // A project key creates only for its own account (§8 Step 2).
      if (principal.kind === 'project' && body.account && body.account !== principal.account) {
        return send(res, 403, { error: `this project key is bound to account "${principal.account}" — it cannot create machines for "${body.account}"`, code: 'ACCOUNT_MISMATCH' });
      }
      const account = principal.kind === 'project' ? principal.account : body.account;
      if (!id || !SIZES[size]) return send(res, 400, { error: 'id and a valid size are required' });
      if (!/^[A-Za-z0-9_-]+$/.test(id)) return send(res, 400, { error: 'id carries characters this door cannot use as a directory name' });
      if (DB.instances[id]) return send(res, 409, { error: 'instance already registered' });
      const live = Object.values(DB.instances).filter((i) => i.status !== 'destroyed');
      const reserved = live.reduce((sum, i) => sum + (SIZES[i.size]?.ram_mb ?? 0), 0);
      if (live.length >= ENVELOPE.max_instances || reserved + SIZES[size].ram_mb > ENVELOPE.max_reserved_ram_mb) {
        return send(res, 409, { error: `virtual-core admission refused: envelope is ${ENVELOPE.max_instances} instances / ${ENVELOPE.max_reserved_ram_mb} MB reserved on iron-01; ${live.length} instances already reserve ${reserved} MB` });
      }
      // Purpose profiles (ARCHITECTURE.md §6.1): validated here,
      // judged before any state change (the CAPSULA verdict rule).
      const profile = body.profile ?? null;
      if (profile !== null && !PROFILES[profile]) {
        return send(res, 400, { error: `unknown profile "${profile}" — one of ${Object.keys(PROFILES).join(', ')}`, code: 'BAD_PROFILE' });
      }
      let envelope = null;
      if (profile && PROFILES[profile].envelope_required) {
        const e = body.envelope;
        if (!isPlainObject(e) || !(Number(e.size_cap) >= 0) || !(Number(e.exposure_cap) >= 0) || !(Number(e.day_loss_stop) >= 0)) {
          return send(res, 400, { error: 'profile "trader" requires an envelope {size_cap, exposure_cap, day_loss_stop} (numbers >= 0) — the brain judges against it; no envelope, no trader', code: 'ENVELOPE_REQUIRED' });
        }
        envelope = { size_cap: Number(e.size_cap), exposure_cap: Number(e.exposure_cap), day_loss_stop: Number(e.day_loss_stop) };
      }
      // Service machines (deep build): image "service" deploys a
      // forge repo through the plane's apps primitive — a standing
      // supervised process with a port. Judged fully here, deployed
      // after registration, undeployed again if the deploy fails.
      let serviceCfg = null;
      if (image === 'service') {
        if (profile) return send(res, 400, { error: 'a service machine takes no profile — it is a standing process, not a shaped workload', code: 'BAD_SERVICE' });
        if (body.schedule) return send(res, 400, { error: 'a service machine is a standing process — it takes no schedule', code: 'BAD_SERVICE' });
        const s = body.service;
        if (!isPlainObject(s) || typeof s.repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s.repo) || typeof s.command !== 'string' || !s.command) {
          return send(res, 400, { error: 'image "service" requires service {repo: "owner/name", command, args?, env?} — the repo must exist on the forge', code: 'BAD_SERVICE' });
        }
        if (s.args !== undefined && !Array.isArray(s.args)) return send(res, 400, { error: 'service.args must be an array', code: 'BAD_SERVICE' });
        if (s.env !== undefined && !isPlainObject(s.env)) return send(res, 400, { error: 'service.env must be an object of string values', code: 'BAD_SERVICE' });
        const usedPorts = new Set(Object.values(DB.instances).filter((i) => i.service).map((i) => i.service.port));
        let port = SERVICE_PORT_BASE;
        while (usedPorts.has(port)) port++;
        if (port > SERVICE_PORT_MAX) return send(res, 409, { error: `service admission refused: no door ports left in ${SERVICE_PORT_BASE}–${SERVICE_PORT_MAX} on iron-01` });
        serviceCfg = { repo: s.repo, command: s.command, args: (s.args || []).map(String), env: Object.fromEntries(Object.keys(s.env || {}).map((k) => [k, true])), port, app_id: null, calls: 0 };
      }
      let scheduleSpec = null;
      if (body.schedule !== undefined && body.schedule !== null) {
        if (image === 'daemon-node') return send(res, 400, { error: 'a daemon instance already runs its own heartbeat loop — it takes no schedule', code: 'DAEMON_NO_SCHEDULE' });
        const every = Math.floor(Number(body.schedule.every_seconds));
        if (!Number.isFinite(every) || every < SCHEDULE_MIN_SECONDS || every > SCHEDULE_MAX_SECONDS) {
          return send(res, 400, { error: `schedule.every_seconds must be between ${SCHEDULE_MIN_SECONDS} and ${SCHEDULE_MAX_SECONDS}`, code: 'BAD_SCHEDULE' });
        }
        const workload = body.schedule.workload || 'matrix-kernel';
        if (workload !== 'custom' && !WORKLOAD_SOURCES[workload]) return send(res, 400, { error: `unknown workload "${workload}"` });
        if (workload === 'custom' && (typeof body.schedule.code !== 'string' || !body.schedule.code)) return send(res, 400, { error: 'custom workload needs code' });
        scheduleSpec = { every_seconds: every, workload, args: body.schedule.args ?? {}, code: workload === 'custom' ? body.schedule.code : null };
      }
      if (profile && PROFILES[profile].schedule_required && image !== 'daemon-node' && !scheduleSpec) {
        return send(res, 400, { error: `profile "${profile}" requires a schedule at create — a daemon that never ticks is a file, not a daemon`, code: 'SCHEDULE_REQUIRED' });
      }
      let daemonCfg = null;
      if (image === 'daemon-node') {
        // Per-project daemon quota (§8 Step 9, §5.3): the
        // project's own cap is checked BEFORE the fleet cap.
        const accountDaemons = Object.values(DB.instances).filter((i) => i.status !== 'destroyed' && isDaemon(i) && i.account === account).length;
        if (accountDaemons >= DAEMON_QUOTA_PER_ACCOUNT) {
          return send(res, 429, { error: `daemon quota: account "${account}" already holds ${accountDaemons} daemon instances (cap ${DAEMON_QUOTA_PER_ACCOUNT} per account) — destroy one and retry`, code: 'QUOTA_DAEMONS' });
        }
        if (residentCount() >= MAX_RESIDENT_DAEMONS) {
          return send(res, 409, { error: `resident daemon admission refused: at most ${MAX_RESIDENT_DAEMONS} daemon processes run on iron-01 at once; stop or destroy one and retry` });
        }
        const interval = Math.floor(Number(body.daemon?.interval_ms ?? 5000));
        daemonCfg = {
          interval_ms: Math.max(1000, Math.min(60000, Number.isFinite(interval) ? interval : 5000)),
          label: String(body.daemon?.label ?? '').slice(0, 120),
          policy: isPlainObject(body.daemon?.policy) ? body.daemon.policy : null,
        };
      }
      // Content-blind records (§8 Step 3): default ON for the
      // trader and chain-infra profiles; explicit body.blind wins.
      const blind = body.blind !== undefined ? !!body.blind : (profile === 'trader' || profile === 'chain-infra');
      const inst = {
        id, name, size, image, region, account,
        profile, envelope, blind,
        status: 'running', created_at: Date.now(),
        state: {}, version: 1, schedule: scheduleSpec, daemon: daemonCfg, daemon_restarts: 0,
        ingress: [],
        trigger: null, peers: [], files: {}, snapshots: {}, service: serviceCfg,
        chain: [],
      };
      const head = chainAppend(inst, 'created', { name, size, image, region, ...(profile ? { profile } : {}), ...(envelope ? { envelope } : {}), ...(blind ? { blind: true } : {}), ...(serviceCfg ? { service: { repo: serviceCfg.repo, port: serviceCfg.port } } : {}) });
      inst.version = 1; // genesis: version counts from 1 at install (CAPSULA §1.3)
      DB.instances[id] = inst;
      if (daemonCfg) spawnDaemon(inst, 'create');
      if (scheduleSpec) { chainAppend(inst, 'scheduled', { every_seconds: scheduleSpec.every_seconds, workload: scheduleSpec.workload, at_create: true }); armSchedule(inst); }
      if (serviceCfg) {
        // Env values to the 0600 store first (deploy reads them),
        // then the deploy itself; a failed deploy unregisters the
        // machine — no half-born service machines.
        const envDb = loadServiceEnv();
        envDb[id] = Object.fromEntries(Object.entries(body.service?.env || {}).map(([k, v]) => [k, String(v)]));
        saveServiceEnv(envDb);
        try {
          await deployServiceApp(inst);
        } catch (e) {
          delete DB.instances[id];
          const d = loadServiceEnv(); delete d[id]; saveServiceEnv(d);
          throw e;
        }
        chainAppend(inst, 'service_deployed', { repo: serviceCfg.repo, port: serviceCfg.port, app_id: inst.service.app_id });
        await refreshServiceStatus(inst).catch(() => {});
      }
      persist();
      return send(res, 201, { instance: instanceView(inst), chain_head: head });
    }
    const m = parts.length >= 3 && parts[0] === 'v1' && parts[1] === 'instances' ? parts[2] : null;
    if (m) {
      const inst = DB.instances[m];
      if (!inst) return send(res, 404, { error: 'instance not registered at this door' });
      // Per-project scoping at the door (§8 Step 2): a project key
      // acting on another account's machine is refused here.
      if (principal.kind === 'project' && inst.account !== principal.account) {
        return send(res, 403, { error: `machine ${m} is not one of ${principal.account}'s machines — refused at the door`, code: 'NOT_OWN_MACHINE' });
      }
      // Call tokens (deep build) may do exactly one thing: serve a
      // peer's ingress route that is inside their scope. Everything
      // else on this machine is refused for them here.
      if (principal.kind === 'call' && !(parts.length === 5 && parts[3] === 'ingress' && req.method === 'POST')) {
        return send(res, 403, { error: 'a machine call token serves peer ingress routes and nothing else', code: 'CALL_SCOPE' });
      }
      const sub = parts.length === 4 ? parts[3] : null;
      const sub5 = parts.length === 5 ? parts[3] : null; // ingress serve/revoke live one level deeper (§8 Step 10)

      if (req.method === 'GET' && parts.length === 3) {
        return send(res, 200, { instance: instanceView(inst) });
      }
      if (req.method === 'GET' && sub === 'chain') {
        return send(res, 200, { instance: m, chain: inst.chain });
      }
      if (req.method === 'GET' && sub === 'state') {
        const st = effectiveState(inst);
        return send(res, 200, { instance: m, state: st, state_hash: stateHashOf(st), version: inst.version });
      }
      if (req.method === 'GET' && sub === 'logs') {
        const want = Math.max(1, Math.min(500, Math.floor(Number(url.searchParams.get('lines') ?? 100)) || 100));
        if (isService(inst)) {
          if (!inst.service.app_id) return send(res, 200, { instance: m, source: 'service-app-log', lines: [] });
          const { status, json } = await kilnPlane('GET', `/v1/compute/apps/${inst.service.app_id}/logs?tail=${want}`);
          if (status !== 200) throw httpErr(502, json.error || `KILN app logs answered ${status}`, 'KILN_ERROR');
          const text = typeof json.log === 'string' ? json.log : '';
          return send(res, 200, { instance: m, source: 'service-app-log', lines: text.split('\n').filter(Boolean).slice(-want) });
        }
        if (isDaemon(inst)) {
          let lines = [];
          try { lines = readFileSync(daemonLogPath(inst.id), 'utf8').split('\n').filter(Boolean); } catch { /* no log yet */ }
          return send(res, 200, { instance: m, source: 'daemon-log', lines: lines.slice(-want) });
        }
        const lines = inst.chain.slice(-want).map((e) => `${new Date(e.at).toISOString()} ${e.kind} seq=${e.seq} hash=${e.hash.slice(0, 12)}`);
        return send(res, 200, { instance: m, source: 'chain-events', lines });
      }
      if (req.method === 'DELETE' && parts.length === 3) {
        disarmSchedule(inst.id);
        if (isDaemon(inst)) await stopDaemonProcess(inst);
        if (isService(inst)) { await undeployServiceApp(inst); const d = loadServiceEnv(); delete d[inst.id]; saveServiceEnv(d); }
        inst.status = 'destroyed';
        inst.schedule = null;
        inst.trigger = null;
        const head = chainAppend(inst, 'destroyed', { state_hash: stateHashOf(effectiveState(inst)) });
        persist();
        return send(res, 200, { destroyed: m, chain_head: head });
      }
      if (req.method === 'POST' && sub === 'stop') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (inst.status === 'stopped') throw httpErr(409, 'instance is already stopped', 'ALREADY_STOPPED');
        disarmSchedule(inst.id);
        if (isDaemon(inst)) await stopDaemonProcess(inst);
        if (isService(inst)) await undeployServiceApp(inst); // apps have no stop — undeploy IS the stop; start redeploys
        inst.status = 'stopped';
        const st = effectiveState(inst);
        const head = chainAppend(inst, 'stopped', { beats: isDaemon(inst) ? (st.beats ?? null) : undefined, state_hash: stateHashOf(st) });
        persist();
        return send(res, 200, { instance: instanceView(inst), chain_head: head });
      }
      if (req.method === 'POST' && sub === 'start') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (inst.status === 'running' && (!isDaemon(inst) || daemonAlive(inst))) throw httpErr(409, 'instance is already running', 'ALREADY_RUNNING');
        if (isDaemon(inst) && residentCount() >= MAX_RESIDENT_DAEMONS && !daemonAlive(inst)) {
          throw httpErr(409, `resident daemon admission refused: at most ${MAX_RESIDENT_DAEMONS} daemon processes run on iron-01 at once`, 'COMPUTE_CAPACITY');
        }
        inst.status = 'running';
        inst.daemon_restarts = 0;
        if (isDaemon(inst) && !daemonAlive(inst)) spawnDaemon(inst, 'start');
        if (isService(inst) && !inst.service.app_id) { await deployServiceApp(inst); chainAppend(inst, 'service_deployed', { repo: inst.service.repo, port: inst.service.port, app_id: inst.service.app_id, reason: 'start' }); await refreshServiceStatus(inst).catch(() => {}); }
        const head = chainAppend(inst, 'started', { state_hash: stateHashOf(effectiveState(inst)) });
        if (inst.schedule) inst.schedule.next_due_at = undefined; // fresh arm: silence while stopped is not a miss (§8 Step 9)
        armSchedule(inst);
        persist();
        return send(res, 200, { instance: instanceView(inst), chain_head: head });
      }
      if (req.method === 'POST' && sub === 'restart') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        const before = stateHashOf(effectiveState(inst));
        if (isDaemon(inst)) await stopDaemonProcess(inst);
        if (isService(inst)) { await undeployServiceApp(inst); await deployServiceApp(inst); chainAppend(inst, 'service_deployed', { repo: inst.service.repo, port: inst.service.port, app_id: inst.service.app_id, reason: 'restart' }); await refreshServiceStatus(inst).catch(() => {}); }
        inst.status = 'running';
        inst.daemon_restarts = 0; // a deliberate restart resets the crash budget
        if (isDaemon(inst)) spawnDaemon(inst, 'restart');
        const after = stateHashOf(effectiveState(inst));
        const head = chainAppend(inst, 'restarted', { state_hash_before: before, state_hash_after: after, state_preserved: before === after });
        if (inst.schedule) inst.schedule.next_due_at = undefined; // fresh arm on a deliberate restart (§8 Step 9)
        armSchedule(inst);
        persist();
        return send(res, 200, { instance: instanceView(inst), chain_head: head });
      }
      if (req.method === 'POST' && sub === 'schedule') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (isDaemon(inst)) throw httpErr(400, 'a daemon instance already runs its own heartbeat loop — it takes no schedule; read its beats via the instance view and its log via /logs', 'DAEMON_NO_SCHEDULE');
        const every = Math.floor(Number(body.every_seconds));
        if (!Number.isFinite(every) || every < SCHEDULE_MIN_SECONDS || every > SCHEDULE_MAX_SECONDS) {
          throw httpErr(400, `every_seconds must be between ${SCHEDULE_MIN_SECONDS} and ${SCHEDULE_MAX_SECONDS}`, 'BAD_SCHEDULE');
        }
        const workload = body.workload || 'matrix-kernel';
        if (workload !== 'custom' && !WORKLOAD_SOURCES[workload]) throw httpErr(400, `unknown workload "${workload}"`);
        if (workload === 'custom' && (typeof body.code !== 'string' || !body.code)) throw httpErr(400, 'custom workload needs code');
        inst.schedule = { every_seconds: every, workload, args: body.args ?? {}, code: workload === 'custom' ? body.code : null };
        const head = chainAppend(inst, 'scheduled', { every_seconds: every, workload });
        persist();
        armSchedule(inst);
        return send(res, 200, { instance: instanceView(inst), chain_head: head });
      }
      if (req.method === 'DELETE' && sub === 'schedule') {
        if (!inst.schedule) throw httpErr(409, 'instance has no schedule to clear', 'NO_SCHEDULE');
        disarmSchedule(inst.id);
        inst.schedule = null;
        const head = chainAppend(inst, 'unscheduled', {});
        persist();
        return send(res, 200, { instance: instanceView(inst), chain_head: head });
      }
      if (req.method === 'POST' && sub === 'run') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (inst.status !== 'running') throw httpErr(409, `instance is ${inst.status} — start it before running`, 'INSTANCE_STOPPED');
        if (isService(inst)) throw httpErr(400, 'a service machine is a standing process — call it through its serve door (POST /service/<path>), not /run', 'SERVICE_NOT_RUNNABLE');
        const runOpts = { files: Array.isArray(body.files) ? body.files : [], network: body.network === true, timeoutMs: body.timeout_ms !== undefined ? Number(body.timeout_ms) : undefined };
        if (body.async === true) {
          const rec = startAsyncRun(inst, body.workload || 'matrix-kernel', body.args ?? {}, body.code ?? null, runOpts);
          return send(res, 202, { run_id: rec.run_id, instance: m, status: 'running', poll: `/v1/instances/${m}/runs/${rec.run_id}` });
        }
        const out = await runInstance(inst, body.workload || 'matrix-kernel', body.args ?? {}, body.code ?? null, runOpts.network ? { network: true } : {}, runOpts);
        return send(res, 200, out);
      }
      // Async run records (deep build): runtime truth over the
      // chain's durable record (run_started → run / run_failed).
      if (req.method === 'GET' && sub === 'runs' && parts.length === 4) {
        const list = [...ASYNC_RUNS.values()].filter((r) => r.instance === m).map((r) => ({ run_id: r.run_id, workload: r.workload, status: r.status, started_at: r.started_at, finished_at: r.finished_at }));
        return send(res, 200, { instance: m, runs: list });
      }
      if (req.method === 'GET' && sub5 === 'runs' && parts.length === 5) {
        const rec = ASYNC_RUNS.get(parts[4]);
        if (!rec || rec.instance !== m) throw httpErr(404, 'no such async run record at this door (records are runtime-only; the chain carries the durable record)', 'NO_RUN');
        return send(res, 200, { ...rec });
      }
      // The transcript (deep build): the machine's whole chain as a
      // portable evidence bundle — the entries, the head, and the
      // recompute recipe. A third party verifies ordering and
      // hashes without this door; per-run replay verification
      // (below) judges execution itself.
      if (req.method === 'GET' && sub === 'transcript') {
        return send(res, 200, {
          format: 'bvm-transcript/v1', instance: m, account: inst.account ?? null,
          exported_at: Date.now(), chain_head: inst.chain.length ? inst.chain[inst.chain.length - 1].hash : 'genesis',
          entries: inst.chain,
          verify: 'for each entry: sha256(prev|kind|at|JSON(detail)) must equal hash, and prev must equal the previous entry\'s hash (genesis for seq 0). Run entries additionally carry args_hash (sha256 of canonical JSON of the caller args), code_hash (sha256 of the exact source), and result_hash (sha256 of canonical JSON of the result) — replay a run via POST /v1/instances/:id/verify-run.',
        });
      }
      // Replay verification (deep build): re-execute a recorded run
      // in the sandbox from its (code, args, state_before) and judge
      // by hash — refereed re-execution. The replay runs RAW through
      // the plane: no state commits, no file writes, no peer tokens.
      // A workload that reads clocks, randomness, or live peers can
      // honestly diverge; the verdict shows both hashes either way.
      if (req.method === 'POST' && sub === 'verify-run') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        const seq = Math.floor(Number(body.seq));
        const entry = Number.isFinite(seq) ? inst.chain[seq] : null;
        if (!entry || entry.kind !== 'run') throw httpErr(400, 'seq does not name a run entry on this machine\'s chain', 'BAD_SEQ');
        let code; let args; let stateBefore; let network = false; let filesRead = [];
        if (inst.blind) {
          if (typeof body.code !== 'string' || !isPlainObject(body.args)) throw httpErr(400, 'a blind run retains no spec at the door: supply {code, args, state?} — both are checked against the chained hashes before anything executes', 'SPEC_REQUIRED');
          if (sha256hex(body.code) !== entry.detail.code_hash) throw httpErr(400, 'the supplied code does not hash to the chained code_hash — refused before execution', 'SPEC_MISMATCH');
          if (sha256hex(canonJson(body.args)) !== entry.detail.args_hash) throw httpErr(400, 'the supplied args do not hash to the chained args_hash — refused before execution', 'SPEC_MISMATCH');
          code = body.code; args = body.args; stateBefore = isPlainObject(body.state) ? body.state : {}; network = body.network === true;
        } else {
          const spec = loadRunSpec(m, seq);
          if (!spec) throw httpErr(404, 'no retained run spec for that seq — replay is unavailable for this run (specs are retained for runs since v1.6.0)', 'NO_SPEC');
          code = spec.builtin ? WORKLOAD_SOURCES[spec.builtin] : spec.code;
          if (typeof code !== 'string' || !code) throw httpErr(404, 'the retained spec names a workload this door no longer carries', 'NO_SPEC');
          args = spec.args ?? {}; stateBefore = spec.state_before ?? {}; network = !!spec.network; filesRead = spec.files_read || [];
        }
        const invokeArgs = { ...args, state: stateBefore };
        if (filesRead.length) { const bag = {}; for (const n of filesRead) bag[n] = readFileContent(inst, n); invokeArgs.files = bag; }
        let verdict;
        try {
          const view = await kilnInvoke(code, invokeArgs, SIZES[inst.size].invoke_mb, network, SIZES[inst.size].timeout_ms);
          if (view.error || (view.status && !['done', 'completed', 'success', 'succeeded'].includes(view.status))) throw new Error(view.error || `replay ended with status "${view.status}"`);
          const result = view.result ?? view.output ?? null;
          const replayResultHash = sha256hex(canonJson(result ?? null));
          const resultMatch = replayResultHash === entry.detail.result_hash;
          const replayStateHash = (isPlainObject(result) && isPlainObject(result.state)) ? stateHashOf(result.state) : stateHashOf(stateBefore);
          const stateMatch = replayStateHash === entry.detail.state_hash;
          verdict = { verified: resultMatch && stateMatch, result_match: resultMatch, state_match: stateMatch, replay_invocation: view.invocationId ?? view.id ?? null, replay_result_hash: replayResultHash, replay_state_hash: replayStateHash };
          recordUsage(inst, { kind: 'verify_run', units: 1, seq, verified: verdict.verified });
        } catch (e) {
          verdict = { verified: false, replay_error: String(e?.message ?? e).slice(0, 300) };
        }
        const head = chainAppend(inst, verdict.verified ? 'run_verified' : 'run_verify_failed', { seq, ...verdict, ...(entry.detail.peers ? { note: 'the original run could call peer machines; the replay excludes peer responses' } : {}), ...(filesRead.length ? { note_files: 'the replay read the volume as it stands now, not as it stood then' } : {}) });
        persist();
        return send(res, 200, { instance: m, seq, expected: { result_hash: entry.detail.result_hash, state_hash: entry.detail.state_hash, args_hash: entry.detail.args_hash, code_hash: entry.detail.code_hash }, ...verdict, chain_head: head });
      }
      // ---- volumes (deep build): the per-instance file store ----
      if (sub === 'files' && req.method === 'GET' && parts.length === 4) {
        return send(res, 200, { instance: m, files: Object.entries(inst.files || {}).map(([name, f]) => ({ name, sha256: f.sha256, bytes: f.bytes, encoding: f.encoding, updated_at: f.updated_at })), total_bytes: filesTotalBytes(inst), caps: { per_file_bytes: FILE_MAX_BYTES, max_files: FILES_MAX_COUNT, max_total_bytes: FILES_MAX_TOTAL_BYTES } });
      }
      if (sub5 === 'files' && parts.length === 5) {
        const name = parts[4];
        if (!FILE_NAME_RE.test(name)) throw httpErr(400, 'bad file name', 'BAD_FILE_NAME');
        if (req.method === 'PUT') {
          if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
          if (typeof body.content !== 'string') throw httpErr(400, 'content must be a string (utf8, or base64 with encoding:"base64")', 'BAD_FILE');
          const encoding = body.encoding === 'base64' ? 'base64' : 'utf8';
          const bytes = encoding === 'base64' ? Buffer.from(body.content, 'base64').length : Buffer.byteLength(body.content, 'utf8');
          if (bytes > FILE_MAX_BYTES) throw httpErr(400, `file is ${bytes} bytes — the per-file cap is ${FILE_MAX_BYTES}`, 'FILE_TOO_LARGE');
          const isNew = !(name in (inst.files || {}));
          if (isNew && Object.keys(inst.files || {}).length >= FILES_MAX_COUNT) throw httpErr(400, `volume already holds ${FILES_MAX_COUNT} files`, 'FILES_FULL');
          if (filesTotalBytes(inst) - (inst.files[name]?.bytes || 0) + bytes > FILES_MAX_TOTAL_BYTES) throw httpErr(400, `volume would exceed ${FILES_MAX_TOTAL_BYTES} bytes`, 'FILES_FULL');
          const rec = writeFileContent(inst, name, body.content, encoding);
          const head = chainAppend(inst, 'file_written', { name, sha256: rec.sha256, bytes: rec.bytes, via: 'door' });
          persist();
          return send(res, 200, { instance: m, file: { name, ...rec }, chain_head: head });
        }
        if (req.method === 'GET') {
          const rec = (inst.files || {})[name];
          if (!rec) throw httpErr(404, `no volume file named "${name}" on this machine`, 'FILE_NOT_FOUND');
          return send(res, 200, { instance: m, file: { name, ...rec, content: readFileContent(inst, name) } });
        }
        if (req.method === 'DELETE') {
          if (!(name in (inst.files || {}))) throw httpErr(404, `no volume file named "${name}" on this machine`, 'FILE_NOT_FOUND');
          deleteFileContent(inst, name);
          const head = chainAppend(inst, 'file_deleted', { name, via: 'door' });
          persist();
          return send(res, 200, { instance: m, deleted: name, chain_head: head });
        }
      }
      // ---- snapshots / restore / clone (deep build) ----
      if (sub === 'snapshots' && req.method === 'GET' && parts.length === 4) {
        return send(res, 200, { instance: m, snapshots: Object.entries(inst.snapshots || {}).map(([name, s]) => ({ name, at: s.at, state_hash: s.state_hash, chain_head: s.chain_head, files: Object.keys(s.files || {}) })) });
      }
      if (sub === 'snapshots' && req.method === 'POST' && parts.length === 4) {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (isService(inst)) throw httpErr(400, 'service machine state lives in its app workdir on the plane — snapshots cover invoke machines in this pass', 'SNAPSHOT_UNSUPPORTED');
        const name = String(body.name || '');
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(name)) throw httpErr(400, 'snapshot name: letters, digits, dot, dash, underscore (max 41 chars)', 'BAD_SNAPSHOT_NAME');
        if ((inst.snapshots || {})[name]) throw httpErr(409, `snapshot "${name}" already exists on this machine`, 'SNAPSHOT_EXISTS');
        const st = effectiveState(inst);
        const dir = join(snapshotsDir(m), name);
        mkdirSync(dir, { recursive: true });
        const manifest = {};
        for (const [fname, frec] of Object.entries(inst.files || {})) {
          copyFileSync(filePath(m, fname), join(dir, fname));
          manifest[fname] = { ...frec };
        }
        inst.snapshots[name] = { at: Date.now(), state: JSON.parse(JSON.stringify(st)), state_hash: stateHashOf(st), chain_head: inst.chain.length ? inst.chain[inst.chain.length - 1].hash : 'genesis', files: manifest, size: inst.size, profile: inst.profile ?? null };
        const head = chainAppend(inst, 'snapshot', { name, state_hash: stateHashOf(st), files: Object.keys(manifest).length });
        persist();
        return send(res, 201, { instance: m, snapshot: { name, state_hash: stateHashOf(st), files: Object.keys(manifest) }, chain_head: head });
      }
      if (parts.length === 6 && parts[3] === 'snapshots' && parts[5] === 'restore' && req.method === 'POST') {
        const name = parts[4];
        const snap = (inst.snapshots || {})[name];
        if (!snap) throw httpErr(404, `no snapshot named "${name}" on this machine`, 'NO_SNAPSHOT');
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (isDaemon(inst) && inst.status === 'running') throw httpErr(409, 'stop the daemon machine before restoring — its state lives in the resident program\'s file', 'RESTORE_WHILE_RUNNING');
        const beforeHash = stateHashOf(effectiveState(inst));
        if (isDaemon(inst)) {
          mkdirSync(daemonDir(m), { recursive: true });
          writeFileSync(daemonStatePath(m), JSON.stringify(snap.state));
        } else {
          inst.state = JSON.parse(JSON.stringify(snap.state));
        }
        // Volume rewinds with the state: files not in the snapshot
        // are removed; snapshot files are copied back.
        for (const fname of Object.keys(inst.files || {})) if (!(fname in (snap.files || {}))) deleteFileContent(inst, fname);
        for (const fname of Object.keys(snap.files || {})) {
          copyFileSync(join(snapshotsDir(m), name, fname), filePath(m, fname));
          inst.files[fname] = { ...(snap.files[fname]) };
        }
        const head = chainAppend(inst, 'restored', { name, state_hash_before: beforeHash, state_hash_after: stateHashOf(effectiveState(inst)), snapshot_chain_head: snap.chain_head });
        persist();
        return send(res, 200, { instance: instanceView(inst), chain_head: head });
      }
      if (sub5 === 'snapshots' && req.method === 'DELETE' && parts.length === 5) {
        const name = parts[4];
        if (!(inst.snapshots || {})[name]) throw httpErr(404, `no snapshot named "${name}" on this machine`, 'NO_SNAPSHOT');
        delete inst.snapshots[name];
        try { rmSync(join(snapshotsDir(m), name), { recursive: true, force: true }); } catch { /* dir already gone */ }
        const head = chainAppend(inst, 'snapshot_deleted', { name });
        persist();
        return send(res, 200, { instance: m, deleted: name, chain_head: head });
      }
      // Clone from a snapshot (v1.7.0): fork a machine from a
      // snapshot's captured state + volume rather than the live
      // state — the snapshots-as-images shape. The fork's genesis
      // names the snapshot and carries its chain head as
      // provenance; the source machine chains the fork.
      if (parts.length === 6 && parts[3] === 'snapshots' && parts[5] === 'clone' && req.method === 'POST') {
        const snapName = parts[4];
        const snap = (inst.snapshots || {})[snapName];
        if (!snap) throw httpErr(404, `no snapshot named "${snapName}" on this machine`, 'NO_SNAPSHOT');
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (isDaemon(inst) || isService(inst)) throw httpErr(400, 'clone covers invoke machines in this pass — daemon and service machines hold resident processes, not copyable state', 'CLONE_UNSUPPORTED');
        const newId = String(body.new_id || '');
        if (!/^[A-Za-z0-9_-]+$/.test(newId)) throw httpErr(400, 'new_id carries characters this door cannot use as a directory name');
        if (DB.instances[newId]) throw httpErr(409, 'instance already registered');
        const account = principal.kind === 'project' ? principal.account : (body.account ?? inst.account);
        const live = Object.values(DB.instances).filter((i) => i.status !== 'destroyed');
        const reserved = live.reduce((sum, i) => sum + (SIZES[i.size]?.ram_mb ?? 0), 0);
        if (live.length >= ENVELOPE.max_instances || reserved + SIZES[inst.size].ram_mb > ENVELOPE.max_reserved_ram_mb) {
          throw httpErr(409, `virtual-core admission refused: envelope is ${ENVELOPE.max_instances} instances / ${ENVELOPE.max_reserved_ram_mb} MB reserved on iron-01`);
        }
        const cloneInst = {
          id: newId, name: body.name ?? inst.name, size: inst.size, image: inst.image, region: inst.region, account,
          profile: inst.profile ?? null, envelope: inst.envelope ?? null, blind: !!inst.blind,
          status: 'running', created_at: Date.now(),
          state: JSON.parse(JSON.stringify(snap.state)), version: 1, schedule: null, daemon: null, daemon_restarts: 0,
          ingress: body.copy_ingress === true ? JSON.parse(JSON.stringify(inst.ingress || [])) : [],
          trigger: null, peers: [], files: {}, snapshots: {}, service: null,
          chain: [],
        };
        for (const [fname, frec] of Object.entries(snap.files || {})) {
          mkdirSync(filesDir(newId), { recursive: true });
          copyFileSync(join(snapshotsDir(m), snapName, fname), filePath(newId, fname));
          cloneInst.files[fname] = { ...frec };
        }
        const head = chainAppend(cloneInst, 'created', { name: cloneInst.name, size: cloneInst.size, image: cloneInst.image, region: cloneInst.region, cloned_from: m, from_snapshot: snapName, snapshot_state_hash: snap.state_hash, source_head: snap.chain_head, ...(cloneInst.blind ? { blind: true } : {}) });
        cloneInst.version = 1;
        DB.instances[newId] = cloneInst;
        chainAppend(inst, 'cloned', { to: newId, from_snapshot: snapName, source_head: snap.chain_head });
        persist();
        return send(res, 201, { instance: instanceView(cloneInst), chain_head: head, cloned_from: m, from_snapshot: snapName });
      }
      if (req.method === 'POST' && sub === 'clone') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (isDaemon(inst) || isService(inst)) throw httpErr(400, 'clone covers invoke machines in this pass — daemon and service machines hold resident processes, not copyable state', 'CLONE_UNSUPPORTED');
        const newId = String(body.new_id || '');
        if (!/^[A-Za-z0-9_-]+$/.test(newId)) throw httpErr(400, 'new_id carries characters this door cannot use as a directory name');
        if (DB.instances[newId]) throw httpErr(409, 'instance already registered');
        const account = principal.kind === 'project' ? principal.account : (body.account ?? inst.account);
        const live = Object.values(DB.instances).filter((i) => i.status !== 'destroyed');
        const reserved = live.reduce((sum, i) => sum + (SIZES[i.size]?.ram_mb ?? 0), 0);
        if (live.length >= ENVELOPE.max_instances || reserved + SIZES[inst.size].ram_mb > ENVELOPE.max_reserved_ram_mb) {
          throw httpErr(409, `virtual-core admission refused: envelope is ${ENVELOPE.max_instances} instances / ${ENVELOPE.max_reserved_ram_mb} MB reserved on iron-01`);
        }
        const st = effectiveState(inst);
        const cloneInst = {
          id: newId, name: body.name ?? inst.name, size: inst.size, image: inst.image, region: inst.region, account,
          profile: inst.profile ?? null, envelope: inst.envelope ?? null, blind: !!inst.blind,
          status: 'running', created_at: Date.now(),
          state: JSON.parse(JSON.stringify(st)), version: 1, schedule: null, daemon: null, daemon_restarts: 0,
          ingress: body.copy_ingress === true ? JSON.parse(JSON.stringify(inst.ingress || [])) : [],
          trigger: null, peers: [], files: {}, snapshots: {}, service: null,
          chain: [],
        };
        // Volume forks with the machine: same bytes, new store.
        for (const [fname, frec] of Object.entries(inst.files || {})) {
          mkdirSync(filesDir(newId), { recursive: true });
          copyFileSync(filePath(m, fname), filePath(newId, fname));
          cloneInst.files[fname] = { ...frec };
        }
        const sourceHead = inst.chain.length ? inst.chain[inst.chain.length - 1].hash : 'genesis';
        const head = chainAppend(cloneInst, 'created', { name: cloneInst.name, size: cloneInst.size, image: cloneInst.image, region: cloneInst.region, cloned_from: m, source_head: sourceHead, ...(cloneInst.blind ? { blind: true } : {}) });
        cloneInst.version = 1;
        DB.instances[newId] = cloneInst;
        if (body.copy_schedule === true && inst.schedule) {
          cloneInst.schedule = { ...inst.schedule, next_due_at: undefined };
          chainAppend(cloneInst, 'scheduled', { every_seconds: cloneInst.schedule.every_seconds, workload: cloneInst.schedule.workload, at_create: true, via: 'clone' });
          armSchedule(cloneInst);
        }
        chainAppend(inst, 'cloned', { to: newId, source_head: sourceHead });
        persist();
        return send(res, 201, { instance: instanceView(cloneInst), chain_head: head, cloned_from: m });
      }
      // ---- map (deep build): the plane's fan-out as a machine
      // capability. Every item is a full args object; each runs
      // with a read-only snapshot of the machine's state; an
      // optional reducer run merges the results and may commit
      // state through the normal journal.
      if (req.method === 'POST' && sub === 'map') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (inst.status !== 'running') throw httpErr(409, `instance is ${inst.status} — start it before running`, 'INSTANCE_STOPPED');
        if (isService(inst)) throw httpErr(400, 'a service machine is a standing process, not a workload runner', 'SERVICE_NOT_RUNNABLE');
        const workload = body.workload || 'custom';
        let src;
        if (workload === 'custom') { if (typeof body.code !== 'string' || !body.code) throw httpErr(400, 'custom workload needs code'); src = body.code; }
        else if (WORKLOAD_SOURCES[workload]) src = WORKLOAD_SOURCES[workload];
        else throw httpErr(400, `unknown workload "${workload}"`);
        if (!Array.isArray(body.items) || !body.items.length || body.items.length > 64) throw httpErr(400, 'items must be an array of 1–64 args objects (the plane\'s map ceiling)', 'BAD_MAP');
        for (const it of body.items) if (!isPlainObject(it)) throw httpErr(400, 'every map item must be a plain args object', 'BAD_MAP');
        const stateBefore = effectiveState(inst);
        const items = body.items.map((it, i) => ({ ...it, index: i, state: stateBefore }));
        const { mapId, results } = await kilnMap(src, items, SIZES[inst.size].invoke_mb, body.network === true, SIZES[inst.size].timeout_ms);
        const perItem = results.map((r, i) => ({ index: i, status: r.status, ok: !!r.ok, result: r.ok ? (r.result ?? null) : undefined, error: r.ok ? undefined : (r.error || 'item failed'), result_hash: r.ok ? sha256hex(canonJson(r.result ?? null)) : null, kiln_invocation: r.invocationId ?? null }));
        const okCount = perItem.filter((p) => p.ok).length;
        let reducerOut = null;
        if (typeof body.reducer_code === 'string' && body.reducer_code) {
          reducerOut = await runInstance(inst, 'custom', { results: perItem.map((p) => (p.ok ? p.result : null)), map_id: mapId }, body.reducer_code, { map_reducer: mapId });
        }
        const head = chainAppend(inst, 'map', { map_id: mapId, workload, items: body.items.length, ok: okCount, failed: body.items.length - okCount, results_hash: sha256hex(canonJson(perItem.map((p) => p.result_hash))), ...(reducerOut ? { reducer_run: true } : {}) });
        recordUsage(inst, { kind: 'map', workload, units: body.items.length, items_ok: okCount, map_id: mapId });
        persist();
        return send(res, 200, { instance: m, map_id: mapId, results: perItem, ok: okCount, failed: body.items.length - okCount, ...(reducerOut ? { reducer: { result: reducerOut.result, chain_hash: reducerOut.chain_hash } } : {}), state: effectiveState(inst), state_hash: stateHashOf(effectiveState(inst)), chain_head: head });
      }
      // ---- chain triggers (deep build) ----
      if (sub === 'trigger' && req.method === 'POST') {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (isDaemon(inst) || isService(inst)) throw httpErr(400, 'triggers fire invoke workloads — daemon and service machines are already resident', 'TRIGGER_UNSUPPORTED');
        const chain = String(body.chain || '');
        if (!CHAIN_RPCS[chain]) throw httpErr(400, `unknown chain "${chain}" — one of ${Object.keys(CHAIN_RPCS).join(', ')}`, 'BAD_CHAIN');
        const mode = body.mode || 'blocks';
        if (mode !== 'blocks' && mode !== 'address') throw httpErr(400, 'trigger mode is "blocks" or "address"', 'BAD_TRIGGER');
        const workload = body.workload || 'custom';
        if (workload !== 'custom' && !WORKLOAD_SOURCES[workload]) throw httpErr(400, `unknown workload "${workload}"`);
        if (workload === 'custom' && (typeof body.code !== 'string' || !body.code)) throw httpErr(400, 'custom workload needs code');
        const trigger = { chain, mode, workload, args: body.args ?? {}, code: workload === 'custom' ? body.code : null, fires: 0, armed_at: Date.now(), last_block: null, last_signal: null, every_blocks: null, address: null };
        try {
          if (mode === 'blocks') {
            const every = Math.floor(Number(body.every_blocks));
            if (!Number.isFinite(every) || every < 1) throw httpErr(400, 'every_blocks must be a number >= 1', 'BAD_TRIGGER');
            trigger.every_blocks = every;
            trigger.last_block = await chainHead(chain); // baseline: the arm-time head; fires start from here
          } else {
            const address = String(body.address || '');
            if (!address) throw httpErr(400, 'address mode needs an address', 'BAD_TRIGGER');
            trigger.address = address;
            trigger.last_signal = await chainAddressSignal(chain, address);
          }
        } catch (e) {
          if (e.status) throw e;
          throw httpErr(502, `chain read failed while arming the trigger: ${String(e?.message ?? e).slice(0, 160)}`, 'CHAIN_RPC');
        }
        inst.trigger = trigger;
        const head = chainAppend(inst, 'trigger_armed', { chain, mode, workload, ...(mode === 'blocks' ? { every_blocks: trigger.every_blocks, baseline_block: trigger.last_block } : { address: trigger.address }) });
        persist();
        return send(res, 201, { instance: instanceView(inst), chain_head: head });
      }
      if (sub === 'trigger' && req.method === 'DELETE') {
        if (!inst.trigger) throw httpErr(409, 'instance has no trigger to clear', 'NO_TRIGGER');
        const was = { chain: inst.trigger.chain, mode: inst.trigger.mode, fires: inst.trigger.fires ?? 0 };
        inst.trigger = null;
        const head = chainAppend(inst, 'trigger_cleared', was);
        persist();
        return send(res, 200, { instance: m, cleared: was, chain_head: head });
      }
      // ---- peers (deep build): machines this machine may call ----
      if (sub === 'peers' && req.method === 'GET' && parts.length === 4) {
        return send(res, 200, { instance: m, peers: inst.peers || [] });
      }
      if (sub === 'peers' && req.method === 'POST' && parts.length === 4) {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (!Array.isArray(body.peers) || body.peers.length > 8) throw httpErr(400, 'peers must be an array of at most 8 {instance, routes[]} entries', 'BAD_PEERS');
        const clean = [];
        for (const p of body.peers) {
          if (!isPlainObject(p) || typeof p.instance !== 'string' || !Array.isArray(p.routes) || !p.routes.length) throw httpErr(400, 'each peer is {instance, routes: [route, ...]}', 'BAD_PEERS');
          if (!DB.instances[p.instance]) throw httpErr(404, `peer machine "${p.instance}" is not registered at this door`, 'PEER_NOT_FOUND');
          for (const r of p.routes) if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(String(r))) throw httpErr(400, `bad route name "${r}"`, 'BAD_PEERS');
          clean.push({ instance: p.instance, routes: p.routes.map(String) });
        }
        inst.peers = clean;
        const head = chainAppend(inst, 'peers_set', { peers: clean });
        persist();
        return send(res, 200, { instance: m, peers: clean, chain_head: head });
      }
      // ---- service serve door (deep build): HTTP to the machine's
      // standing process, through this door. JSON bodies in this
      // pass. Every call is counted on the machine; failures are
      // chained; successes are the app's own business.
      if (parts[3] === 'service' && parts.length >= 4) {
        if (!isService(inst)) throw httpErr(404, 'this machine is not a service machine', 'NOT_A_SERVICE');
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (inst.status !== 'running' || !inst.service.app_id) throw httpErr(409, 'service is not deployed — start the machine first', 'SERVICE_DOWN');
        const live = await refreshServiceStatus(inst).catch(() => null);
        if (!live) throw httpErr(502, 'service status unreachable', 'KILN_ERROR');
        const suffix = parts.slice(4).join('/');
        const target = `http://127.0.0.1:${inst.service.port}/${suffix}${url.search}`;
        let upstream;
        try {
          upstream = await fetch(target, {
            method: req.method,
            headers: { 'content-type': 'application/json' },
            ...(req.method !== 'GET' && req.method !== 'DELETE' ? { body: JSON.stringify(body ?? {}) } : {}),
            signal: AbortSignal.timeout(30000),
          });
        } catch (e) {
          chainAppend(inst, 'service_call', { method: req.method, path: `/${suffix}`, status: 0, error: String(e?.message ?? e).slice(0, 120) });
          recordUsage(inst, { kind: 'service_call', units: 0, method: req.method, path: `/${suffix}`, status: 0 });
          persist();
          throw httpErr(502, `service machine did not answer on its port: ${String(e?.message ?? e).slice(0, 120)}`, 'SERVICE_UNREACHABLE');
        }
        const text = (await upstream.text()).slice(0, 1048576);
        inst.service.calls = (inst.service.calls ?? 0) + 1;
        recordUsage(inst, { kind: 'service_call', units: 0, method: req.method, path: `/${suffix}`, status: upstream.status });
        if (upstream.status >= 400) chainAppend(inst, 'service_call', { method: req.method, path: `/${suffix}`, status: upstream.status });
        persist();
        res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
        return res.end(text);
      }
      // ---- the network door (§8 Step 10): per-instance ingress
      // grants. Off by default, named routes only, revocable, and
      // every grant/revocation is a chain event. A grant names ONE
      // route and the handler code that serves it; serving runs the
      // handler in the sandbox through the plane, with the plane's
      // network grant ONLY when the grant itself says network:true
      // (the plane's capability, given a product shape at the door).
      if (sub === 'ingress' && req.method === 'GET' && parts.length === 4) {
        return send(res, 200, { instance: m, ingress: (inst.ingress || []).map((g) => ({ route: g.route, network: !!g.network, public: !!g.public, code_hash: g.code_hash, granted_at: g.granted_at })) });
      }
      if (sub === 'ingress' && req.method === 'POST' && parts.length === 4) {
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        const route = String(body.route || '');
        if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(route)) throw httpErr(400, 'route must be a named route: lowercase letters, digits, dashes (max 41 chars)', 'BAD_ROUTE');
        if (typeof body.code !== 'string' || !body.code) throw httpErr(400, 'an ingress grant needs the handler code that serves the route', 'INGRESS_CODE_REQUIRED');
        if (body.code.length > 16384) throw httpErr(400, 'handler code is capped at 16384 bytes', 'INGRESS_CODE_TOO_LARGE');
        if (!/export\s+(async\s+)?function\s+main\b|export\s+(const|let|var)\s+main\b/.test(body.code)) throw httpErr(400, 'handler code must export function main(args) — the compute plane\'s contract, judged here at grant time rather than failing at serve time', 'INGRESS_CODE_SHAPE');
        const grant = { route, network: !!body.network, public: body.public === true, code: body.code, code_hash: sha256hex(body.code), granted_at: Date.now() };
        const replaced = (inst.ingress || []).some((g) => g.route === route);
        inst.ingress = [...(inst.ingress || []).filter((g) => g.route !== route), grant];
        const head = chainAppend(inst, 'ingress_granted', { route, network: grant.network, code_hash: grant.code_hash, ...(grant.public ? { public: true } : {}), ...(replaced ? { replaced: true } : {}) });
        persist();
        return send(res, 201, { instance: m, grant: { route, network: grant.network, public: grant.public, code_hash: grant.code_hash, granted_at: grant.granted_at }, serves_at: `/v1/instances/${m}/ingress/${route}`, chain_head: head });
      }
      if (sub5 === 'ingress' && req.method === 'DELETE') {
        const route = parts[4];
        const had = (inst.ingress || []).some((g) => g.route === route);
        if (!had) throw httpErr(404, `no ingress grant named "${route}" on this machine`, 'NO_INGRESS_GRANT');
        inst.ingress = inst.ingress.filter((g) => g.route !== route);
        const head = chainAppend(inst, 'ingress_revoked', { route });
        persist();
        return send(res, 200, { instance: m, revoked: route, chain_head: head });
      }
      if (sub5 === 'ingress' && req.method === 'POST') {
        const route = parts[4];
        const grant = (inst.ingress || []).find((g) => g.route === route);
        if (!grant) throw httpErr(404, `no ingress grant named "${route}" on this machine — grants are named and off by default (§8 Step 10)`, 'NO_INGRESS_GRANT');
        if (inst.status === 'destroyed') throw httpErr(409, 'instance is destroyed');
        if (inst.status !== 'running') throw httpErr(409, `instance is ${inst.status} — start it before it can serve`, 'INSTANCE_STOPPED');
        // Machine-to-machine (deep build): a call token serves only
        // the (instance, route) pairs in its scope, and each serve
        // spends one use. The served run chains the caller.
        let detail = { ingress: route, network: grant.network };
        if (principal.kind === 'public') {
          detail = { ...detail, via: 'public' };
        }
        if (principal.kind === 'call') {
          if (!principal.call.scope.has(`${m}|${route}`)) throw httpErr(403, `this call token's scope does not include ${m}/${route}`, 'CALL_SCOPE');
          principal.call.uses_left -= 1;
          detail = { ...detail, via: 'machine-call', from: principal.call.from };
        }
        const out = await runInstance(inst, 'custom', body.args ?? {}, grant.code, detail, { network: grant.network });
        return send(res, 200, { ...out, ingress: route });
      }
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, e.status || 500, { error: e.message, ...(e.code ? { code: e.code } : {}) });
  }
});

// Long-lived API door socket policy: clients pool connections
// (undici in the adapter/proofs) and a run can hold a request open
// while the plane works (waitMs up to 120 s). The 5 s default
// keep-alive raced pooled sockets after idle gaps — clients saw
// UND_ERR_SOCKET ("other side closed") on the first call after a
// pause, with both processes alive throughout. Outlive the pool.
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;

// Boot recovery: daemon instances that were running when the door
// last stopped get their processes back (the KILN worker's re-
// adoption shape), and standing schedules re-arm. The respawn is
// chained, never silent.
for (const inst of Object.values(DB.instances)) {
  if (inst.status === 'destroyed') continue;
  if (isDaemon(inst) && inst.status === 'running') {
    spawnDaemon(inst, 'door-boot');
    chainAppend(inst, 'started', { reason: 'door-restart-recovery', state_hash: stateHashOf(effectiveState(inst)) });
  }
  if (inst.schedule && inst.status === 'running') armSchedule(inst);
}
persist();
// The schedule table's ticker (§8 Step 9): one walk per second
// over every armed schedule; due work runs through the same
// runInstance path as everything else.
const scheduleTicker = setInterval(() => { scheduleTick().catch(() => {}); }, 1000);
scheduleTicker.unref?.();
// The chain-trigger ticker (deep build): one walk per poll over
// every armed trigger; due work runs through runInstance too.
const triggerTicker = setInterval(() => { triggerTick().catch(() => {}); }, TRIGGER_POLL_MS);
triggerTicker.unref?.();
// Service status poller (deep build): keeps the synchronous
// instance view honest about plane app readiness.
const serviceTicker = setInterval(() => {
  for (const inst of Object.values(DB.instances)) {
    if (isService(inst) && inst.service?.app_id) refreshServiceStatus(inst).catch(() => {});
  }
}, 5000);
serviceTicker.unref?.();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`coffer-compute-door v${DOOR_VERSION} on 127.0.0.1:${PORT} (executor: KILN compute plane at ${SWARM_URL}; daemon runtime: supervised house program)`);
});

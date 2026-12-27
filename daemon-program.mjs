// The Coffer Compute resident daemon program — the house daemon
// workload for daemon-node instances. This is FIXED house code: a
// Coffer customer never supplies the code that runs resident. The
// program is a heartbeat daemon in the CAPSULA shape (capsule_
// heartbeat + stable state) carrying the house Trinity organs:
//
// HEART — every beat stamps a heart record into the state file:
//   { alive, last_tick_at, tick_count, state_hash, last_decision,
//     last_decision_at, last_decision_reason, keeper_page }
//   state_hash is the SHA-256 of the canonical state (heart's own
//   hash field excluded), so a watcher can prove the heart and the
//   state it claims are the same object.
//
// BRAIN — a small deterministic evaluation loop (the SendaTrade
//   shape): every `brain_every_beats` beats it reads its own state
//   and the host's load, and journals act / hold / refuse + reason.
//   Inside its policy envelope it may: backoff (lengthen its own
//   interval under load, up to max_interval_x), shed (drop its log
//   writes under memory pressure), self_restart (write the intent,
//   then exit so the supervisor restarts it clean), page_keeper
//   (raise keeper_page in the heart). It may never touch another
//   process, a credential, or anything outside its own state file;
//   decisions outside the envelope are journaled as refuse.
//
// State and log paths arrive as argv from the compute door, which
// supervises this process (spawn / SIGTERM / crash-restart with
// backoff). The policy envelope also arrives as argv (--policy
// JSON), set by the owner at create. The program holds no
// credentials and opens no sockets.

import { readFileSync, writeFileSync, renameSync, existsSync, appendFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { loadavg } from 'node:os';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const STATE_PATH = opt('state', '');
const LOG_PATH = opt('log', '');
const INSTANCE = opt('instance', 'unknown');
const LABEL = opt('label', '');
const BASE_INTERVAL = Math.max(250, Math.min(60000, Number(opt('interval', '5000')) || 5000));
if (!STATE_PATH || !LOG_PATH) { console.error('daemon-program: --state and --log are required'); process.exit(2); }

// The policy envelope: the ONLY authority the brain has. Anything
// the brain wants beyond these numbers is refused by the brain
// itself and journaled as refuse.
const POLICY = (() => {
  const dflt = { load_threshold: 24, max_interval_x: 4, rss_shed_mb: 256, brain_every_beats: 6, restart_after_beats: 0 };
  try {
    const raw = opt('policy', '');
    if (!raw) return dflt;
    const p = JSON.parse(raw);
    return {
      load_threshold: Math.max(1, Number(p.load_threshold) || dflt.load_threshold),
      max_interval_x: Math.max(1, Math.min(16, Number(p.max_interval_x) || dflt.max_interval_x)),
      rss_shed_mb: Math.max(16, Number(p.rss_shed_mb) || dflt.rss_shed_mb),
      brain_every_beats: Math.max(1, Math.min(600, Number(p.brain_every_beats) || dflt.brain_every_beats)),
      restart_after_beats: Math.max(0, Number(p.restart_after_beats) || 0),
    };
  } catch { return dflt; }
})();

const sha256hex = (s) => createHash('sha256').update(s).digest('hex');
function canonJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonJson(v[k])}`).join(',')}}`;
}
// Hash of the state with the heart's own hash field blanked — the
// heart proves the state without the circular self-reference.
function stateHashOf(state) {
  const copy = JSON.parse(JSON.stringify(state));
  if (copy.heart) copy.heart.state_hash = null;
  return sha256hex(canonJson(copy));
}

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
      if (s && typeof s === 'object' && typeof s.beats === 'number') return s;
    } catch { /* fall through to a fresh state */ }
  }
  return { instance: INSTANCE, label: LABEL, beats: 0, counter: 0, started_at: Date.now(), last_beat_at: null };
}
const state = loadState();
state.program_started_at = Date.now();
state.label = LABEL;
if (!state.brain || typeof state.brain !== 'object') state.brain = { policy: POLICY, decisions: [], beats_since_start: 0 };
state.brain.policy = POLICY;
state.brain.beats_since_start = 0;
let intervalX = 1; // brain-controlled interval multiplier, 1..max_interval_x
let shedding = false; // brain-controlled: log writes dropped under pressure

function saveState() {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, STATE_PATH);
}
function log(line) {
  if (shedding) return; // shed decision: the log is the optional work
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
    if (statSync(LOG_PATH).size > 512 * 1024) {
      const lines = readFileSync(LOG_PATH, 'utf8').split('\n');
      writeFileSync(LOG_PATH, lines.slice(-Math.floor(lines.length / 2)).join('\n'));
    }
  } catch { /* the log is evidence, never a reason to die */ }
}

function journalDecision(kind, action, reason) {
  const d = { at: Date.now(), kind, action, reason };
  state.brain.decisions.push(d);
  if (state.brain.decisions.length > 50) state.brain.decisions = state.brain.decisions.slice(-50);
  state.brain.last_decision = d;
  log(`brain ${kind} ${action}: ${reason}`);
  return d;
}

// The brain: deterministic rules over the policy envelope, judged
// fresh every evaluation. Returns nothing; it writes its verdicts
// into the journal and adjusts only its own interval / shed flag /
// exit intent.
function evaluate() {
  const evalStartedAt = Date.now();
  const load1 = loadavg()[0];
  const rssMb = Math.round(process.memoryUsage().rss / 1048576);
  // page_keeper: sustained overload the brain cannot fix by backing
  // off any further — it asks the ghost layer for attention.
  if (load1 > POLICY.load_threshold && intervalX >= POLICY.max_interval_x) {
    if (!state.heart?.keeper_page) {
      state.heart = state.heart || {};
      state.heart.keeper_page = true;
      journalDecision('act', 'page_keeper', `load1 ${load1.toFixed(1)} above threshold ${POLICY.load_threshold} at max backoff x${intervalX}; asking the keeper layer for attention`);
    }
  }
  // backoff / recover: the interval follows the host's load.
  if (load1 > POLICY.load_threshold && intervalX < POLICY.max_interval_x) {
    intervalX = Math.min(POLICY.max_interval_x, intervalX * 2);
    journalDecision('act', 'backoff', `load1 ${load1.toFixed(1)} above threshold ${POLICY.load_threshold}; interval x${intervalX} (${BASE_INTERVAL * intervalX}ms)`);
  } else if (load1 <= POLICY.load_threshold && intervalX > 1) {
    intervalX = Math.max(1, intervalX / 2);
    if (state.heart) state.heart.keeper_page = false;
    journalDecision('act', 'recover', `load1 ${load1.toFixed(1)} within threshold ${POLICY.load_threshold}; interval x${intervalX} (${BASE_INTERVAL * intervalX}ms)`);
  }
  // shed: memory pressure drops the optional work (log writes).
  if (rssMb > POLICY.rss_shed_mb && !shedding) {
    shedding = true;
    journalDecision('act', 'shed', `rss ${rssMb}MB above shed cap ${POLICY.rss_shed_mb}MB; log writes dropped until pressure clears`);
  } else if (rssMb <= POLICY.rss_shed_mb && shedding) {
    shedding = false;
    journalDecision('act', 'unshed', `rss ${rssMb}MB within shed cap ${POLICY.rss_shed_mb}MB; log writes resumed`);
  }
  // self_restart: only when the owner armed it in policy. The
  // intent is journaled and saved BEFORE the exit; exit code 42 is
  // the supervisor's signal that this death was deliberate.
  if (POLICY.restart_after_beats > 0 && state.brain.beats_since_start >= POLICY.restart_after_beats) {
    journalDecision('act', 'self_restart', `beats_since_start ${state.brain.beats_since_start} reached policy restart_after_beats ${POLICY.restart_after_beats}; exiting for a clean supervisor restart, state preserved`);
    stampHeart();
    saveState();
    log(`daemon self-restart at beat ${state.beats} (policy)`);
    process.exit(42);
  }
  // A quiet evaluation is still a decision — but hold is journaled
  // once per quiet stretch, not every cycle, so real decisions are
  // never pushed out of the bounded journal by holds.
  const last = state.brain.decisions[state.brain.decisions.length - 1];
  const actedThisEval = last && last.at >= evalStartedAt;
  if (!actedThisEval && (!last || last.action !== 'hold')) {
    journalDecision('hold', 'hold', `no change this cycle: load1 ${load1.toFixed(1)} (threshold ${POLICY.load_threshold}), rss ${rssMb}MB, interval x${intervalX}, keeper_page ${state.heart?.keeper_page ? 'raised' : 'clear'}`);
  }
}

function stampHeart() {
  const last = state.brain.last_decision ?? null;
  state.heart = {
    alive: true,
    last_tick_at: state.last_beat_at,
    tick_count: state.beats,
    state_hash: null, // filled below, after the rest of the heart
    last_decision: last?.action ?? null,
    last_decision_at: last?.at ?? null,
    last_decision_reason: last?.reason ?? null,
    keeper_page: state.heart?.keeper_page ?? false,
    interval_ms: BASE_INTERVAL * intervalX,
  };
  state.heart.state_hash = stateHashOf(state);
}

let stopping = false;
let timer = null;
function beat() {
  if (stopping) return;
  state.beats += 1;
  state.counter += 1;
  state.last_beat_at = Date.now();
  state.brain.beats_since_start += 1;
  if (state.beats % POLICY.brain_every_beats === 0) evaluate();
  stampHeart();
  saveState();
  log(`beat ${state.beats} counter=${state.counter}`);
  timer = setTimeout(beat, BASE_INTERVAL * intervalX);
}
saveState();
log(`daemon up instance=${INSTANCE} interval_ms=${BASE_INTERVAL} resumed_at_beat=${state.beats} policy=${JSON.stringify(POLICY)}`);
timer = setTimeout(beat, BASE_INTERVAL);

function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  if (timer) clearTimeout(timer);
  state.stopped_at = Date.now();
  if (state.heart) { state.heart.alive = false; state.heart.state_hash = stateHashOf(state); }
  saveState();
  log(`daemon down signal=${sig} final_beat=${state.beats}`);
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

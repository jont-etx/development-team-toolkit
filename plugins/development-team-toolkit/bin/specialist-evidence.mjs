import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const id = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const sha256 = /^[a-f0-9]{64}$/;
const sources = ['live', 'replay'];
const hostVerdicts = ['accepted', 'accepted-with-host-verification', 'rework', 'rejected', 'hold'];

function need(value, field, pattern = id) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error('Invalid ' + field);
  return value;
}

function metric(value, field) {
  if (value == null) return null;
  if (!Number.isFinite(value) || value < 0 || (field !== 'wait_seconds' && !Number.isSafeInteger(value))) {
    throw new Error('Invalid ' + field);
  }
  return value;
}

function observedTime(value) {
  if (value == null) return null;
  const match = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) throw new Error('Invalid source timestamp');
  const [, clock, fraction = '', zone] = match;
  const local = new Date(clock + 'Z');
  const utc = new Date(clock + zone);
  if (!Number.isFinite(utc.valueOf()) || !Number.isFinite(local.valueOf()) ||
      local.toISOString().slice(0, 19) !== clock || zone === '-00:00') {
    throw new Error('Invalid source timestamp');
  }
  return utc.toISOString().slice(0, 19) + '.' + fraction.padEnd(3, '0') + 'Z';
}

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const text = (file) => readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
const canonical = (value) => value.replace(/\r\n/g, '\n').trimEnd();
const roleKey = (value) => value?.trim().toLowerCase().replace(/\s+/g, '-');

function outcomeFrom(file) {
  const bytes = readFileSync(file);
  const row = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  if (!['accepted', 'rework', 'rejected'].includes(row.result) || !observedTime(row.at)) {
    throw new Error('Missing or invalid ordinary outcome receipt');
  }
  return { ...row, outcome_id: hash(bytes), host_verdict: row.result, observed_utc: row.at };
}

function fromOutcome(input, source) {
  if (!source) throw new Error('Live outcome needs its original receipt');
  const row = outcomeFrom(source);
  const instant = (value) => observedTime(value)?.replace(/(\.\d*?)0+Z$/, '$1Z');
  if ((input.observed_utc != null && instant(input.observed_utc) !== instant(row.at)) ||
      (input.host_verdict != null && input.host_verdict !== row.result) ||
      (input.outcome_id != null && input.outcome_id !== row.outcome_id)) {
    throw new Error('Host outcome disagrees with the source receipt');
  }
  return { ...input, outcome_id: row.outcome_id, host_verdict: row.result, observed_utc: row.at };
}

function receipt(event, input) {
  if (!input || typeof input !== 'object') throw new Error('Expected a receipt object');
  const task_id = need(input.task_id, 'task_id');
  const attempt_id = need(input.attempt_id, 'attempt_id');
  const candidate_sha256 = need(input.candidate_sha256, 'candidate_sha256', sha256);
  const identity = { task_id, attempt_id, candidate_sha256, observed_utc: observedTime(input.observed_utc) };
  if (event === 'dispatch') {
    if (!Array.isArray(input.action_tags) || !input.action_tags.length) throw new Error('Expected action_tags');
    return { ...identity, parent_thread_id: need(input.parent_thread_id, 'parent_thread_id'),
      handoff_sha256: need(input.handoff_sha256, 'handoff_sha256', sha256),
      capability: need(input.capability, 'capability'),
      action_tags: [...new Set(input.action_tags.map((tag) => need(tag, 'action tag')))].sort(),
      ...(input.handoff_file_sha256 ? { handoff_file_sha256: need(input.handoff_file_sha256, 'handoff file hash', sha256) } : {}),
      task_type: need(input.task_type, 'task_type'), complexity: need(input.complexity, 'complexity'),
      role: need(input.role, 'role'), model: need(input.model, 'model'), effort: need(input.effort, 'effort') };
  }
  if (!sources.includes(input.evidence_source)) throw new Error('Invalid evidence_source');
  const native = { ...identity, parent_thread_id: need(input.parent_thread_id, 'parent_thread_id'),
    specialist_thread_id: need(input.specialist_thread_id, 'specialist_thread_id'),
    specialist_turn_id: need(input.specialist_turn_id, 'specialist_turn_id'), evidence_source: input.evidence_source };
  if (event === 'reply') {
    return { ...native, role: need(input.role, 'role'),
      ...(input.started_utc ? { started_utc: observedTime(input.started_utc) } : {}),
      model: input.model == null ? null : need(input.model, 'model'),
      effort: input.effort == null ? null : need(input.effort, 'effort'),
      specialist_verdict: input.specialist_verdict == null ? null : need(input.specialist_verdict, 'specialist_verdict') };
  }
  if (!hostVerdicts.includes(input.host_verdict)) throw new Error('Invalid host_verdict');
  return { ...native, outcome_id: need(input.outcome_id, 'outcome_id'), host_verdict: input.host_verdict,
    sendbacks: metric(input.sendbacks, 'sendbacks'), wait_seconds: metric(input.wait_seconds, 'wait_seconds') };
}

function capture(db, event, record) {
  const key = [record.task_id, record.attempt_id];
  const query = db.prepare('SELECT payload FROM specialist_evidence WHERE task = ? AND attempt = ? AND event = ?');
  const get = (kind) => JSON.parse(query.get(...key, kind)?.payload ?? 'null');
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = get(event);
    const payload = JSON.stringify(event === 'dispatch' && existing && record.handoff_file_sha256
      ? { ...record, observed_utc: existing.observed_utc } : record);
    if (existing && JSON.stringify(existing) !== payload) throw new Error('Receipt conflicts with recorded event');
    if (!existing && event !== 'dispatch') {
      const dispatch = get('dispatch');
      if (!dispatch || dispatch.candidate_sha256 !== record.candidate_sha256 ||
          dispatch.parent_thread_id !== record.parent_thread_id) throw new Error('Missing or mismatched dispatch');
      if (event === 'reply' && dispatch.role !== record.role) throw new Error('Reply role differs from dispatch');
      if (event === 'acceptance') {
        const reply = get('reply');
        if (!reply || ['specialist_thread_id', 'specialist_turn_id', 'evidence_source'].some((field) => reply[field] !== record[field])) {
          throw new Error('Acceptance does not match the recorded reply');
        }
      }
    }
    if (!existing) {
      const replyKey = event === 'reply' ? JSON.stringify([record.specialist_thread_id, record.specialist_turn_id]) : null;
      if (replyKey && db.prepare('SELECT 1 FROM specialist_evidence WHERE reply_key = ?').get(replyKey)) {
        throw new Error('Native reply already belongs to another attempt');
      }
      db.prepare('INSERT INTO specialist_evidence VALUES (?, ?, ?, ?, ?)').run(...key, event, payload, replyKey);
    }
    db.exec('COMMIT');
    return { capture: existing ? 'already-recorded' : 'recorded', event };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function withLedger(event, ledger, run) {
  let db;
  try {
    db = new DatabaseSync(ledger, { readOnly: event === 'report' });
    db.exec('PRAGMA busy_timeout = 3000');
    if (event === 'report') {
      const rows = db.prepare('SELECT event, payload FROM specialist_evidence ORDER BY rowid').all();
      return { capture: 'available', events: rows.map((row) => ({ event: row.event, ...JSON.parse(row.payload) })) };
    }
    db.exec('CREATE TABLE IF NOT EXISTS specialist_evidence (task TEXT, attempt TEXT, event TEXT, payload TEXT NOT NULL, reply_key TEXT UNIQUE, PRIMARY KEY (task, attempt, event))');
    return run(db);
  } catch (error) {
    // Only application validation messages are safe to report.
    const reason = error.code ?? (error instanceof SyntaxError ? 'invalid JSON receipt' : error.message);
    return { capture: 'unavailable', event, reason };
  } finally {
    db?.close();
  }
}


export function shadowEvidence(event, ledger, file, source) {
  return withLedger(event, ledger, (db) => {
    const input = JSON.parse(text(file));
    const record = event === 'acceptance' && input.evidence_source === 'live' ? fromOutcome(input, source) : input;
    return capture(db, event, receipt(event, record));
  });
}

function dispatchContext(file, packet, parent) {
  const bytes = readFileSync(file);
  const section = bytes.toString('utf8').replace(/\r\n/g, '\n')
    .match(/^## Shadow dispatch[ \t]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!section) throw new Error('Missing Shadow dispatch section');
  const input = {};
  for (const line of section[1].trim().split('\n')) {
    const field = /^- ([a-z][a-z0-9_]*): (.+)$/.exec(line);
    if (!field || Object.hasOwn(input, field[1])) throw new Error('Invalid Shadow dispatch field');
    input[field[1]] = field[2].trim();
  }
  const parent_thread_id = need(parent, 'Codex parent ID');
  const handoff_file_sha256 = hash(bytes);
  const marker = hash(JSON.stringify([parent_thread_id, input.task_id, input.attempt_id, handoff_file_sha256]));
  const marked = canonical(packet) + '\n\nToolkit shadow dispatch: ' + marker + '\n';
  const dispatch = receipt('dispatch', { ...input, action_tags: input.action_tags?.split(',').map((tag) => tag.trim()),
    parent_thread_id, handoff_file_sha256, handoff_sha256: hash(canonical(marked)), observed_utc: new Date().toISOString() });
  return { marked, dispatch };
}

export function prepareShadow(ledger, file, packet, parent) {
  const status = withLedger('dispatch', ledger, (db) => {
    const { marked, dispatch } = dispatchContext(file, packet, parent);
    return { ...capture(db, 'dispatch', dispatch), packet: marked, spawn_task_name: 'shadow_' + dispatch.handoff_sha256 };
  });
  return status;
}

function trace(root, thread) {
  const name = '-' + need(thread, 'Codex thread ID') + '.jsonl';
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(name));
  if (paths.length !== 1) throw new Error('Missing or ambiguous Codex session receipt');
  return text(join(paths[0].parentPath, paths[0].name)).split('\n').flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function exact(items, reason) {
  if (items.length !== 1) throw new Error(reason);
  return items[0];
}

function nativeReply(root, dispatch) {
  const parent = trace(root, dispatch.parent_thread_id);
  const metaParent = exact(parent.filter(({ type }) => type === 'session_meta'), 'Missing or ambiguous Codex parent identity');
  if (metaParent.payload?.id !== dispatch.parent_thread_id) throw new Error('Codex parent identity does not match dispatch');
  const calls = parent.filter(({ type, payload }) => {
    if (type !== 'response_item' || payload?.type !== 'function_call' || payload.name !== 'spawn_agent') return false;
    try {
      // Codex can encrypt the spawn message in its rollout. The task name stays visible.
      return JSON.parse(payload.arguments).task_name === 'shadow_' + dispatch.handoff_sha256;
    } catch {
      return false;
    }
  });
  const call = exact(calls, 'Missing or ambiguous native spawn for the checked packet').payload;
  const activity = parent.filter(({ type, payload }) =>
    type === 'event_msg' && payload?.type === 'item_completed' && payload.item?.type === 'SubAgentActivity')
    .map(({ payload }) => payload.item);
  const start = exact(activity.filter((item) => item.kind === 'started' && item.id === call.call_id),
    'Missing or ambiguous native start receipt');
  const specialist_thread_id = start.agent_thread_id;
  const stop = exact(activity.filter((item) => item.kind === 'completed' &&
    item.agent_thread_id === specialist_thread_id && item.id?.startsWith('subagent-completed-')),
    'Missing or ambiguous native completion receipt');
  const specialist_turn_id = stop.id.slice('subagent-completed-'.length);
  const child = trace(root, specialist_thread_id);
  const meta = exact(child.filter(({ type }) => type === 'session_meta'), 'Missing or ambiguous native identity').payload;
  const spawn = meta.source?.subagent?.thread_spawn;
  const role = roleKey(meta.agent_role ?? spawn?.agent_role);
  if (meta.id !== specialist_thread_id || spawn?.parent_thread_id !== dispatch.parent_thread_id || role !== dispatch.role) {
    throw new Error('Native specialist identity does not match dispatch');
  }
  const turn = child.filter(({ payload }) => payload?.turn_id === specialist_turn_id);
  const event = (kind) => exact(turn.filter(({ type, payload }) => type === 'event_msg' && payload.type === kind),
    'Missing or ambiguous native turn event');
  const started = event('task_started');
  const done = event('task_complete');
  const context = turn.find(({ type }) => type === 'turn_context')?.payload;
  const verdicts = [...(done.payload.last_agent_message ?? '').matchAll(/^EVAL .*?\bverdict=([A-Z][A-Z-]*)\b/gm)];
  return { ...dispatch, specialist_thread_id, specialist_turn_id, role, evidence_source: 'live',
    started_utc: started.timestamp, observed_utc: done.timestamp, model: context?.model, effort: context?.effort,
    specialist_verdict: verdicts.length === 1 ? verdicts[0][1] : null };
}

export function captureShadowOutcome(ledger, file, packet, parent, source, expectedHandoff, bind = false) {
  return withLedger('acceptance', ledger, (db) => {
    const { dispatch } = dispatchContext(file, packet, parent);
    const stored = db.prepare("SELECT payload FROM specialist_evidence WHERE task=? AND attempt=? AND event='dispatch'")
      .get(dispatch.task_id, dispatch.attempt_id);
    const existing = stored && JSON.parse(stored.payload);
    if (existing?.handoff_sha256 !== dispatch.handoff_sha256 || existing?.handoff_file_sha256 !== dispatch.handoff_file_sha256 ||
        existing?.parent_thread_id !== dispatch.parent_thread_id) throw new Error('Missing or changed checked dispatch');
    const outcome = outcomeFrom(source);
    if (outcome.handoff !== expectedHandoff ||
        ![dispatch.role, dispatch.role.replace(/^(?:cpd|toolkit)-/, '')].includes(roleKey(outcome.role))) {
      throw new Error('Host outcome does not match checked handoff and role');
    }
    db.exec('CREATE TABLE IF NOT EXISTS specialist_outcome_source (outcome_id TEXT PRIMARY KEY, task TEXT NOT NULL, attempt TEXT NOT NULL, handoff TEXT NOT NULL)');
    if (bind) db.prepare('INSERT OR IGNORE INTO specialist_outcome_source VALUES (?, ?, ?, ?)')
      .run(outcome.outcome_id, dispatch.task_id, dispatch.attempt_id, dispatch.handoff_sha256);
    const binding = db.prepare('SELECT task, attempt, handoff FROM specialist_outcome_source WHERE outcome_id=?').get(outcome.outcome_id);
    if (binding?.task !== dispatch.task_id || binding?.attempt !== dispatch.attempt_id ||
        binding?.handoff !== dispatch.handoff_sha256) throw new Error('Source receipt is not bound to this dispatch');
    const root = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions');
    const reply = nativeReply(root, dispatch);
    const native = capture(db, 'reply', receipt('reply', reply));
    const accepted = capture(db, 'acceptance', receipt('acceptance', { ...reply, ...outcome }));
    return { ...accepted, reply: native.capture };
  });
}

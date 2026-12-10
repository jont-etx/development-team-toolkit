import { readFileSync } from 'node:fs';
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
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new Error('Invalid observed_utc');
  }
  return new Date(value).toISOString();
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
      task_type: need(input.task_type, 'task_type'), complexity: need(input.complexity, 'complexity'),
      role: need(input.role, 'role'), model: need(input.model, 'model'), effort: need(input.effort, 'effort') };
  }
  if (!sources.includes(input.evidence_source)) throw new Error('Invalid evidence_source');
  const native = { ...identity, parent_thread_id: need(input.parent_thread_id, 'parent_thread_id'),
    specialist_thread_id: need(input.specialist_thread_id, 'specialist_thread_id'),
    specialist_turn_id: need(input.specialist_turn_id, 'specialist_turn_id'), evidence_source: input.evidence_source };
  if (event === 'reply') {
    return { ...native, role: need(input.role, 'role'),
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
    const payload = JSON.stringify(record);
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

export function shadowEvidence(event, ledger, file) {
  let db;
  try {
    const record = file ? receipt(event, JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))) : null;
    db = new DatabaseSync(ledger, { readOnly: event === 'report' });
    db.exec('PRAGMA busy_timeout = 3000');
    if (event === 'report') {
      const rows = db.prepare('SELECT event, payload FROM specialist_evidence ORDER BY rowid').all();
      return { capture: 'available', events: rows.map((row) => ({ event: row.event, ...JSON.parse(row.payload) })) };
    }
    db.exec('CREATE TABLE IF NOT EXISTS specialist_evidence (task TEXT, attempt TEXT, event TEXT, payload TEXT NOT NULL, reply_key TEXT UNIQUE, PRIMARY KEY (task, attempt, event))');
    return capture(db, event, record);
  } catch (error) {
    // Only application validation messages are safe to report.
    const reason = error.code ?? (error instanceof SyntaxError ? 'invalid JSON receipt' : error.message);
    return { capture: 'unavailable', event, reason };
  } finally {
    db?.close();
  }
}

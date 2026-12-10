import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { shadowEvidence } from '../plugins/development-team-toolkit/bin/specialist-evidence.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'toolkit-evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, 'shadow.sqlite');
  const identity = { task_id: 'case', attempt_id: 'attempt-1', candidate_sha256: 'a'.repeat(64), parent_thread_id: 'hub-1' };
  const dispatch = { ...identity, handoff_sha256: 'b'.repeat(64), capability: 'knowledge-system',
    action_tags: ['review', 'testing'], task_type: 'recheck', complexity: 'bounded',
    role: 'cpd-qa-code', model: 'gpt-6.1-terra', effort: 'high' };
  const reply = { ...identity, role: dispatch.role, specialist_thread_id: 'specialist-1',
    specialist_turn_id: 'turn-1', evidence_source: 'live', specialist_verdict: 'PARTIAL', transcript: 'private' };
  const acceptance = { ...reply, outcome_id: 'outcome-1', host_verdict: 'accepted-with-host-verification', sendbacks: 0 };
  const emit = (event, data, target = ledger) => {
    const file = join(dir, event + '.json');
    writeFileSync(file, JSON.stringify(data));
    return shadowEvidence(event, target, file);
  };
  return { dir, ledger, dispatch, reply, acceptance, emit, report: () => shadowEvidence('report', ledger).events };
}

test('exact dispatch, native reply and host acceptance survive a restart and count once', (t) => {
  const { ledger, dispatch, reply, acceptance, emit, report } = fixture(t);
  assert.equal(emit('dispatch', dispatch).capture, 'recorded');
  assert.match(emit('acceptance', acceptance).reason, /recorded reply/);
  assert.equal(emit('reply', reply).capture, 'recorded');
  assert.match(emit('acceptance', { ...acceptance, specialist_turn_id: 'wrong-turn' }).reason, /recorded reply/);
  assert.equal(emit('acceptance', acceptance).capture, 'recorded');
  const cli = fileURLToPath(new URL('../plugins/development-team-toolkit/bin/toolkit.mjs', import.meta.url));
  const reopened = JSON.parse(execFileSync(process.execPath, [cli, 'handoff', 'shadow', 'report', ledger], { encoding: 'utf8' }));
  assert.deepEqual(reopened.events, report());
  assert.equal(emit('reply', { ...reply, transcript: 'changed private content' }).capture, 'already-recorded');
  assert.equal(emit('acceptance', acceptance).capture, 'already-recorded');
  const [, specialist, host] = report();
  assert.equal(specialist.specialist_verdict, 'PARTIAL');
  assert.equal(specialist.model, null);
  assert.equal(host.host_verdict, 'accepted-with-host-verification');
  assert.equal(host.sendbacks, 0);
  assert.equal(host.wait_seconds, null);
  assert.equal(specialist.evidence_source, 'live');
  assert.ok(!('transcript' in specialist));
});

test('retry needs a different native receipt, keeps observed hold data and distinguishes replay', (t) => {
  const { dispatch, reply, acceptance, emit, report } = fixture(t);
  emit('dispatch', dispatch);
  emit('reply', reply);
  emit('acceptance', { ...acceptance, host_verdict: 'hold', sendbacks: 1, wait_seconds: 256.47 });
  const retry = { attempt_id: 'attempt-2' };
  emit('dispatch', { ...dispatch, ...retry });
  assert.match(emit('reply', { ...reply, ...retry }).reason, /another attempt/);
  const replay = { ...reply, ...retry, specialist_turn_id: 'turn-2', evidence_source: 'replay', specialist_verdict: 'PASS' };
  assert.equal(emit('reply', replay).capture, 'recorded');
  assert.equal(emit('acceptance', { ...replay, host_verdict: 'accepted', outcome_id: 'outcome-2' }).capture, 'recorded');
  const events = report();
  assert.deepEqual(events.filter(({ event }) => event === 'reply').map(({ evidence_source }) => evidence_source), ['live', 'replay']);
  assert.equal(events[2].wait_seconds, 256.47);
  assert.equal(events[2].sendbacks, 1);
});

test('unavailable capture returns a separate status and ordinary compact handoff still succeeds', (t) => {
  const { dir, dispatch, emit } = fixture(t);
  assert.equal(emit('dispatch', dispatch, join(dir, 'absent', 'ledger.sqlite')).capture, 'unavailable');
  const cli = fileURLToPath(new URL('../plugins/development-team-toolkit/bin/toolkit.mjs', import.meta.url));
  const handoff = join(dir, 'handoff.md');
  execFileSync('git', ['init', '--quiet', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'seed']);
  const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(handoff, '# Review\n\n## Decision\nCheck scope\n\n## Base revision\n' + base +
    '\n\n## Write scope\nNo writes\n\n## Pinned assets\nNone\n\n## Acceptance checks\n- Verify scope\n\n## Next owner\nqa-code\n');
  const checked = JSON.parse(execFileSync(process.execPath, [cli, 'handoff', 'check', handoff, '--format', 'compact'],
    { cwd: dir, encoding: 'utf8' }));
  assert.equal(checked.ok, true);
  assert.match(checked.packet, /No writes/);
});

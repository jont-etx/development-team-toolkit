import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const acceptance = { ...reply, host_verdict: 'accepted', sendbacks: 0 };
  const emit = (event, data, target = ledger, source) => {
    const file = join(dir, event + '.json');
    writeFileSync(file, JSON.stringify(data));
    if (!source && event === 'acceptance' && data.evidence_source === 'live') {
      source = join(dir, 'outcome.jsonl');
      writeFileSync(source, JSON.stringify({ result: data.host_verdict, at: '2026-12-10T19:15:46.362Z' }));
    }
    return shadowEvidence(event, target, file, source);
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
  assert.equal(host.host_verdict, 'accepted');
  assert.equal(host.sendbacks, 0);
  assert.equal(host.wait_seconds, null);
  assert.equal(specialist.evidence_source, 'live');
  assert.ok(!('transcript' in specialist));
});

test('retry needs a different native receipt, keeps observed hold data and distinguishes replay', (t) => {
  const { dispatch, reply, acceptance, emit, report } = fixture(t);
  emit('dispatch', dispatch);
  emit('reply', reply);
  emit('acceptance', { ...acceptance, host_verdict: 'rework', sendbacks: 1, wait_seconds: 256.47 });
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


test('live outcome uses the source clock and refuses a plausible conflicting time', (t) => {
  const { dir, ledger, dispatch, reply, acceptance, emit, report } = fixture(t);
  const source = join(dir, 'source.jsonl');
  const write = (at) => writeFileSync(source, JSON.stringify({ result: 'accepted', at }));
  emit('dispatch', dispatch);
  emit('reply', reply);
  for (const invalid of ['2026-12-10T19:15:46', '2026-02-30T19:15:46Z', '2026-12-10T24:00:00Z',
    '2026-12-10T19:15:46-00:00', '2026-12-10 19:15:46-06:00', '2026-12-10T19:15:46+06:60']) {
    write(invalid);
    assert.match(emit('acceptance', acceptance, ledger, source).reason, /source timestamp/);
  }
  write('2026-12-10T19:15:46.362Z');
  assert.match(emit('acceptance', { ...acceptance, observed_utc: '2026-12-11T01:15:46.0000000Z' }, ledger, source).reason, /disagrees/);
  assert.match(emit('acceptance', { ...acceptance, host_verdict: 'rejected' }, ledger, source).reason, /disagrees/);
  assert.equal(report().length, 2);
  write('2026-12-10T19:15:46.362123-06:00');
  assert.equal(emit('acceptance', { ...acceptance, observed_utc: '2026-12-11T01:15:46.362123Z' }, ledger, source).capture, 'recorded');
  assert.equal(report()[2].observed_utc, '2026-12-11T01:15:46.362123Z');
  assert.equal(emit('acceptance', acceptance, ledger, source).capture, 'already-recorded');
});

test('normal handoff and outcome join exact native Codex events and fail independently', (t) => {
  const { dir, ledger, dispatch, report } = fixture(t);
  const cli = fileURLToPath(new URL('../plugins/development-team-toolkit/bin/toolkit.mjs', import.meta.url));
  const sessions = join(dir, 'sessions', '2026', '12', '10');
  mkdirSync(sessions, { recursive: true });
  const file = 'handoff.md';
  const env = { ...process.env, CODEX_HOME: dir, CODEX_THREAD_ID: 'hub-1', DEV_TEAM_SHADOW_LEDGER: ledger };
  const run = (args, runtime = env) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {
    cwd: dir, encoding: 'utf8', env: runtime,
  }));
  execFileSync('git', ['init', '--quiet', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-qm', 'seed']);
  const base = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const build = (attempt) => '# Review\n\n## Decision\nCheck scope\n\n## Base revision\n' + base +
    '\n\n## Write scope\nNo writes\n\n## Pinned assets\nNone\n\n## Acceptance checks\n- Verify scope\n\n## Next owner\nqa-code\n' +
    '\n## Shadow dispatch\n- task_id: case\n- attempt_id: ' + attempt + '\n- candidate_sha256: ' + dispatch.candidate_sha256 +
    '\n- capability: knowledge-system\n- action_tags: review, testing\n- task_type: recheck\n- complexity: bounded' +
    '\n- role: cpd-qa-code\n- model: planned-model\n- effort: high\n';
  writeFileSync(join(dir, file), build('attempt-1'));
  const check = () => run(['handoff', 'check', file, '--format', 'compact']);
  const outcomeArgs = ['eval', 'outcome', file, '--role', 'qa-code', '--result', 'rework', '--evals-dir', 'evals'];
  const outcome = () => run(outcomeArgs);
  const start = check();
  assert.equal(start.shadow.capture, 'recorded', start.shadow.reason);
  assert.equal(check().shadow.capture, 'already-recorded');
  assert.equal(start.shadow.spawn_task_name, 'shadow_' + report()[0].handoff_sha256);
  assert.equal(outcome().shadow.capture, 'unavailable');
  const lines = (thread, rows) => writeFileSync(join(sessions, 'rollout-' + thread + '.jsonl'),
    rows.map((row) => JSON.stringify(row)).join('\n'));
  const parentRows = (task_name) => [
    { type: 'session_meta', payload: { id: 'hub-1' } },
    { type: 'response_item', payload: { type: 'function_call', name: 'spawn_agent', call_id: 'call-1', arguments: JSON.stringify({ task_name, message: "opaque native payload" }) } },
    ...[['started', 'call-1'], ['completed', 'subagent-completed-turn-1']].map(([kind, id]) => ({
      type: 'event_msg', payload: { type: 'item_completed',
        item: { type: 'SubAgentActivity', kind, id, agent_thread_id: 'specialist-1' } },
    })),
  ];
  lines('hub-1', parentRows('different_attempt'));
  assert.equal(outcome().shadow.capture, 'unavailable');
  lines('hub-1', parentRows(start.shadow.spawn_task_name));
  const child = (parent) => [
    { type: 'session_meta', payload: { id: 'specialist-1', source: { subagent: {
      thread_spawn: { parent_thread_id: parent, agent_role: 'CPD QA Code' },
    } } } },
    { type: 'event_msg', timestamp: '2020-12-31T23:59:59.012Z', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { type: 'turn_context', payload: { turn_id: 'turn-1', model: 'actual-model' } },
    { type: 'event_msg', timestamp: '2021-01-01T00:00:00.321Z', payload: {
      type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'Private text\nEVAL role=QA Code verdict=HOLD',
    } },
  ];
  lines('specialist-1', child('other-parent'));
  assert.equal(outcome().shadow.capture, 'unavailable');
  lines('specialist-1', child('hub-1'));

  const finished = outcome();
  assert.equal(finished.shadow.capture, 'recorded', finished.shadow.reason);
  assert.equal(finished.shadow.reply, 'recorded');
  const source = JSON.parse(readFileSync(join(dir, finished.file), 'utf8'));
  const [planned, native, actual] = report();
  assert.equal(planned.model, 'planned-model');
  assert.equal(native.model, 'actual-model');
  assert.equal(native.effort, null);
  assert.equal(native.started_utc, '2020-12-31T23:59:59.012Z');
  assert.equal(native.observed_utc, '2021-01-01T00:00:00.321Z');
  assert.equal(native.specialist_verdict, 'HOLD');
  assert.equal(actual.observed_utc, source.at);
  assert.equal(actual.host_verdict, 'rework');
  assert.equal(actual.sendbacks, null);
  assert.equal(actual.wait_seconds, null);
  assert.ok(!JSON.stringify(report()).includes('Private text'));

  const duplicate = run(['handoff', 'shadow', 'sync', file, finished.file]);
  assert.equal(duplicate.capture, 'already-recorded');
  assert.equal(duplicate.reply, 'already-recorded');
  assert.equal(report().length, 3);
  writeFileSync(join(dir, file), build('attempt-2'));
  const retry = check();
  assert.equal(retry.shadow.capture, 'recorded');
  assert.match(run(['handoff', 'shadow', 'sync', file, finished.file]).reason, /not bound/);
  lines('hub-1', parentRows(retry.shadow.spawn_task_name));
  assert.match(outcome().shadow.reason, /another attempt/);
  const unavailable = { ...env, DEV_TEAM_SHADOW_LEDGER: join(dir, 'absent', 'bad') };
  const broken = run(['handoff', 'check', file, '--format', 'compact'], unavailable);
  assert.equal(broken.ok, true);
  assert.match(broken.packet, /No writes/);
  assert.ok(!broken.packet.includes('Toolkit shadow dispatch:'));
  assert.equal(broken.shadow.capture, 'unavailable');
  const failedOutcome = run(outcomeArgs, unavailable);
  assert.equal(failedOutcome.result, 'rework');
  assert.equal(failedOutcome.shadow.capture, 'unavailable');
  assert.equal(JSON.parse(readFileSync(join(dir, failedOutcome.file), 'utf8')).result, 'rework');
  writeFileSync(join(dir, file), '# Missing sections');
  assert.equal(outcome().shadow.capture, 'unavailable');
});

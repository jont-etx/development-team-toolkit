import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../plugins/development-team-toolkit/bin/toolkit.mjs', import.meta.url));
const windows = 'resource:local-odoo-isolated';
const pop = 'resource:pop-odoo-slot-1';
const supervisor = 'a'.repeat(64);
const candidate = 'b'.repeat(40);

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'toolkit-routing-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', cwd]).status, 0);
  const invoke = (args, input = '') => spawnSync(process.execPath, [cli, 'coordinate', ...args],
    { cwd, input, encoding: 'utf8', windowsHide: true });
  const run = (args, input) => {
    const result = invoke(args, input);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const request = (owner, ...resources) => run(['request', owner, ...resources]);
  const routed = (owner, routes, dependsOn = []) => run(['request-routed', owner,
    JSON.stringify({ candidate, routes, dependsOn })]);
  const claim = (ticket) => run(['claim', ticket.id], ticket.capability);
  const release = (ticket, hold) => run(['release', ticket.id, '--generation=' + hold.generation], ticket.capability);
  return { run, invoke, request, routed, claim, release };
}

test('queued live claims reconsider an opened alternate and retain ticket order', async (t) => {
  const f = await fixture(t);
  const maintenance = f.request('maintenance', 'resource:test-runner');
  assert.equal(f.claim(maintenance).state, 'held');
  const occupyingPop = f.request('pop-running', pop);
  const held = f.claim(occupyingPop);
  assert.equal(held.state, 'held');
  const first = f.routed('first', [windows, pop]);
  const second = f.routed('second', [pop]);
  assert.equal(f.claim(first).state, 'queued');
  f.release(occupyingPop, held);
  assert.equal(f.claim(second).state, 'queued');
  const won = f.claim(first);
  assert.equal(won.resource, pop);
  assert.equal(won.state, 'held');
  assert.equal(f.claim(first).generation, won.generation);
});

test('a Critical dependent yields to its prerequisite without exposing supervisor authority', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const ordinary = f.routed('ordinary', [pop]);
  const prerequisite = f.routed('prerequisite', [pop]);
  const dependent = f.routed('dependent', [pop], [prerequisite.id]);
  const approval = ['approve-routed-priority', dependent.id, candidate, 'fixture-owner-decision'];
  assert.notEqual(f.invoke(approval, dependent.capability).status, 0);
  f.run(approval, supervisor);
  assert.equal(f.claim(dependent).reason, 'prerequisite-pending');
  assert.equal(f.claim(ordinary).state, 'queued');
  const held = f.claim(prerequisite);
  assert.equal(held.state, 'held');
  f.release(prerequisite, held);
  assert.equal(f.claim(dependent).reason, 'prerequisite-unverified');
  f.run(['verify-routed-result', prerequisite.id, String(held.generation), candidate, 'c'.repeat(64)], supervisor);
  assert.equal(f.claim(dependent).state, 'held');
});
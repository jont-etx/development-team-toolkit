import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  return { cwd, run, invoke, request, routed, claim, release };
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
test('five routine grants can coexist with staging and a sixth queues', async (t) => {
  const f = await fixture(t);
  const routes = [windows, ...[1, 2, 3].map((n) => 'resource:pop-odoo-slot-' + n)];
  const staged = f.request('stage', 'resource:staging');
  const stageHold = f.claim(staged);
  assert.equal(stageHold.state, 'held');
  const active = routes.concat(windows).map((resource, index) => {
    const ticket = f.routed('routine-' + index, [resource]);
    const hold = f.claim(ticket);
    assert.equal(hold.state, 'held');
    assert.equal(hold.resource, resource);
    return { ticket, hold };
  });
  const last = f.routed('waiting', routes);
  assert.equal(f.claim(last).state, 'queued');
  const { ticket, hold } = active[2];
  f.release(ticket, hold);
  assert.deepEqual(f.run(['claim', last.id, windows], last.capability),
    { state: 'queued', reason: 'assigned-elsewhere', resource: hold.resource });
  const firstOffer = f.run(['status']).requests.find(({ id }) => id === last.id).routing.offered_resource;
  assert.equal(firstOffer, hold.resource);
  assert.equal(f.run(['claim', last.id, hold.resource], last.capability).resource, hold.resource);
  assert.equal(f.claim(staged).generation, stageHold.generation);
});

test('fixed requests respect routed order and Windows maintenance drains independently', async (t) => {
  const f = await fixture(t);
  const routed = f.routed('routed', [pop]);
  const fixed = f.request('fixed', pop);
  assert.equal(f.claim(fixed).state, 'queued');
  const hold = f.claim(routed);
  f.release(routed, hold);
  assert.equal(f.claim(fixed).state, 'held');
  const maintenance = f.request('maintenance', 'resource:local-odoo');
  const next = f.routed('next', [windows, 'resource:pop-odoo-slot-2']);
  assert.equal(f.claim(next).resource, 'resource:pop-odoo-slot-2');
  assert.equal(f.claim(maintenance).state, 'held');
});

test('supervisor can requeue a clean generation behind a new prerequisite', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const first = f.routed('first', [pop]);
  const hold = f.claim(first);
  const cycle = f.routed('cycle', [pop], [first.id]);
  const dependency = f.routed('dependency', [pop]);
  const checkpoint = join(f.cwd, 'checkpoint.json');
  const proof = { request: first.id, generation: hold.generation, candidate, resources: { [pop]: 'fixture-stopped' } };
  await writeFile(checkpoint, JSON.stringify({ ...proof, generation: hold.generation + 1 }));
  const requeue = (ticket) => ['requeue-routed', first.id, String(hold.generation), JSON.stringify([ticket.id]), checkpoint];
  assert.notEqual(f.invoke(requeue(dependency), supervisor).status, 0);
  await writeFile(checkpoint, JSON.stringify(proof));
  assert.notEqual(f.invoke(requeue(dependency), first.capability).status, 0);
  assert.notEqual(f.invoke(requeue(cycle), supervisor).status, 0);
  assert.equal(f.run(requeue(dependency), supervisor).state, 'queued');
  assert.equal(f.claim(first).reason, 'prerequisite-pending');
  const prerequisite = f.claim(dependency);
  f.release(dependency, prerequisite);
  assert.notEqual(f.invoke(['verify-routed-result', dependency.id, String(prerequisite.generation),
    'e'.repeat(40), 'f'.repeat(64)], supervisor).status, 0);
  f.run(['verify-routed-result', dependency.id, String(prerequisite.generation), candidate, 'f'.repeat(64)], supervisor);
  const resumed = f.claim(first);
  assert.equal(resumed.state, 'held');
  assert.notEqual(resumed.generation, hold.generation);
  assert.notEqual(f.invoke(['release', first.id, '--generation=' + hold.generation], first.capability).status, 0);
});

test('concurrent claims yield one grant and legacy views cannot check or change routed grants', async (t) => {
  const f = await fixture(t);
  const first = f.routed('first', [pop]);
  const second = f.routed('second', [pop]);
  const subprocess = promisify(execFile);
  const claim = (ticket) => {
    const child = subprocess(process.execPath, [cli, 'coordinate', 'claim', ticket.id, pop],
      { cwd: f.cwd, windowsHide: true });
    child.child.stdin.end(ticket.capability);
    return child.then(({ stdout }) => JSON.parse(stdout));
  };
  const [later, earlier] = await Promise.all([claim(second), claim(first)]);
  assert.equal(later.state, 'queued');
  assert.equal(earlier.state, 'held');
  const db = new DatabaseSync(join(f.cwd, '.git', 'development-team-coordinator.sqlite'));
  try {
    for (const legacy of ['requests', 'coordinator_requests', 'coordinator_grants', 'coordinator_grants_v5', 'coordinator_grants_v6']) {
      assert.equal(db.prepare('SELECT id FROM ' + legacy + ' WHERE id = ?').get(first.id), undefined, legacy);
      assert.throws(() => db.prepare('UPDATE ' + legacy + " SET state = 'released'").run(), /cannot modify .*view/);
    }
  } finally {
    db.close();
  }
});

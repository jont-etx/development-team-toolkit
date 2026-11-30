import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// An inherited Git override would point the Coordinator at a store outside the temporary fixture.
assert.deepEqual(['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE'].filter((name) => process.env[name]), []);

const cli =fileURLToPath(new URL('../plugins/development-team-toolkit/bin/toolkit.mjs', import.meta.url));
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

test('withdrawing a queued Windows offer frees it and keeps the same ticket for Pop', async (t) => {
  const f = await fixture(t);
  const popBusy = f.request('pop-running', pop);
  const popHold = f.claim(popBusy);
  const windowsBusy = f.routed('windows-running', [windows]);
  assert.equal(f.claim(windowsBusy).resource, windows);
  const prerequisite = f.routed('prerequisite', ['resource:pop-odoo-slot-2']);
  const prerequisiteHold = f.claim(prerequisite);
  f.run(['authority-init'], supervisor);
  f.release(prerequisite, prerequisiteHold);
  f.run(['verify-routed-result', prerequisite.id, String(prerequisiteHold.generation), candidate, 'c'.repeat(64)], supervisor);
  const first = f.routed('first', [pop, windows], [prerequisite.id]);
  const next = f.routed('next', [windows]);
  const snapshot = () => {
    const db = new DatabaseSync(join(f.cwd, '.git', 'development-team-coordinator.sqlite'));
    try {
      return {
        grants: db.prepare('SELECT * FROM coordinator_grants_v7 ORDER BY sequence').all(),
        jobs: db.prepare('SELECT * FROM coordinator_routed_jobs ORDER BY id').all().map((job) => ({ ...job })),
        schema: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
        version: db.prepare('PRAGMA user_version').get().user_version,
        audits: db.prepare("SELECT request_id, detail FROM coordinator_audit WHERE event = 'withdraw-routed-route'").all(),
      };
    } finally {
      db.close();
    }
  };
  const offered = (ticket) => f.run(['status']).requests.find(({ id }) => id === ticket.id).routing.offered_resource;
  assert.equal(offered(first), windows);
  assert.equal(f.claim(next).reason, 'capacity');
  const before = snapshot();
  const withdraw = ['withdraw-routed-route', first.id, windows];
  assert.deepEqual(f.run(withdraw, first.capability), { state: 'queued', routes: [pop] });
  const after = snapshot();
  assert.deepEqual(after.grants, before.grants);
  assert.deepEqual(after.jobs, before.jobs.map((job) => job.id === first.id
    ? { ...job, routes: JSON.stringify([pop]) } : job));
  assert.deepEqual(after.schema, before.schema);
  assert.equal(after.version, before.version);
  assert.deepEqual(after.audits.map((row) => ({ ...row, detail: JSON.parse(row.detail) })),
    [{ request_id: first.id, detail: { resource: windows, routes: [pop] } }]);
  assert.deepEqual(f.run(withdraw, first.capability), { state: 'queued', routes: [pop] });
  assert.deepEqual(snapshot(), after);

  assert.equal(offered(first), undefined);
  assert.equal(offered(next), windows);
  assert.equal(f.claim(next).resource, windows);
  assert.equal(f.claim(first).state, 'queued');
  f.release(popBusy, popHold);
  const won = f.claim(first);
  assert.equal(won.state, 'held');
  assert.equal(won.resource, pop);
  assert.equal(f.run(['check-held', first.id, pop, candidate], first.capability).generation, won.generation);
});

test('route withdrawal keeps priority order and refuses other credentials, routes and ticket states', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const second = 'resource:pop-odoo-slot-2';
  const ticket = f.routed('ticket', [second, windows, pop]);
  const other = f.routed('other', [pop]);
  const refused = (id, resource, capability, message) => {
    const result = f.invoke(['withdraw-routed-route', id, resource], capability);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
  };
  refused(ticket.id, windows, other.capability, /Invalid request credentials/);
  refused(ticket.id, windows, supervisor, /Invalid request credentials/);
  refused(ticket.id, 'resource:staging', ticket.capability, /listed routine route/);
  refused(ticket.id, 'resource:pop-odoo-slot-3', ticket.capability, /listed routine route/);
  assert.deepEqual(f.run(['withdraw-routed-route', ticket.id, windows], ticket.capability).routes, [second, pop]);
  assert.deepEqual(f.run(['withdraw-routed-route', ticket.id, second], ticket.capability).routes, [pop]);
  assert.deepEqual(f.run(['withdraw-routed-route', ticket.id, pop], ticket.capability), { state: 'queued', routes: [] });
  assert.deepEqual(f.claim(ticket), { state: 'queued', reason: 'no-eligible-route' });
  const row = f.run(['status']).requests.find(({ id }) => id === ticket.id);
  assert.equal(row.state, 'queued');
  assert.deepEqual(row.routing.routes, []);

  const fixed = f.request('fixed', pop);
  refused(fixed.id, pop, fixed.capability, /queued routed ticket/);
  assert.equal(f.claim(other).state, 'held');
  refused(other.id, pop, other.capability, /queued routed ticket/);
  f.run(['cancel', ticket.id], ticket.capability);
  refused(ticket.id, windows, ticket.capability, /queued routed ticket/);
});

function sql(f, work) {
  const db = new DatabaseSync(join(f.cwd, '.git', 'development-team-coordinator.sqlite'));
  try {
    return work(db);
  } finally {
    db.close();
  }
}

const stored = (f) => sql(f, (db) => ({
  grants: db.prepare('SELECT * FROM coordinator_grants_v7 ORDER BY sequence').all(),
  jobs: db.prepare('SELECT * FROM coordinator_routed_jobs ORDER BY id').all().map((job) => ({ ...job })),
  schema: db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all(),
  version: db.prepare('PRAGMA user_version').get().user_version,
  audits: db.prepare('SELECT * FROM coordinator_audit ORDER BY sequence').all(),
}));

const availability = (f, ticket, routes) => f.run(['set-routed-availability', ticket.id, JSON.stringify(routes)], ticket.capability);
const routingOf = (f, ticket) => f.run(['status']).requests.find(({ id }) => id === ticket.id).routing;

test('availability fails over in both directions and recovers on the same queued ticket', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const prerequisite = f.routed('prerequisite', ['resource:pop-odoo-slot-2']);
  const prerequisiteHold = f.claim(prerequisite);
  f.release(prerequisite, prerequisiteHold);
  f.run(['verify-routed-result', prerequisite.id, String(prerequisiteHold.generation), candidate, 'c'.repeat(64)], supervisor);
  const first = f.routed('first', [pop, windows], [prerequisite.id]);
  const next = f.routed('next', [pop, windows]);
  const before = stored(f);
  const onlyRoutesChanged = (routes) => {
    const after = stored(f);
    assert.deepEqual(after.grants, before.grants);
    assert.deepEqual(after.jobs, before.jobs.map((job) => job.id === first.id
      ? { ...job, routes: JSON.stringify(routes) } : job));
    assert.deepEqual(after.schema, before.schema);
    assert.equal(after.version, before.version);
  };
  for (const [up, down] of [[windows, pop], [pop, windows]]) {
    assert.deepEqual(availability(f, first, [up]), { state: 'queued', routes: [up] });
    onlyRoutesChanged([up]);
    assert.equal(routingOf(f, first).offered_resource, up);
    assert.equal(routingOf(f, next).offered_resource, down);
    // The offer for the other host predates this change and must not be claimable.
    assert.deepEqual(f.run(['claim', first.id, down], first.capability),
      { state: 'queued', reason: 'assigned-elsewhere', resource: up });
    onlyRoutesChanged([up]);
    // Input order is ignored: restored routes keep their admitted order.
    assert.deepEqual(availability(f, first, [windows, pop]), { state: 'queued', routes: [pop, windows] });
    onlyRoutesChanged([pop, windows]);
    assert.equal(routingOf(f, first).offered_resource, pop);
  }
  assert.deepEqual(stored(f).audits.slice(before.audits.length)
    .map((row) => [row.event, row.request_id, JSON.parse(row.detail)]),
  [[windows], [pop, windows], [pop], [pop, windows]]
    .map((routes) => ['set-routed-availability', first.id, { routes }]));
  availability(f, first, [windows]);
  const won = f.run(['claim', first.id, windows], first.capability);
  assert.equal(won.state, 'held');
  assert.equal(f.run(['check-held', first.id, windows, candidate], first.capability).generation, won.generation);
});

test('zero and one available host wait without blocking others, then recover', async (t) => {
  const f = await fixture(t);
  const first = f.routed('first', [pop, windows]);
  const next = f.routed('next', [pop]);
  assert.equal(routingOf(f, first).offered_resource, windows);
  assert.deepEqual(availability(f, first, []), { state: 'queued', routes: [] });
  assert.deepEqual(f.run(['claim', first.id, pop], first.capability), { state: 'queued', reason: 'no-eligible-route' });
  assert.deepEqual(f.claim(first), { state: 'queued', reason: 'no-eligible-route' });
  assert.equal(routingOf(f, next).offered_resource, pop);
  assert.deepEqual(availability(f, first, [pop]).routes, [pop]);
  assert.equal(routingOf(f, first).offered_resource, pop);
  assert.equal(routingOf(f, next).offered_resource, undefined);
  assert.deepEqual(availability(f, first, [windows, pop]).routes, [pop, windows]);
  assert.equal(f.claim(first).resource, windows);
  assert.equal(f.claim(next).resource, pop);
});

test('availability changes write nothing when the set is unchanged', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  const before = stored(f);
  assert.deepEqual(availability(f, ticket, [windows, pop]), { state: 'queued', routes: [pop, windows] });
  assert.deepEqual(stored(f), before);
  availability(f, ticket, []);
  const empty = stored(f);
  assert.deepEqual(availability(f, ticket, []), { state: 'queued', routes: [] });
  assert.deepEqual(stored(f), empty);
});

test('availability refuses other credentials, invalid sets, withdrawn routes and ticket states', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const second = 'resource:pop-odoo-slot-2';
  const ticket = f.routed('ticket', [pop, windows]);
  const other = f.routed('other', [second]);
  const refused = (id, input, capability, message) => {
    const before = stored(f);
    const result = f.invoke(['set-routed-availability', id, input], capability);
    assert.notEqual(result.status, 0, input);
    assert.match(result.stderr, message);
    assert.deepEqual(stored(f), before);
  };
  const subset = /subset of the admitted routes/;
  const queued = /queued routed ticket/;
  const one = JSON.stringify([pop]);
  refused(ticket.id, one, other.capability, /Invalid request credentials/);
  refused(ticket.id, one, supervisor, /Invalid request credentials/);
  refused(ticket.id, one, '', /Invalid request credentials/);
  refused('00000000-0000-4000-8000-000000000000', one, ticket.capability, /Invalid request credentials/);
  refused('not-an-id', one, ticket.capability, /Invalid request credentials/);
  for (const input of ['not-json', '{}', 'null', '"' + pop + '"', JSON.stringify([second]),
    JSON.stringify([pop, 'resource:staging']), JSON.stringify(['resource:unknown']), JSON.stringify([1]),
    JSON.stringify([[pop]]), JSON.stringify([pop, pop])]) {
    refused(ticket.id, input, ticket.capability, subset);
  }

  f.run(['withdraw-routed-route', ticket.id, windows], ticket.capability);
  refused(ticket.id, JSON.stringify([windows]), ticket.capability, /withdrawn route cannot be restored/);
  refused(ticket.id, JSON.stringify([pop, windows]), ticket.capability, /withdrawn route cannot be restored/);
  assert.deepEqual(availability(f, ticket, []).routes, []);
  assert.deepEqual(availability(f, ticket, [pop]).routes, [pop]);
  // Withdrawal history belongs to one ticket.
  const fresh = f.routed('fresh', [pop, windows]);
  availability(f, fresh, [pop]);
  assert.deepEqual(availability(f, fresh, [pop, windows]).routes, [pop, windows]);

  const fixed = f.request('fixed', pop);
  refused(fixed.id, one, fixed.capability, queued);
  const hold = f.claim(ticket);
  assert.equal(hold.state, 'held');
  refused(ticket.id, '[]', ticket.capability, queued);
  refused(ticket.id, one, ticket.capability, queued);
  assert.equal(f.claim(ticket).generation, hold.generation);
  f.release(ticket, hold);
  refused(ticket.id, one, ticket.capability, queued);
  f.run(['cancel', other.id], other.capability);
  refused(other.id, '[]', other.capability, queued);
});

test('availability denies a ticket whose admitted routes are no longer recorded', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  availability(f, ticket, [pop]);
  const denied = () => {
    const before = stored(f);
    for (const routes of [[], [pop], [pop, windows]]) {
      const result = f.invoke(['set-routed-availability', ticket.id, JSON.stringify(routes)], ticket.capability);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Admitted routes are not recorded/);
    }
    assert.deepEqual(stored(f), before);
  };
  const where = "WHERE event = 'request-routed' AND request_id = ?";
  sql(f, (db) => db.prepare("UPDATE coordinator_audit SET detail = '{}' " + where).run(ticket.id));
  denied();
  sql(f, (db) => db.prepare('DELETE FROM coordinator_audit ' + where).run(ticket.id));
  denied();
});

const second = 'resource:pop-odoo-slot-2';
const admission = "WHERE event = 'request-routed' AND request_id = ?";
const ready = (f, owner, routes, availableRoutes, dependsOn = []) => f.run(['request-routed', owner,
  JSON.stringify({ candidate, routes, dependsOn, availableRoutes })]);
const newAudits = (f, before) => stored(f).audits.slice(before.audits.length)
  .map((row) => [row.event, row.request_id, JSON.parse(row.detail)]);

test('status reports declared and withdrawn routes only from the audit', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [second, windows, pop]);
  const untouched = f.routed('untouched', [pop]);
  const fixed = f.request('fixed', 'resource:runner');
  assert.deepEqual(routingOf(f, ticket).declared_routes, [second, windows, pop]);
  assert.equal(Object.hasOwn(routingOf(f, ticket), 'withdrawn_routes'), false);
  assert.equal(routingOf(f, fixed), undefined);

  availability(f, ticket, []);
  assert.deepEqual(routingOf(f, ticket).routes, []);
  assert.deepEqual(routingOf(f, ticket).declared_routes, [second, windows, pop]);
  assert.equal(Object.hasOwn(routingOf(f, ticket), 'withdrawn_routes'), false);

  // Withdrawn routes keep the order in which they were withdrawn.
  f.run(['withdraw-routed-route', ticket.id, pop], ticket.capability);
  availability(f, ticket, [windows]);
  f.run(['withdraw-routed-route', ticket.id, second], ticket.capability);
  const before = stored(f);
  assert.deepEqual(routingOf(f, ticket).declared_routes, [second, windows, pop]);
  assert.deepEqual(routingOf(f, ticket).withdrawn_routes, [pop, second]);
  assert.deepEqual(routingOf(f, untouched).declared_routes, [pop]);
  assert.equal(Object.hasOwn(routingOf(f, untouched), 'withdrawn_routes'), false);
  assert.deepEqual(stored(f), before);

  for (const damage of ["UPDATE coordinator_audit SET detail = '{}' ", 'DELETE FROM coordinator_audit ']) {
    sql(f, (db) => db.prepare(damage + admission).run(ticket.id));
    const routing = routingOf(f, ticket);
    assert.equal(Object.hasOwn(routing, 'declared_routes'), false, damage);
    assert.deepEqual(routing.routes, [windows]);
    assert.deepEqual(routing.withdrawn_routes, [pop, second]);
    assert.deepEqual(routingOf(f, untouched).declared_routes, [pop]);
  }
});

test('status reads route history only while a routed ticket is queued or held', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  f.run(['withdraw-routed-route', ticket.id, windows], ticket.capability);
  const held = f.claim(ticket);
  assert.deepEqual(routingOf(f, ticket).declared_routes, [pop, windows]);
  assert.deepEqual(routingOf(f, ticket).withdrawn_routes, [windows]);
  f.release(ticket, held);
  const routing = routingOf(f, ticket);
  assert.deepEqual(routing.routes, [pop]);
  assert.equal(Object.hasOwn(routing, 'declared_routes'), false);
  assert.equal(Object.hasOwn(routing, 'withdrawn_routes'), false);
});

test('withdrawing a temporarily disabled route is permanent and audited once', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  availability(f, ticket, [pop]);
  const before = stored(f);
  const withdraw = ['withdraw-routed-route', ticket.id, windows];
  assert.deepEqual(f.run(withdraw, ticket.capability), { state: 'queued', routes: [pop] });
  assert.deepEqual(newAudits(f, before),
    [['withdraw-routed-route', ticket.id, { resource: windows, routes: [pop] }]]);
  const after = stored(f);
  assert.deepEqual(after.jobs, before.jobs);
  assert.deepEqual(after.grants, before.grants);
  assert.deepEqual(f.run(withdraw, ticket.capability), { state: 'queued', routes: [pop] });
  assert.deepEqual(stored(f), after);

  const refused = (args, message) => {
    const result = f.invoke(args, ticket.capability);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.deepEqual(stored(f), after);
  };
  refused(['set-routed-availability', ticket.id, JSON.stringify([pop, windows])], /withdrawn route cannot be restored/);
  for (const undeclared of [second, 'resource:staging', 'resource:unknown']) {
    refused(['withdraw-routed-route', ticket.id, undeclared], /listed routine route/);
  }
});

test('without the admission audit only a currently listed route can be withdrawn', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  availability(f, ticket, [pop]);
  for (const damage of ["UPDATE coordinator_audit SET detail = '{}' ", 'DELETE FROM coordinator_audit ']) {
    sql(f, (db) => db.prepare(damage + admission).run(ticket.id));
    const before = stored(f);
    for (const route of [windows, second]) {
      const result = f.invoke(['withdraw-routed-route', ticket.id, route], ticket.capability);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /listed routine route/);
    }
    assert.deepEqual(stored(f), before);
  }
  assert.deepEqual(f.run(['withdraw-routed-route', ticket.id, pop], ticket.capability), { state: 'queued', routes: [] });
});

test('an initially unready ticket is never offered, then restores its declared routes', async (t) => {
  const f = await fixture(t);
  f.run(['status']);
  // Records every route list the job row ever holds, including values replaced inside one transaction.
  sql(f, (db) => db.exec(`CREATE TABLE seen_routes (id TEXT, routes TEXT);
    CREATE TRIGGER seen_insert AFTER INSERT ON coordinator_routed_jobs
      BEGIN INSERT INTO seen_routes VALUES (NEW.id, NEW.routes); END;
    CREATE TRIGGER seen_update AFTER UPDATE ON coordinator_routed_jobs
      BEGIN INSERT INTO seen_routes VALUES (NEW.id, NEW.routes); END;`));
  const before = stored(f);
  const ticket = ready(f, 'unready', [pop, windows], []);
  assert.deepEqual(Object.keys(ticket).sort(), ['capability', 'id', 'state']);
  assert.deepEqual(sql(f, (db) => db.prepare('SELECT id, routes FROM seen_routes').all().map((row) => ({ ...row }))),
    [{ id: ticket.id, routes: '[]' }]);
  const admitted = { candidate, routes: [pop, windows], dependsOn: [] };
  const sha256 = createHash('sha256').update(JSON.stringify(admitted)).digest('hex');
  assert.deepEqual(newAudits(f, before), [
    ['request-routed', ticket.id, admitted], ['route-admission-digest', ticket.id, { sha256 }],
  ]);
  const routing = routingOf(f, ticket);
  assert.deepEqual(routing.routes, []);
  assert.deepEqual(routing.declared_routes, [pop, windows]);
  assert.equal(routing.offered_resource, undefined);
  assert.equal(routing.waiting_for, 'no-eligible-route');
  for (const args of [['claim', ticket.id], ['claim', ticket.id, pop], ['claim', ticket.id, windows]]) {
    assert.deepEqual(f.run(args, ticket.capability), { state: 'queued', reason: 'no-eligible-route' });
  }
  const fixed = f.request('fixed', pop);
  const fixedHold = f.claim(fixed);
  assert.equal(fixedHold.state, 'held');
  f.release(fixed, fixedHold);
  assert.deepEqual(availability(f, ticket, [windows, pop]), { state: 'queued', routes: [pop, windows] });
  assert.equal(f.claim(ticket).state, 'held');
});

test('initial availability is normalized, offers only ready routes and defaults to all', async (t) => {
  const f = await fixture(t);
  const subset = ready(f, 'subset', [windows, second, pop], [pop, second]);
  assert.deepEqual(routingOf(f, subset).routes, [second, pop]);
  assert.deepEqual(routingOf(f, subset).declared_routes, [windows, second, pop]);
  assert.equal(routingOf(f, subset).offered_resource, second);
  assert.deepEqual(f.run(['claim', subset.id, windows], subset.capability),
    { state: 'queued', reason: 'assigned-elsewhere', resource: second });
  const full = ready(f, 'full', [windows, pop], [pop, windows]);
  assert.deepEqual(routingOf(f, full).routes, [windows, pop]);
  const legacy = f.routed('legacy', [pop, windows]);
  assert.deepEqual(routingOf(f, legacy).routes, [pop, windows]);
  assert.deepEqual(routingOf(f, legacy).declared_routes, [pop, windows]);
  assert.deepEqual(availability(f, subset, [pop, windows, second]).routes, [windows, second, pop]);
});

test('invalid initial availability is rejected with nothing written', async (t) => {
  const f = await fixture(t);
  const attempt = (routes, availableRoutes) => f.invoke(['request-routed', 'invalid',
    JSON.stringify({ candidate, routes, availableRoutes })]);
  const refused = (availableRoutes, routes = [pop, windows], message = /distinct subset of the declared routes/) => {
    const result = attempt(routes, availableRoutes);
    assert.notEqual(result.status, 0, JSON.stringify(availableRoutes));
    assert.match(result.stderr, message);
  };
  refused([second]);
  // Validation precedes the store, so a refusal in a fresh checkout creates nothing.
  assert.equal(existsSync(join(f.cwd, '.git', 'development-team-coordinator.sqlite')), false);
  f.routed('existing', [pop]);
  const before = stored(f);
  for (const value of [null, false, 0, '', pop, {}, [second], [pop, 'resource:staging'], [1], [null], [[pop]],
    [pop, pop], [pop, windows, pop]]) {
    refused(value);
  }
  refused([], [], /exact candidate, eligible routine resources/);
  assert.deepEqual(stored(f), before);
});

test('initial availability survives prerequisites, priority, requeue and verification', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const unready = ready(f, 'unready', [pop, windows], []);
  const dependent = ready(f, 'dependent', [second], [second], [unready.id]);
  f.run(['approve-routed-priority', dependent.id, candidate, 'fixture-owner-decision'], supervisor);
  assert.equal(f.claim(dependent).reason, 'prerequisite-pending');
  const prerequisite = ready(f, 'prerequisite', [pop, windows], [windows]);
  availability(f, unready, [pop]);
  const first = f.claim(unready);
  assert.equal(first.resource, pop);
  const checkpoint = join(f.cwd, 'checkpoint.json');
  await writeFile(checkpoint,
    JSON.stringify({ request: unready.id, generation: first.generation, candidate, resources: { [pop]: 'fixture-stopped' } }));
  assert.equal(f.run(['requeue-routed', unready.id, String(first.generation), JSON.stringify([prerequisite.id]), checkpoint],
    supervisor).state, 'queued');
  assert.deepEqual(routingOf(f, unready).routes, [pop]);
  assert.deepEqual(routingOf(f, unready).declared_routes, [pop, windows]);
  assert.deepEqual(availability(f, unready, [windows, pop]).routes, [pop, windows]);
  const hold = f.claim(prerequisite);
  assert.equal(hold.resource, windows);
  f.release(prerequisite, hold);
  f.run(['verify-routed-result', prerequisite.id, String(hold.generation), candidate, 'c'.repeat(64)], supervisor);
  const resumed = f.claim(unready);
  assert.equal(resumed.state, 'held');
  f.release(unready, resumed);
  f.run(['verify-routed-result', unready.id, String(resumed.generation), candidate, 'd'.repeat(64)], supervisor);
  assert.equal(f.claim(dependent).state, 'held');
});

const damageAudit = (f, event, id, detail) => sql(f, (db) => {
  const { changes } = db.prepare('UPDATE coordinator_audit SET detail = ? WHERE event = ? AND request_id = ?')
    .run(detail, event, id);
  assert.equal(changes, 1);
});

test('unrelated malformed audit history does not poison status or route changes', async (t) => {
  const f = await fixture(t);
  const finished = f.routed('finished', [pop]);
  f.release(finished, f.claim(finished));
  const ticket = f.routed('ticket', [pop, windows]);
  damageAudit(f, 'request-routed', finished.id, 'not-json');
  sql(f, (db) => {
    const insert = db.prepare('INSERT INTO coordinator_audit (event, request_id, detail) VALUES (?, ?, ?)');
    for (const event of ['request-routed', 'withdraw-routed-route']) {
      insert.run(event, '00000000-0000-4000-8000-000000000000', 'not-json');
      insert.run(event, null, 'null');
    }
    // An unfiltered event on an active ticket is not route evidence.
    insert.run('quarantine', ticket.id, 'not-json');
  });
  assert.deepEqual(routingOf(f, ticket).declared_routes, [pop, windows]);
  assert.deepEqual(availability(f, ticket, [windows]).routes, [windows]);
  assert.deepEqual(availability(f, ticket, [pop, windows]).routes, [pop, windows]);
  assert.deepEqual(f.run(['withdraw-routed-route', ticket.id, windows], ticket.capability).routes, [pop]);
  assert.deepEqual(routingOf(f, ticket).withdrawn_routes, [windows]);
});

test('damaged withdrawal evidence refuses restores for that ticket only', async (t) => {
  const f = await fixture(t);
  const healthy = f.routed('healthy', [pop, windows]);
  const damages = ['not-json', '', 'null', '[]', '{}', '"' + windows + '"', JSON.stringify({ resource: 1 }),
    JSON.stringify({ resource: [windows] }), JSON.stringify({ resource: 'resource:staging' }),
    // A routine route this ticket never declared cannot have been withdrawn from it.
    JSON.stringify({ resource: second })];
  for (const detail of damages) {
    const ticket = f.routed('damaged', [pop, windows]);
    f.run(['withdraw-routed-route', ticket.id, windows], ticket.capability);
    damageAudit(f, 'withdraw-routed-route', ticket.id, detail);
    const refused = (routes) => {
      const before = stored(f);
      const result = f.invoke(['set-routed-availability', ticket.id, JSON.stringify(routes)], ticket.capability);
      assert.notEqual(result.status, 0, detail);
      assert.match(result.stderr, /Withdrawal evidence is damaged/, detail);
      assert.deepEqual(stored(f), before);
    };
    refused([windows]);
    refused([pop, windows]);
    const routing = routingOf(f, ticket);
    assert.deepEqual(routing.routes, [pop], detail);
    assert.deepEqual(routing.declared_routes, [pop, windows], detail);
    assert.equal(Object.hasOwn(routing, 'withdrawn_routes'), false, detail);
    // Removing routes restores nothing, so it stays allowed. Removed routes then stay removed.
    assert.deepEqual(availability(f, ticket, []).routes, [], detail);
    refused([pop]);
    assert.deepEqual(availability(f, healthy, [pop]).routes, [pop]);
    assert.deepEqual(availability(f, healthy, [pop, windows]).routes, [pop, windows]);
    f.run(['cancel', ticket.id], ticket.capability);
  }
});

test('a malformed admission record denies that ticket without failing status', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  const healthy = f.routed('healthy', [pop]);
  const admission = f.run(['audit']).events.find((row) => row.event === 'request-routed' && row.request_id === ticket.id).detail;
  for (const detail of ['not-json', 'null', JSON.stringify({ routes: [pop] }),
    JSON.stringify({ ...admission, routes: [pop, windows, second] }),
    JSON.stringify({ ...admission, routes: [pop, pop] }),
    JSON.stringify({ ...admission, candidate: 'f'.repeat(40) })]) {
    damageAudit(f, 'request-routed', ticket.id, detail);
    assert.equal(Object.hasOwn(routingOf(f, ticket), 'declared_routes'), false);
    assert.equal(routingOf(f, ticket).offered_resource, undefined);
    assert.deepEqual(routingOf(f, healthy).declared_routes, [pop]);
    const result = f.invoke(['set-routed-availability', ticket.id, '[]'], ticket.capability);
    assert.match(result.stderr, /Admitted routes are not recorded/);
  }
});

const indexName = 'coordinator_audit_request_event';

// Logs every statement the real CLI prepares, so query plans are checked against the shipped SQL.
async function auditReads(f, args, input = '') {
  const hook = join(f.cwd, 'sql-log.mjs');
  const log = join(f.cwd, 'sql-log.jsonl');
  await writeFile(hook, `import { appendFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql) {
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(sql) + '\\n');
      return prepare.call(this, sql);
    };`);
  await writeFile(log, '');
  const result = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, cli, 'coordinate', ...args],
    { cwd: f.cwd, input, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const statements = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    .filter((statement) => /\b(FROM|JOIN|UPDATE)\s+coordinator_audit\b/i.test(statement));
  return { output: JSON.parse(result.stdout), statements };
}

function assertIndexed(f, statements) {
  assert.ok(statements.length > 0);
  sql(f, (db) => {
    for (const statement of statements) {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + statement).all().map((row) => row.detail).join('; ');
      assert.match(plan, new RegExp('SEARCH coordinator_audit USING INDEX ' + indexName + ' \\(request_id=\\?'), plan);
      assert.doesNotMatch(plan, /SCAN coordinator_audit/, plan);
    }
  });
}

test('route history reads and route changes search the audit index', async (t) => {
  const f = await fixture(t);
  const ticket = f.routed('ticket', [pop, windows]);
  for (const [args, input] of [
    [['status']],
    [['set-routed-availability', ticket.id, JSON.stringify([pop])], ticket.capability],
    [['withdraw-routed-route', ticket.id, windows], ticket.capability],
  ]) {
    assertIndexed(f, (await auditReads(f, args, input)).statements);
  }
});

test('status reads active route history in bounded batches and skips finished tickets', async (t) => {
  const f = await fixture(t);
  const finished = f.routed('finished', [pop]);
  f.release(finished, f.claim(finished));
  assert.deepEqual((await auditReads(f, ['status'])).statements, []);
  const ids = Array.from({ length: 205 }, (_, n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0'));
  sql(f, (db) => {
    const grant = db.prepare(`INSERT INTO coordinator_grants_v7 (id, capability_hash, owner, resources, state)
      VALUES (?, x'00', 'bulk', '[]', 'queued')`);
    const job = db.prepare("INSERT INTO coordinator_routed_jobs (id, candidate, routes, dependencies) VALUES (?, ?, ?, '[]')");
    const event = db.prepare("INSERT INTO coordinator_audit (event, request_id, detail) VALUES ('request-routed', ?, ?)");
    db.exec('BEGIN');
    for (const id of ids) {
      grant.run(id);
      job.run(id, candidate, JSON.stringify([pop]));
      event.run(id, JSON.stringify({ candidate, routes: [pop], dependsOn: [] }));
    }
    db.exec('COMMIT');
  });
  const { output, statements } = await auditReads(f, ['status']);
  const sizes = statements.map((statement) => statement.split('?').length - 1);
  assert.deepEqual(sizes, [100, 100, 5]);
  assertIndexed(f, statements);
  const declared = output.requests.filter((row) => row.routing?.declared_routes).map((row) => row.id);
  assert.deepEqual(declared, ids);
});

const tableData = (db) => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
  .all().map(({ name }) => [name, db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()]));
const schemaObjects = (db) => db.prepare('SELECT type, name, tbl_name, rootpage, sql FROM sqlite_master ORDER BY type, name')
  .all().map((row) => ({ ...row }));

test('a schema 7 store gains only the audit index', async (t) => {
  const f = await fixture(t);
  f.run(['authority-init'], supervisor);
  const ticket = f.routed('ticket', [pop, windows]);
  f.run(['withdraw-routed-route', ticket.id, windows], ticket.capability);
  const held = f.claim(f.request('fixed', 'resource:runner'));
  assert.equal(held.state, 'held');
  const snapshot = () => sql(f, (db) => ({ data: tableData(db), schema: schemaObjects(db),
    version: db.prepare('PRAGMA user_version').get().user_version }));
  assert.equal(snapshot().version, 8);
  sql(f, (db) => db.exec(`DROP INDEX IF EXISTS ${indexName}; PRAGMA user_version = 7`));
  const before = snapshot();
  assert.equal(before.version, 7);
  assert.equal(before.schema.some((row) => row.name === indexName), false);

  f.run(['status']);
  const after = snapshot();
  assert.equal(after.version, 8);
  assert.deepEqual(after.data, before.data);
  assert.deepEqual(after.schema.filter((row) => row.name !== indexName), before.schema);
  const added = after.schema.filter((row) => row.name === indexName);
  assert.deepEqual(added.map(({ type, tbl_name, sql: text }) => [type, tbl_name, text]),
    [['index', 'coordinator_audit', `CREATE INDEX ${indexName} ON coordinator_audit (request_id, event)`]]);
  f.run(['status']);
  assert.deepEqual(snapshot(), after);
  assertIndexed(f, (await auditReads(f, ['set-routed-availability', ticket.id, '[]'], ticket.capability)).statements);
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

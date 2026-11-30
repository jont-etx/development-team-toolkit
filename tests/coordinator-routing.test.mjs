import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planRoutes } from '../plugins/development-team-toolkit/bin/coordinator-routing.mjs';

function job(id, sequence, routes, extra = {}) {
  return { id, sequence, routes, state: 'queued', dependsOn: [], approvedCritical: false, ...extra };
}

test('a queued job takes an alternate opening with its original ID and FIFO sequence', () => {
  const jobs = [job('first', 1, ['windows', 'pop']), job('second', 2, ['pop'])];
  const result = planRoutes(jobs, ['pop']);
  assert.deepEqual([...result.assignments], [['first', 'pop']]);
  assert.equal(result.waiting.get('second'), 'capacity');
});

test('approved Critical wins the eligible opening without blocking a Windows-only job', () => {
  const jobs = [job('routine', 1, ['pop']), job('windows-only', 2, ['windows']),
    job('critical', 3, ['pop'], { approvedCritical: true })];
  const result = planRoutes(jobs, ['pop', 'windows']);
  assert.deepEqual([...result.assignments], [['critical', 'pop'], ['windows-only', 'windows']]);
});

test('a queued dependent leaves capacity free for its prerequisite and gives it inherited priority', () => {
  const jobs = [job('dependent', 1, ['windows'], { approvedCritical: true, dependsOn: ['prerequisite'] }),
    job('ordinary', 2, ['windows']), job('prerequisite', 3, ['windows'])];
  const result = planRoutes(jobs, ['windows']);
  assert.deepEqual([...result.assignments], [['prerequisite', 'windows']]);
  assert.equal(result.waiting.get('dependent'), 'prerequisite-pending');
});

test('only verified prerequisite success unlocks a dependent', () => {
  const dependent = job('dependent', 1, ['windows'], { dependsOn: ['prerequisite'] });
  for (const [state, reason] of [['released', 'prerequisite-unverified'], ['cancelled', 'prerequisite-failed'],
    ['failed', 'prerequisite-failed'], ['held', 'prerequisite-pending']]) {
    const result = planRoutes([dependent, job('prerequisite', 2, [], { state })], ['windows']);
    assert.equal(result.assignments.size, 0);
    assert.equal(result.waiting.get('dependent'), reason);
  }
  const result = planRoutes([dependent, job('prerequisite', 2, [], { state: 'verified' })], ['windows']);
  assert.deepEqual([...result.assignments], [['dependent', 'windows']]);
});

test('cycles and missing prerequisites are visible without consuming capacity', () => {
  const a = job('a', 1, ['windows'], { dependsOn: ['b'] });
  const b = job('b', 2, ['windows'], { dependsOn: ['a'] });
  const c = job('c', 3, ['windows'], { dependsOn: ['missing'] });
  const d = job('d', 4, ['windows']);
  assert.throws(() => planRoutes([a, b, c, d], ['windows']), /cycle/i);
  const result = planRoutes([c, d], ['windows']);
  assert.equal(result.waiting.get('c'), 'prerequisite-missing');
  assert.deepEqual([...result.assignments], [['d', 'windows']]);
});

test('overlapping full preferences can fill all five slots and never assign one job twice', () => {
  const slots = ['pop-1', 'pop-2', 'pop-3', 'windows-1', 'windows-2'];
  const jobs = Array.from({ length: 6 }, (_, index) => job(String(index), index, slots));
  const result = planRoutes(jobs, slots);
  assert.deepEqual([...result.assignments.values()], slots);
  assert.equal(result.waiting.get('5'), 'capacity');
});
test('a flexible job can take its alternate so a constrained job can use the preferred slot', () => {
  const jobs = [job('flexible', 1, ['pop', 'windows']), job('pop-only', 2, ['pop'])];
  assert.deepEqual([...planRoutes(jobs, ['pop', 'windows']).assignments],
    [['flexible', 'windows'], ['pop-only', 'pop']]);
});

test('transitive Critical priority stops when a hard prerequisite failure makes the chain ineligible', () => {
  const jobs = [job('critical', 1, ['windows'], { approvedCritical: true, dependsOn: ['middle'] }),
    job('ordinary', 2, ['windows']), job('middle', 3, ['windows'], { dependsOn: ['root'] }),
    job('root', 4, ['windows'])];
  assert.deepEqual([...planRoutes(jobs, ['windows']).assignments], [['root', 'windows']]);
  jobs[2].dependsOn.push('missing');
  const blocked = planRoutes(jobs, ['windows']);
  assert.deepEqual([...blocked.assignments], [['ordinary', 'windows']]);
  assert.equal(blocked.waiting.get('critical'), 'prerequisite-missing');
});

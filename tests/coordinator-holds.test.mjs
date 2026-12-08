import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const plugin = fileURLToPath(new URL('../plugins/development-team-toolkit/', import.meta.url));
const cli = join(plugin, 'bin', 'toolkit.mjs');

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-holds-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', root]);
  return root;
}

function cliRun(cwd, args, stdin = '') {
  const result = spawnSync(process.execPath, [cli, 'coordinate', ...args], { cwd, encoding: 'utf8', input: stdin });
  return { status: result.status, stderr: result.stderr, json: result.status === 0 ? JSON.parse(result.stdout) : null };
}

function ok(cwd, args, stdin) {
  const result = cliRun(cwd, args, stdin);
  assert.equal(result.status, 0, result.stderr);
  return result.json;
}

// Launch the server exactly as each runtime's plugin manifest says.
async function launch(runtime, env = {}) {
  let command;
  let args;
  let cwd;
  if (runtime === 'claude') {
    const manifest = JSON.parse(await readFile(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'));
    ({ command, args } = manifest.mcpServers.coordinator);
    args = args.map((arg) => arg.replace('${CLAUDE_PLUGIN_ROOT}', plugin));
    cwd = plugin;
  } else {
    const codex = JSON.parse(await readFile(join(plugin, '.codex-plugin', 'plugin.json'), 'utf8'));
    const servers = JSON.parse(await readFile(join(plugin, codex.mcpServers), 'utf8')).mcpServers;
    ({ command, args } = servers.coordinator);
    cwd = resolve(plugin, servers.coordinator.cwd);
  }
  assert.equal(command, 'node');
  const child = spawn(process.execPath, args, { cwd, env: { ...process.env, CLAUDE_PROJECT_DIR: '', ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  let next = 1;
  const rpc = (method, params) => new Promise((done) => {
    const id = next++;
    pending.set(id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: runtime, version: '1' } });
  return { rpc, close: () => child.kill() };
}

function caller(server, root) {
  return async (operation, payload) => {
    const reply = await server.rpc('tools/call', { name: 'coordinator_call', arguments: { operation, payload, project: root } });
    if (reply.result.isError) throw new Error(reply.result.content[0].text);
    return reply.result.structuredContent.result;
  };
}

test('shared holds run together, an exclusive writer queues behind them, and check says who and why', async (t) => {
  const root = await project(t);
  const gateA = ok(root, ['request', 'gate-a', 'resource:trusted', '--shared', '--purpose=gate run tree abc', '--runtime=claude']);
  const gateB = ok(root, ['request', 'gate-b', 'resource:trusted', '--shared', '--runtime=codex']);
  assert.equal(gateA.shared, true);
  assert.equal(ok(root, ['claim', gateA.id], gateA.capability).state, 'held');
  assert.equal(ok(root, ['claim', gateB.id], gateB.capability).state, 'held');

  const writer = ok(root, ['request', 'writer', 'resource:trusted', '--purpose=merge tool change', '--runtime=codex']);
  assert.equal(ok(root, ['claim', writer.id], writer.capability).state, 'queued');
  // A later shared request waits behind the queued writer, so writers are not starved.
  const gateC = ok(root, ['request', 'gate-c', 'resource:trusted', '--shared']);
  assert.equal(ok(root, ['claim', gateC.id], gateC.capability).state, 'queued');

  const checked = ok(root, ['check', 'resource:trusted', 'resource:other']);
  const [trusted, other] = checked.resources;
  assert.equal(trusted.held, true);
  assert.deepEqual(trusted.entries.map(({ owner, state, shared, purpose, runtime }) => ({ owner, state, shared, purpose, runtime })), [
    { owner: 'gate-a', state: 'held', shared: true, purpose: 'gate run tree abc', runtime: 'claude' },
    { owner: 'gate-b', state: 'held', shared: true, purpose: undefined, runtime: 'codex' },
    { owner: 'writer', state: 'queued', shared: undefined, purpose: 'merge tool change', runtime: 'codex' },
    { owner: 'gate-c', state: 'queued', shared: true, purpose: undefined, runtime: undefined },
  ]);
  assert.deepEqual(other, { resource: 'resource:other', held: false, entries: [] });
  assert.ok(!JSON.stringify(checked).includes(gateA.capability));
  const status = ok(root, ['status']).requests.find((entry) => entry.id === gateA.id);
  assert.equal(status.purpose, 'gate run tree abc');

  // First release: the writer hears about it and learns gate-b still holds.
  const first = ok(root, ['release', gateA.id, '--result=green tree abc'], gateA.capability);
  assert.equal(first.state, 'released');
  const inbox = ok(root, ['inbox', writer.id]).messages;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'released');
  assert.equal(inbox[0].from_owner, 'gate-a');
  assert.equal(inbox[0].body.result, 'green tree abc');
  assert.deepEqual(inbox[0].body.remaining_holders.map((holder) => holder.owner), ['gate-b']);
  assert.equal(ok(root, ['claim', writer.id], writer.capability).state, 'queued');

  ok(root, ['release', gateB.id], gateB.capability);
  const latest = ok(root, ['inbox', writer.id]).messages.at(-1);
  assert.deepEqual(latest.body.remaining_holders, []);
  assert.equal(ok(root, ['claim', writer.id], writer.capability).state, 'held');
  assert.equal(ok(root, ['claim', gateC.id], gateC.capability).state, 'queued');

  for (const message of ok(root, ['inbox', writer.id]).messages) ok(root, ['ack', writer.id, String(message.seq)], writer.capability);
  assert.deepEqual(ok(root, ['inbox', writer.id]).messages, []);
  assert.notEqual(cliRun(root, ['ack', writer.id, '1'], gateC.capability).status, 0);
});

test('bad holds and messages are refused, and credentials never enter a message', async (t) => {
  const root = await project(t);
  assert.match(cliRun(root, ['request', 'x', 'resource:staging', '--shared']).stderr, /Shared holds apply only/);
  assert.match(cliRun(root, ['request', 'x', 'resource:a', '--shared=yes']).stderr, /takes no value/);
  assert.match(cliRun(root, ['request', 'x', 'resource:a', '--runtime=Bad Name']).stderr, /Invalid --runtime/);
  assert.match(cliRun(root, ['request', 'x', 'resource:a', `--purpose=${'p'.repeat(201)}`]).stderr, /1 to 200/);
  const holder = ok(root, ['request', 'holder', 'resource:a']);
  const waiter = ok(root, ['request', 'waiter', 'resource:a']);
  ok(root, ['claim', holder.id], holder.capability);
  assert.match(cliRun(root, ['send', holder.id, waiter.id, 'shout', '{}'], holder.capability).stderr, /kind must be/);
  assert.match(cliRun(root, ['send', holder.id, waiter.id, 'info', '[1]'], holder.capability).stderr, /JSON object/);
  assert.match(cliRun(root, ['send', holder.id, waiter.id, 'info', JSON.stringify({ leak: waiter.capability })], holder.capability).stderr,
    /must not contain credentials/);
  assert.notEqual(cliRun(root, ['send', holder.id, waiter.id, 'info', '{}'], waiter.capability).status, 0);
  assert.match(cliRun(root, ['release', holder.id, `--result=${holder.capability}`], holder.capability).stderr, /must not contain credentials/);
  const sent = ok(root, ['send', holder.id, 'Session B', 'info', JSON.stringify({ note: 'gate at 20 min' })], holder.capability);
  assert.equal(sent.state, 'sent');
  // Owner-addressed messages need no credential to read or acknowledge.
  assert.equal(ok(root, ['inbox', 'Session B']).messages[0].body.note, 'gate at 20 min');
  ok(root, ['ack', 'Session B', String(sent.seq)]);
  assert.deepEqual(ok(root, ['inbox', 'Session B']).messages, []);
});

for (const runtime of ['claude', 'codex']) {
  test(`${runtime} MCP path: hold, check, wait, released message, resume`, async (t) => {
    const root = await project(t);
    const holderServer = await launch(runtime);
    const waiterServer = await launch(runtime === 'claude' ? 'codex' : 'claude');
    t.after(holderServer.close);
    t.after(waiterServer.close);
    const holder = caller(holderServer, root);
    const waiter = caller(waiterServer, root);

    const gate = await holder('request', { owner: 'gate', resources: ['resource:trusted'], shared: true, purpose: 'gate run', runtime });
    assert.equal(gate.credential, 'stored locally');
    assert.equal((await holder('claim', { id: gate.id })).state, 'held');

    const writer = await waiter('request', { owner: 'writer', resources: ['resource:trusted'], purpose: 'merge' });
    assert.equal((await waiter('claim', { id: writer.id })).state, 'queued');
    const [seen] = (await waiter('check', { resources: ['resource:trusted'] })).resources;
    assert.deepEqual(seen.entries[0].purpose, 'gate run');
    assert.equal(seen.entries[0].runtime, runtime);

    await holder('send', { id: gate.id, to: writer.id, kind: 'info', body: { progress: 'half way' } });
    assert.equal((await holder('release', { id: gate.id, result: 'green' })).notified, 1);

    const messages = (await waiter('inbox', { to: writer.id })).messages;
    assert.deepEqual(messages.map((message) => message.kind), ['info', 'released']);
    assert.equal(messages[1].body.result, 'green');
    for (const message of messages) await waiter('ack', { to: writer.id, seq: message.seq });
    assert.equal((await waiter('claim', { id: writer.id })).state, 'held');
    assert.equal((await waiter('release', { id: writer.id, result: 'merged' })).state, 'released');
  });
}

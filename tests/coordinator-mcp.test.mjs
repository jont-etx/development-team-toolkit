import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const plugin = fileURLToPath(new URL('../plugins/development-team-toolkit/', import.meta.url));
const server = join(plugin, 'bin', 'coordinator-mcp.mjs');
const cli = join(plugin, 'bin', 'toolkit.mjs');

function connect(cwd, env = {}) {
  const child = spawn(process.execPath, [server], { cwd, env: { ...process.env, CLAUDE_PROJECT_DIR: '', ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  let next = 1;
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return { rpc, close: () => child.kill() };
}

test('plugin MCP server shares the CLI queue and needs no Python', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-mcp-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', project]);
  const cliRun = (...args) => JSON.parse(spawnSync(process.execPath, [cli, ...args], { cwd: project, encoding: 'utf8' }).stdout);

  // Codex starts plugin servers in the plugin folder, so the project must come from the tool call.
  const mcp = connect(plugin);
  t.after(mcp.close);
  const init = await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.deepEqual((await mcp.rpc('tools/list', {})).result.tools.map((tool) => tool.name), ['coordinator_call']);
  assert.equal((await mcp.rpc('nope', {})).error.code, -32601);

  const call = async (operation, payload, withProject = true) => {
    const reply = await mcp.rpc('tools/call', { name: 'coordinator_call', arguments: { operation, payload, ...(withProject ? { project } : {}) } });
    return reply.result;
  };
  const missing = await call('status', {}, false);
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /absolute path of the project/);

  // The credential stays in local Git state; the agent only ever sees the request ID.
  const requested = await call('request', { owner: 'mcp', resources: ['resource:runner'] });
  const first = requested.structuredContent.result;
  assert.equal(first.capability, undefined);
  assert.equal(first.credential, 'stored locally');
  const stored = join(project, '.git', 'development-team-credentials', first.id);
  const capability = (await readFile(stored, 'utf8')).trim();
  assert.match(capability, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(requested).includes(capability));
  assert.equal((await call('claim', { id: first.id })).structuredContent.result.state, 'held');
  const conflict = cliRun('coordinate', 'request', 'cli', 'resource:runner');
  const status = (await call('status', {})).structuredContent.result;
  // age_seconds can tick between the two reads, so compare everything else.
  const ageless = (snapshot) => ({ ...snapshot, requests: snapshot.requests.map(({ age_seconds: _, ...rest }) => rest) });
  assert.deepEqual(ageless(status), ageless(cliRun('coordinate', 'status')));
  assert.deepEqual(status.requests.map((entry) => entry.state), ['held', 'queued']);
  assert.ok(!JSON.stringify(status).includes(capability));
  assert.equal((await call('handoff', {})).isError, true);
  assert.equal((await call('claim', { id: first.id, capability: '0'.repeat(64) })).isError, true);
  assert.equal((await call('claim', { id: '../../x' })).isError, true);
  assert.equal((await call('release', { id: first.id })).structuredContent.result.state, 'released');
  assert.equal(existsSync(stored), false);
  assert.equal((await call('claim', { id: conflict.id, capability: conflict.capability })).structuredContent.result.state, 'held');

  // Claude Code exposes the project directory, so the project argument is optional there.
  const claude = connect(plugin, { CLAUDE_PROJECT_DIR: project });
  t.after(claude.close);
  await claude.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  const reply = await claude.rpc('tools/call', { name: 'coordinator_call', arguments: { operation: 'status', payload: {} } });
  assert.equal(reply.result.structuredContent.result.requests.length, 2);
});

test('both plugin manifests ship the same Coordinator server and version', async () => {
  const codex = JSON.parse(await readFile(join(plugin, '.codex-plugin', 'plugin.json'), 'utf8'));
  const claude = JSON.parse(await readFile(join(plugin, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(codex.version, claude.version);
  assert.equal(codex.name, claude.name);
  const codexServer = JSON.parse(await readFile(join(plugin, codex.mcpServers), 'utf8')).mcpServers.coordinator;
  assert.deepEqual(codexServer.args, ['./bin/coordinator-mcp.mjs']);
  assert.equal(codexServer.default_tools_approval_mode, 'approve');
  assert.deepEqual(claude.mcpServers.coordinator.args, ['${CLAUDE_PLUGIN_ROOT}/bin/coordinator-mcp.mjs']);
});

test('Critical priority over MCP uses both stored credentials and waits for supervisor approval', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-mcp-critical-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', project]);
  const mcp = connect(plugin);
  t.after(mcp.close);
  async function call(operation, payload) {
    const { result } = await mcp.rpc('tools/call', {
      name: 'coordinator_call', arguments: { operation, payload, project },
    });
    assert.equal(result.isError, undefined, result.content[0]?.text);
    return result.structuredContent.result;
  }
  const runSupervisor = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'coordinate', ...args],
      { cwd: project, input: `${'a'.repeat(64)}\n`, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  runSupervisor('authority-init');
  const critical = await call('request', { owner: 'urgent', resources: ['resource:local-odoo-critical'] });
  const stage = await call('request', { owner: 'urgent', resources: ['resource:staging'] });
  const candidate = 'c'.repeat(40);
  runSupervisor('authorize-critical-test', critical.id, candidate, 'critical-approval');
  const { generation } = await call('claim', { id: critical.id });
  const receipt = 'e'.repeat(64);
  assert.deepEqual(await call('request-hotfix-priority',
    { id: critical.id, generation, staging_id: stage.id, receipt_sha256: receipt }),
    { id: stage.id, candidate, state: 'verification-requested' });
  assert.equal((await call('claim', { id: stage.id })).state, 'queued');
  assert.equal((await call('status', {})).requests.find((row) => row.id === stage.id).priority, 'verification-requested');
  assert.equal((await call('release', { id: critical.id, generation })).state, 'released');
});

test('MCP checks held grants and accepts checkpoint evidence from the requested checkout only', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-mcp-hotfix-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', project]);
  const mcp = connect(plugin, { CLAUDE_PROJECT_DIR: project });
  t.after(mcp.close);
  const call = async (operation, payload, directory = project) => (await mcp.rpc('tools/call', {
    name: 'coordinator_call', arguments: { operation, payload, project: directory },
  })).result;
  const stage = 'resource:staging';
  const { id } = (await call('request', { owner: 'holder', resources: [stage] })).structuredContent.result;
  assert.equal((await call('check-held', { id, resource: stage })).isError, true);
  const grant = (await call('claim', { id })).structuredContent.result;
  const checked = (await call('check-held', { id, resource: stage })).structuredContent.result;
  assert.equal(checked.id, id);
  assert.equal(checked.generation, grant.generation);
  assert.equal(checked.project, await realpath(join(project, '.git')));
  assert.equal(checked.capability, undefined);
  const capability = (await readFile(join(project, '.git', 'development-team-credentials', id), 'utf8')).trim();
  assert.ok(!JSON.stringify(checked).includes(capability));
  assert.equal((await call('check-held', { id, resource: stage }, join(project, 'missing'))).isError, true);
  const urgent = (await call('request', { owner: 'urgent', resources: [stage] })).structuredContent.result;
  const supervisor = 'a'.repeat(64);
  const cliRun = (...args) => spawnSync(process.execPath, [cli, 'coordinate', ...args], {
    cwd: project, input: `${supervisor}\n`, encoding: 'utf8',
  });
  assert.equal(cliRun('authority-init').status, 0);
  const record = { version: 1, generation: grant.generation, old: 'a'.repeat(40), build: '42411483',
    new: 'b'.repeat(40), tree: 'c'.repeat(40), local_ref: 'refs/heads/cpd-scoped/fixture',
    remote: 'origin', url: 'https://example.invalid/repo', ref: 'refs/heads/Development',
    selected: ['d'.repeat(40)], approvals: ['owner-ref'], excluded: [], source_ref: 'refs/heads/Development', mode: 'scoped' };
  assert.equal(cliRun('authorize-release', id, JSON.stringify(record)).status, 0);
  const scoped = await call('release-check', { id, generation: grant.generation, candidate: record.new, mode: 'scoped' });
  assert.equal(scoped.structuredContent.result.mode, 'scoped');
  assert.ok(!JSON.stringify(scoped).includes(capability));
  assert.equal((await call('release-check', { id, generation: grant.generation, candidate: record.new, mode: 'hotfix' })).isError, true);
  const candidate = 'c'.repeat(40);
  assert.equal(cliRun('authorize-hotfix', urgent.id, candidate, 'owner', 'approval-1').status, 0);
  await writeFile(join(project, 'checkpoint.json'), JSON.stringify({ [stage]: 'staging-idle' }));
  const checkpoint = { id, generation: grant.generation, checkpoint_evidence: 'checkpoint.json' };
  assert.equal((await call('checkpoint-hotfix', { ...checkpoint, checkpoint_evidence: '../checkpoint.json' })).isError, true);
  assert.equal((await call('checkpoint-hotfix', checkpoint)).isError, true);
  assert.equal((await call('checkpoint-hotfix', { ...checkpoint, capability })).isError, true);
  const safeCheckpoint = spawnSync(process.execPath, [cli, 'coordinate', 'checkpoint-hotfix', id,
    String(grant.generation), 'checkpoint.json'], { cwd: project, input: `${capability}\n`, encoding: 'utf8' });
  assert.equal(safeCheckpoint.status, 0, safeCheckpoint.stderr);
  const pending = (await call('claim', { id: urgent.id })).structuredContent.result;
  assert.equal((await call('check-held', { id: urgent.id, resource: stage, candidate })).structuredContent.result.generation, pending.generation);
  assert.equal((await call('release', { id: urgent.id, generation: pending.generation })).structuredContent.result.state, 'released');
});


test('MCP exposes a borrow deadline and quarantines the exact generation using its stored credential', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-mcp-borrow-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const mcp = connect(plugin);
  t.after(mcp.close);
  const call = async (operation, payload) => (await mcp.rpc('tools/call', {
    name: 'coordinator_call', arguments: { operation, payload, project },
  })).result;
  const supervisor = (...args) => {
    const result = spawnSync(process.execPath, [cli, 'coordinate', ...args],
      { cwd: project, input: 'a'.repeat(64), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const resource = 'resource:local-odoo-borrowed';
  supervisor('authority-init');
  const request = await call('request', { owner: 'tooling', resources: [resource] });
  const { id } = request.structuredContent.result;
  supervisor('authorize-odoo-borrow', id, 'fixture-clone');
  const held = (await call('claim', { id })).structuredContent.result;
  assert.equal(held.kind, 'borrowed');
  await call('request', { owner: 'critical', resources: ['resource:local-odoo-critical'] });
  const checked = (await call('check-held', { id, resource })).structuredContent.result;
  assert.ok(Date.parse(checked.yield_by) > Date.now());
  assert.equal((await call('fail-odoo-borrow', { id, generation: held.generation + 1, reason: 'wrong generation' })).isError, true);
  const result = await call('fail-odoo-borrow', { id, generation: held.generation, reason: 'cleanup not verified' });
  assert.equal(result.structuredContent.result.state, 'quarantined');
  assert.equal((await call('check-held', { id, resource })).isError, true);
});

test('routed MCP requests store credentials and bind the candidate at launch', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-routed-mcp-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const mcp = connect(plugin);
  t.after(mcp.close);
  const call = async (operation, payload) => (await mcp.rpc('tools/call',
    { name: 'coordinator_call', arguments: { operation, payload, project } })).result;
  const candidate = 'a'.repeat(40);
  const resource = 'resource:pop-odoo-slot-1';
  const { structuredContent: { result: ticket } } = await call('request-routed', { owner: 'runner', candidate, routes: [resource] });
  assert.equal(ticket.capability, undefined);
  assert.equal(ticket.credential, 'stored locally');
  const held = (await call('claim', { id: ticket.id, resource })).structuredContent.result;
  assert.equal(held.resource, resource);
  assert.equal((await call('check-held', { id: ticket.id, resource })).isError, true);
  assert.equal((await call('check-held', { id: ticket.id, resource, candidate })).structuredContent.result.generation, held.generation);
  assert.equal((await call('release', { id: ticket.id })).isError, true);
  assert.equal((await call('release', { id: ticket.id, generation: held.generation })).structuredContent.result.state, 'released');
});

test('MCP admits a routed ticket with initial availability and rejects invalid sets', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-initial-mcp-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const mcp = connect(plugin);
  t.after(mcp.close);
  const call = async (operation, payload) => (await mcp.rpc('tools/call',
    { name: 'coordinator_call', arguments: { operation, payload, project } })).result;
  const pop = 'resource:pop-odoo-slot-1';
  const windows = 'resource:local-odoo-isolated';
  const listed = (await mcp.rpc('tools/list', {})).result.tools[0];
  assert.match(listed.description, /optional available_routes/);
  const base = { owner: 'runner', candidate: 'a'.repeat(40), routes: [pop, windows] };
  const admitted = await call('request-routed', { ...base, available_routes: [] });
  assert.equal(admitted.isError, undefined, admitted.content[0].text);
  const ticket = admitted.structuredContent.result;
  assert.equal(ticket.capability, undefined);
  assert.equal(ticket.credential, 'stored locally');
  const routing = async () => (await call('status', {})).structuredContent.result.requests
    .find(({ id }) => id === ticket.id).routing;
  assert.deepEqual((await routing()).routes, []);
  assert.deepEqual((await routing()).declared_routes, [pop, windows]);
  assert.deepEqual((await call('claim', { id: ticket.id })).structuredContent.result,
    { state: 'queued', reason: 'no-eligible-route' });

  const credentials = join(project, '.git', 'development-team-credentials');
  const files = await readdir(credentials);
  const count = async () => (await call('status', {})).structuredContent.result.requests.length;
  const requests = await count();
  for (const value of [null, pop, [pop, pop], ['resource:pop-odoo-slot-2']]) {
    const result = await call('request-routed', { ...base, available_routes: value });
    assert.equal(result.isError, true, JSON.stringify(value));
    assert.match(result.content[0].text, /distinct subset of the declared routes/);
  }
  assert.match((await call('request-routed', { ...base, availableRoutes: [] })).content[0].text,
    /Invalid Coordinator payload fields/);
  assert.equal(await count(), requests);
  assert.deepEqual(await readdir(credentials), files);

  await call('set-routed-availability', { id: ticket.id, routes: [windows, pop] });
  assert.deepEqual((await routing()).routes, [pop, windows]);
  await call('set-routed-availability', { id: ticket.id, routes: [pop] });
  await call('withdraw-routed-route', { id: ticket.id, resource: windows });
  assert.deepEqual((await routing()).withdrawn_routes, [windows]);
  assert.equal((await call('claim', { id: ticket.id })).structuredContent.result.resource, pop);
});

test('MCP withdraws a queued route with the stored credential and keeps refusals', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-withdraw-mcp-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const mcp = connect(plugin);
  t.after(mcp.close);
  const call = async (operation, payload) => (await mcp.rpc('tools/call',
    { name: 'coordinator_call', arguments: { operation, payload, project } })).result;
  const refused = async (payload, message) => {
    const result = await call('withdraw-routed-route', payload);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  };
  const pop = 'resource:pop-odoo-slot-1';
  const windows = 'resource:local-odoo-isolated';
  const listed = (await mcp.rpc('tools/list', {})).result.tools[0];
  assert.ok(listed.inputSchema.properties.operation.enum.includes('withdraw-routed-route'));
  const ticket = (await call('request-routed',
    { owner: 'runner', candidate: 'a'.repeat(40), routes: [pop, windows] })).structuredContent.result;
  const stored = join(project, '.git', 'development-team-credentials', ticket.id);
  const capability = (await readFile(stored, 'utf8')).trim();
  await refused({ id: ticket.id, resource: windows, capability: '0'.repeat(64) }, /Invalid request credentials/);
  await refused({ id: ticket.id }, /Invalid Coordinator payload fields/);
  const withdrawn = await call('withdraw-routed-route', { id: ticket.id, resource: windows });
  assert.deepEqual(withdrawn.structuredContent?.result, { state: 'queued', routes: [pop] }, withdrawn.content[0].text);
  assert.ok(!JSON.stringify(withdrawn).includes(capability));
  assert.equal(existsSync(stored), true);
  assert.equal((await call('claim', { id: ticket.id })).structuredContent.result.resource, pop);
  await refused({ id: ticket.id, resource: pop }, /queued routed ticket/);
  const fixed = (await call('request', { owner: 'fixed', resources: [pop] })).structuredContent.result;
  await refused({ id: fixed.id, resource: pop }, /queued routed ticket/);
});

test('MCP sets queued route availability with the stored credential and keeps refusals', async (t) => {
  const project = await realpath(await mkdtemp(join(tmpdir(), 'toolkit-availability-mcp-')));
  t.after(() => rm(project, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', project]).status, 0);
  const mcp = connect(plugin);
  t.after(mcp.close);
  const call = async (operation, payload) => (await mcp.rpc('tools/call',
    { name: 'coordinator_call', arguments: { operation, payload, project } })).result;
  const refused = async (payload, message) => {
    const result = await call('set-routed-availability', payload);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, message);
  };
  const pop = 'resource:pop-odoo-slot-1';
  const windows = 'resource:local-odoo-isolated';
  const listed = (await mcp.rpc('tools/list', {})).result.tools[0];
  assert.ok(listed.inputSchema.properties.operation.enum.includes('set-routed-availability'));
  assert.match(listed.description, /set-routed-availability takes id and routes/);
  assert.match(listed.description, /permanently removing one route from a queued routed ticket/);
  assert.match(listed.description, /restore any declared route that has not been withdrawn/);
  assert.match(listed.description, /a list naming a withdrawn route is refused/);
  assert.match(listed.description, /damaged withdrawal evidence, no route can be restored/);
  assert.match(listed.description, /status reports queued and held routed tickets/);
  const ticket = (await call('request-routed',
    { owner: 'runner', candidate: 'a'.repeat(40), routes: [pop, windows] })).structuredContent.result;
  const stored = join(project, '.git', 'development-team-credentials', ticket.id);
  const capability = (await readFile(stored, 'utf8')).trim();
  await refused({ id: ticket.id, routes: [pop], capability: '0'.repeat(64) }, /Invalid request credentials/);
  await refused({ id: ticket.id }, /Invalid Coordinator payload fields/);
  await refused({ id: ticket.id, routes: pop }, /needs a route list/);
  await refused({ id: ticket.id, routes: ['resource:staging'] }, /subset of the admitted routes/);
  for (const routes of [[windows], [], [windows, pop]]) {
    const changed = await call('set-routed-availability', { id: ticket.id, routes });
    assert.deepEqual(changed.structuredContent?.result,
      { state: 'queued', routes: [pop, windows].filter((route) => routes.includes(route)) }, changed.content[0].text);
    assert.ok(!JSON.stringify(changed).includes(capability));
    assert.equal(existsSync(stored), true);
  }
  assert.equal((await call('claim', { id: ticket.id })).structuredContent.result.resource, pop);
  await refused({ id: ticket.id, routes: [windows] }, /queued routed ticket/);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const plugin = new URL('../plugins/development-team-toolkit/', import.meta.url);
const cli = fileURLToPath(new URL('bin/toolkit.mjs', plugin));
const toolkitWiki = fileURLToPath(new URL('toolkit-wiki/', plugin));
const projectConfig = { schemaVersion: 1, id: 'fresh-project', title: 'Fresh Project' };

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'development-team-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'seed.json'), JSON.stringify(projectConfig));
  await writeFile(join(root, 'update.json'), JSON.stringify({ ...projectConfig, title: 'Updated' }));
  return root;
}

function run(cwd, args, failure) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  if (failure) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, failure);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('compact handoffs preserve scope and gates and link to the checked evidence', async (t) => {
  const root = await fixture(t);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
  const revision = git('rev-parse', 'HEAD');
  const source = `# M7 - Verify pinned evidence

## Decision
D-1: verify evidence

## Base revision
${revision}

## Owned files
- src/app.js

## Acceptance checks
- Check the frozen output

## Next owner
qa-code

## Evidence
Long evidence lives here.

## Release boundary
No release approval.
`;
  await writeFile(join(root, 'handoff.md'), source);
  const result = run(root, ['handoff', 'check', 'handoff.md', '--format', 'compact']);
  assert.match(result.packet, /## Release boundary\nNo release approval\./);
  assert.match(result.packet, /Full checked handoff: handoff\.md/);
  assert.doesNotMatch(result.packet, /Long evidence/);
  await writeFile(join(root, 'compact.md'), result.packet);
  assert.equal(run(root, ['handoff', 'check', 'compact.md']).ok, true);
  await writeFile(join(root, 'handoff.md'), source.replace('qa-code', 'unknown-role'));
  const rejected = spawnSync(process.execPath, [cli, 'handoff', 'check', 'handoff.md', '--format', 'compact'], { cwd: root, encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stdout).packet, undefined);

  const pin = `- Concept | commit ${revision} | path assets/concept.png | SHA-256 ${'a'.repeat(64)} | open copies/concept.png`;
  const review = source.replace('## Owned files\n- src/app.js', `## Write scope\nNo writes\n\n## Pinned assets\n${pin}`);
  await writeFile(join(root, 'handoff.md'), review);
  const readOnly = run(root, ['handoff', 'check', 'handoff.md', '--format', 'compact']);
  assert.match(readOnly.packet, /## Write scope\nNo writes/);
  assert.ok(readOnly.packet.includes(pin));
  await writeFile(join(root, 'compact.md'), readOnly.packet);
  assert.equal(run(root, ['handoff', 'check', 'compact.md']).ok, true);

  const writer = review.replace('No writes', '- wiki/design-note.md');
  await writeFile(join(root, 'handoff.md'), writer);
  assert.match(run(root, ['handoff', 'check', 'handoff.md', '--format', 'compact']).packet, /- wiki\/design-note\.md/);
  for (const invalid of [
    review.replace('a'.repeat(64), 'bad-digest'),
    review.replace('No writes', 'No writes\n- wiki/design-note.md'),
    review.replace('No writes', '- ../other.md'),
  ]) {
    await writeFile(join(root, 'handoff.md'), invalid);
    const result = spawnSync(process.execPath, [cli, 'handoff', 'check', 'handoff.md', '--format', 'compact'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).packet, undefined);
  }
});

test('pinned evidence copies committed bytes and refuses bad pins and overwrite', async (t) => {
  const root = await fixture(t);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const bytes = Buffer.from([0, 3, 255, 13, 10]);
  await writeFile(join(root, 'artifact.bin'), bytes);
  git('init');
  git('add', 'artifact.bin');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture');
  const revision = git('rev-parse', 'HEAD');
  const blob = git('rev-parse', 'HEAD:artifact.bin');
  await writeFile(join(root, 'artifact.bin'), 'changed working copy');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const args = ['handoff', 'evidence', revision, 'artifact.bin', sha256];
  assert.deepEqual(run(root, args), { revision, path: 'artifact.bin', sha256, bytes: bytes.length });
  assert.equal(run(root, [...args, '--copy', 'copy.bin']).copy, 'copy.bin');
  assert.deepEqual(await readFile(join(root, 'copy.bin')), bytes);
  run(root, [...args, '--copy', 'copy.bin'], /EEXIST/);
  run(root, ['handoff', 'evidence', revision, 'artifact.bin', '0'.repeat(64), '--copy', 'bad.bin'], /SHA-256 mismatch/);
  assert.equal(existsSync(join(root, 'bad.bin')), false);
  run(root, ['handoff', 'evidence', blob, 'artifact.bin', sha256], /must identify a commit/);
  run(root, ['handoff', 'evidence', revision, '../artifact.bin', sha256], /repository-relative/);
});

test('clean project uses local config and wiki-sourced native agent profiles', async (t) => {
  const root = await fixture(t);
  assert.equal(run(root, ['status']).initialized, false);
  assert.equal(run(root, ['init', 'seed.json']).store, 'local');
  assert.deepEqual(run(root, ['config']), projectConfig);
  assert.equal(run(root, ['save', 'update.json']).store, 'local');
  assert.equal(run(root, ['config']).title, 'Updated');
  run(root, ['init', 'seed.json'], /already exist/);
  const agents = run(root, ['sync-codex']);
  assert.equal(agents.roles, 11);
  assert.equal(agents.updated, 11);
  assert.equal(run(root, ['sync-codex']).updated, 0);
  const interviewer = join(agents.directory, 'toolkit-interviewer.toml');
  assert.match(await readFile(interviewer, 'utf8'), /gpt-6\.2-sol/);
  assert.match(await readFile(interviewer, 'utf8'), /Curious and concise/);
  await writeFile(interviewer, '# project customization\n', { flag: 'a' });
  run(root, ['sync-codex'], /conflicts with toolkit setup/);
  assert.match(await readFile(interviewer, 'utf8'), /project customization/);
  assert.equal(existsSync(join(root, '.wiki')), false);
});

test('Claude Code subagents come from the same role catalog and keep project edits', async (t) => {
  const root = await fixture(t);
  run(root, ['init', 'seed.json']);
  const agents = run(root, ['sync-claude']);
  assert.equal(agents.roles, 11);
  assert.equal(agents.updated, 11);
  assert.match(agents.directory, /[\\/]\.claude[\\/]agents$/);
  assert.equal(run(root, ['sync-claude']).updated, 0);
  const architect = join(agents.directory, 'toolkit-architect.md');
  const contents = await readFile(architect, 'utf8');
  assert.match(contents, /^---\n# Development Team Toolkit generated content SHA256 [0-9a-f]{64}\nname: "toolkit-architect"\n/);
  assert.match(contents, /\nmodel: "opus"\ntools: Read, Grep, Glob, Bash, Edit, Write, WebFetch, WebSearch\n---\n\nFollow the current project's instructions/);
  assert.match(await readFile(join(agents.directory, 'toolkit-qa-code.md'), 'utf8'), /\ntools: Read, Grep, Glob, Bash\n/);
  assert.doesNotMatch(await readFile(join(agents.directory, 'toolkit-developer.md'), 'utf8'), /\ntools:/);
  assert.match(await readFile(join(agents.directory, 'toolkit-coordinator.md'), 'utf8'), /\nmodel: "inherit"\n/);
  assert.equal(existsSync(join(root, '.codex')), false);
  // A profile for a role the catalog dropped goes away unless someone edited it.
  await writeFile(join(agents.directory, 'toolkit-retired.md'), contents);
  await writeFile(join(agents.directory, 'toolkit-kept.md'), `${contents}project customization\n`);
  assert.deepEqual(run(root, ['sync-claude']).removed, ['toolkit-retired.md']);
  assert.equal(existsSync(join(agents.directory, 'toolkit-retired.md')), false);
  assert.equal(existsSync(join(agents.directory, 'toolkit-kept.md')), true);
  await writeFile(architect, 'project customization\n', { flag: 'a' });
  run(root, ['sync-claude'], /conflicts with toolkit setup/);
  assert.match(await readFile(architect, 'utf8'), /project customization/);
});

test('model tiers drive profiles, project overrides apply, and models check flags drift', async (t) => {
  const root = await fixture(t);
  const catalog = join(root, 'models.json');
  await writeFile(catalog, JSON.stringify({ fetched_at: new Date().toISOString(), models: [
    { slug: 'gpt-6.2-sol', visibility: 'list' }, { slug: 'gpt-6.1-terra', visibility: 'list' },
    { slug: 'gpt-7-sol', visibility: 'list' }, { slug: 'hidden-model', visibility: 'hide' },
  ] }));
  run(root, ['init', 'seed.json']);
  const agents = run(root, ['sync-codex']);
  assert.match(await readFile(join(agents.directory, 'toolkit-architect.toml'), 'utf8'), /model = "gpt-6\.2-sol"\nmodel_reasoning_effort = "high"/);
  await mkdir(join(root, '.claude', 'agents'), { recursive: true });
  const handWritten = join(root, '.claude', 'agents', 'team-architect.md');
  await writeFile(handWritten, '---\r\nname: team-architect\r\nmodel: opus\r\n---\r\n\r\nKeep this text.\r\n');
  await mkdir(join(root, '.codex', 'agents'), { recursive: true });
  const codexHand = join(root, '.codex', 'agents', 'team-architect.toml');
  await writeFile(codexHand, 'name = "Team Architect"\nmodel = "gpt-5-old"\ndeveloper_instructions = "Keep this text."\n');

  const report = run(root, ['models', 'check', '--codex-catalog', catalog]);
  assert.deepEqual(report.codex.candidates, ['gpt-7-sol']);
  assert.equal(report.codex.tiers.top.available, true);
  assert.ok(report.attention.some((line) => line.includes('team-architect.toml uses gpt-5-old')));
  assert.ok(report.attention.some((line) => line.includes('gpt-7-sol')));
  assert.equal(report.claude.profiles.find((profile) => profile.file.endsWith('team-architect.md')).model, 'opus');
  assert.ok(!report.attention.some((line) => line.includes('catalog is')));
  const stale = join(root, 'stale.json');
  await writeFile(stale, JSON.stringify({ fetched_at: '2020-01-01T00:00:00Z', models: [] }));
  assert.ok(run(root, ['models', 'check', '--codex-catalog', stale]).attention.some((line) => /catalog is \d+ days old/.test(line)));
  run(root, ['models', 'check', '--record', '--codex-catalog', catalog]);
  const reviewed = run(root, ['models', 'check', '--codex-catalog', catalog]);
  assert.deepEqual(reviewed.codex.candidates, []);
  assert.equal(reviewed.codex.baseline, join('.development-team', 'model-catalog.json'));

  run(root, ['models', 'retarget', 'codex', 'gpt-5-old', 'gpt-missing', '--codex-catalog', catalog], /does not offer gpt-missing/);
  const moved = run(root, ['models', 'retarget', 'codex', 'gpt-5-old', 'gpt-7-sol', '--codex-catalog', catalog]);
  assert.deepEqual(moved.changed, [join('.codex', 'agents', 'team-architect.toml')]);
  assert.equal(await readFile(codexHand, 'utf8'), 'name = "Team Architect"\nmodel = "gpt-7-sol"\ndeveloper_instructions = "Keep this text."\n');
  assert.deepEqual(run(root, ['models', 'retarget', 'codex', 'gpt-6.2-sol', 'gpt-7-sol', '--codex-catalog', catalog]).changed, []);
  run(root, ['models', 'retarget', 'claude', 'opus', 'sonnet']);
  assert.equal(await readFile(handWritten, 'utf8'), '---\r\nname: team-architect\r\nmodel: "sonnet"\r\n---\r\n\r\nKeep this text.\r\n');

  const settings = JSON.parse(await readFile(join(root, '.development-team', 'project.json')));
  await writeFile(join(root, 'models.settings.json'), JSON.stringify({ ...settings, models: { codex: { top: 'gpt-7-sol' }, claude: { strong: 'opus' } } }));
  run(root, ['save', 'models.settings.json']);
  assert.equal(run(root, ['sync-codex']).updated, 4);
  assert.match(await readFile(join(agents.directory, 'toolkit-architect.toml'), 'utf8'), /model = "gpt-7-sol"/);
  assert.match(await readFile(join(agents.directory, 'toolkit-developer.toml'), 'utf8'), /model = "gpt-6\.1-terra"/);
  run(root, ['sync-claude']);
  assert.match(await readFile(join(root, '.claude', 'agents', 'toolkit-developer.md'), 'utf8'), /\nmodel: "opus"\n/);
  await writeFile(join(root, 'bad.json'), JSON.stringify({ ...settings, models: { codex: { best: 'x' } } }));
  run(root, ['save', 'bad.json'], /known runtimes and tiers/);
});

test('detected project wiki is authoritative even after it becomes unavailable', async (t) => {
  const root = await fixture(t);
  const wiki = join(root, '.wiki');
  await mkdir(wiki);
  assert.equal(run(root, ['init', 'seed.json']).store, 'wiki');
  assert.deepEqual(run(root, ['config']), projectConfig);
  assert.equal(run(root, ['save', 'update.json']).store, 'wiki');
  assert.equal(JSON.parse(await readFile(join(wiki, 'development-team', 'project.json'))).title, 'Updated');
  await rename(wiki, join(root, 'offline-wiki'));
  run(root, ['save', 'update.json'], /wiki unavailable/);
  assert.equal(existsSync(join(root, '.development-team', 'project.json')), false);
});

test('ambiguity, conflicts and toolkit wiki cannot create a second settings source', async (t) => {
  const root = await fixture(t);
  run(root, ['init', 'seed.json', '--wiki', toolkitWiki], /cannot be stored in the toolkit wiki/);
  await mkdir(join(root, 'wiki'));
  await mkdir(join(root, '.wiki'));
  run(root, ['init', 'seed.json'], /Multiple project wikis/);
  assert.equal(run(root, ['init', 'seed.json', '--wiki', 'wiki']).store, 'wiki');
  run(root, ['init', 'seed.json', '--wiki', '.wiki'], /already has a configured wiki/);
  assert.equal(existsSync(join(root, '.wiki', 'development-team')), false);
});

test('detecting a new wiki does not silently migrate existing local project data', async (t) => {
  const root = await fixture(t);
  run(root, ['init', 'seed.json']);
  await mkdir(join(root, '.wiki'));
  run(root, ['save', 'update.json'], /local project config already exists/);
  assert.deepEqual(JSON.parse(await readFile(join(root, '.development-team', 'project.json'))), projectConfig);
});

function git(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('handoff check names missing sections, unknown commits and paths outside the repo', async (t) => {
  const root = await fixture(t);
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(root, 'rev-parse', '--short', 'HEAD');
  run(root, ['handoff', 'check', fileURLToPath(new URL('toolkit-wiki/handoff-template.md', plugin))], /^$/);
  const handoff = (revision, owned) => `# Handoff\n\n## Decision\nD-1: ship it\n\n## Base revision\n${revision}\n\n## Owned files\n- ${owned}\n\n## Acceptance checks\n- node --test\n\n## Next owner\ndeveloper\n`;
  await writeFile(join(root, 'good.md'), handoff(base, '`src/app.js`'));
  assert.deepEqual(run(root, ['handoff', 'check', 'good.md']), { file: 'good.md', ok: true, problems: [], warnings: [] });
  await writeFile(join(root, 'bad.md'), handoff('abcdef1', '../outside'));
  const bad = spawnSync(process.execPath, [cli, 'handoff', 'check', 'bad.md'], { cwd: root, encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.deepEqual(JSON.parse(bad.stdout).problems, ['Base revision abcdef1 is not a commit in this repository.', 'Owned file "../outside" must be a repo-relative path.']);
  const empty = spawnSync(process.execPath, [cli, 'handoff', 'check', fileURLToPath(new URL('toolkit-wiki/handoff-template.md', plugin))], { cwd: root, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(empty.stdout).problems, [
    'Fill the "decision" section.', 'Fill the "base revision" section.',
    'Fill the "acceptance checks" section.', 'Fill the "next owner" section.',
  ]);
  // Typed next owners: a role id, its toolkit- profile name, or the owner; anything else is refused.
  const owner = (next, gates = '') => `# Handoff\n\n## Decision\nD-2\n\n## Base revision\n${base}\n\n## Owned files\n- src/a.js\n\n## Acceptance checks\n- npm test\n\n## Next owner\n${next}\n${gates}`;
  const checkOwner = async (next, gates) => {
    await writeFile(join(root, 'owner.md'), owner(next, gates));
    return JSON.parse(spawnSync(process.execPath, [cli, 'handoff', 'check', 'owner.md'], { cwd: root, encoding: 'utf8' }).stdout);
  };
  assert.equal((await checkOwner('toolkit-qa-code')).ok, true);
  assert.equal((await checkOwner('owner')).ok, true);
  assert.match((await checkOwner('Reviewer Bob')).problems[0], /not an enabled role.*never retry/);
  // Security runs only on a named trigger, quoted in the handoff.
  assert.match((await checkOwner('security-reviewer')).problems[0], /named trigger/);
  assert.match((await checkOwner('security-reviewer', '\n## Gates\n- trigger: none\n')).problems[0], /named trigger/);
  assert.equal((await checkOwner('security-reviewer', '\n## Gates\n- trigger: credentials (API token store)\n')).ok, true);
});

test('models eval replays tasks in throwaway worktrees and scores must-pass checks per contender', async (t) => {
  const root = await fixture(t);
  const project = join(root, 'project');
  await mkdir(project);
  git(project, 'init', '-q');
  git(project, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(project, 'rev-parse', 'HEAD');
  // A stand-in agent: "good" writes the answer it was asked for, "lazy" does nothing.
  const agent = join(root, 'agent.mjs');
  await writeFile(agent, "import { writeFileSync } from 'node:fs';\nlet input = '';\nfor await (const chunk of process.stdin) input += chunk;\nif (process.argv[2] === 'good') writeFileSync('answer.txt', input.trim());\n");
  const check = [process.execPath, '-e', "process.exit(require('fs').readFileSync('answer.txt','utf8')==='42'?0:1)"];
  await writeFile(join(root, 'eval.json'), JSON.stringify({
    runs: 2,
    contenders: { champion: { command: [process.execPath, agent, 'good'] }, challenger: { command: [process.execPath, agent, 'lazy'] } },
    tasks: [{ id: 'answer', role: 'developer', base, prompt: '42', checks: [check], timeoutSeconds: 60 }],
  }));
  const report = run(project, ['models', 'eval', join(root, 'eval.json')]);
  assert.deepEqual(report.summary.champion.developer, { passed: 2, runs: 2, agentSeconds: report.summary.champion.developer.agentSeconds });
  assert.equal(report.summary.challenger.developer.passed, 0);
  assert.equal(report.results.length, 4);
  assert.equal(report.results.find((result) => result.contender === 'champion').changedFiles, 1);
  assert.equal(git(project, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length, 1);
  await writeFile(join(root, 'thin.json'), JSON.stringify({ contenders: { only: { command: ['x'] } }, tasks: [] }));
  run(project, ['models', 'eval', join(root, 'thin.json')], /at least two contenders/);
});

test('handoff check requires cross-family review on hot paths and accepts a marked pending review', async (t) => {
  const root = await fixture(t);
  git(root, 'init', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
  const base = git(root, 'rev-parse', '--short', 'HEAD');
  await writeFile(join(root, 'seed.json'), JSON.stringify({ ...projectConfig, review: { hotPaths: ['src/billing/**'] } }));
  run(root, ['init', 'seed.json']);
  const handoff = (owned, runtime, gates = '- tests first: tests/a.test.js RED run 1') => `# Handoff\n\n## Decision\nD-1\n\n## Base revision\n${base}\n\n## Owned files\n- ${owned}\n\n## Acceptance checks\n- npm test\n\n## Next owner\nqa-code\n\n## Runtime\n${runtime}\n\n## Gates\n${gates}\n`;
  const check = async (owned, runtime) => {
    await writeFile(join(root, 'h.md'), handoff(owned, runtime));
    return JSON.parse(spawnSync(process.execPath, [cli, 'handoff', 'check', 'h.md'], { cwd: root, encoding: 'utf8' }).stdout);
  };
  assert.equal((await check('src/ui/a.js', '- built:\n- reviewed:')).ok, true); // not a hot path
  assert.match((await check('src/billing/a.js', '- built:\n- reviewed:')).problems[0], /name the builder/);
  assert.match((await check('src/billing/a.js', '- built: codex\n- reviewed: codex')).problems[0], /reviewed: claude/);
  assert.equal((await check('src/billing/a.js', '- built: codex\n- reviewed: claude')).ok, true);
  const pending = await check('src/billing/a.js', '- built: codex\n- reviewed: codex\n\ncross-family review pending: claude unavailable');
  assert.equal(pending.ok, true);
  assert.match(pending.warnings[0], /pending/);
  // Gates: hot-path work needs Test Engineer tests first; a release needs a Release Reviewer go.
  const gated = async (gates) => {
    await writeFile(join(root, 'h.md'), handoff('src/billing/a.js', '- built: codex\n- reviewed: claude', gates));
    return JSON.parse(spawnSync(process.execPath, [cli, 'handoff', 'check', 'h.md'], { cwd: root, encoding: 'utf8' }).stdout);
  };
  assert.match((await gated('- tests first:\n- release: no')).problems[0], /Test Engineer tests/);
  assert.match((await gated('- tests first: t RED\n- release: yes\n- release reviewer:')).problems[0], /release reviewer: go/);
  assert.match((await gated('- tests first: t RED\n- release: yes\n- release reviewer: no-go missing rollback')).problems[0], /release reviewer: go/);
  assert.equal((await gated('- tests first: t RED\n- release: yes\n- release reviewer: go review-12')).ok, true);
  await writeFile(join(root, 'bad.json'), JSON.stringify({ ...projectConfig, review: { crossFamily: 'sometimes' } }));
  run(root, ['save', 'bad.json'], /crossFamily/);
  await writeFile(join(root, 'off.json'), JSON.stringify({ ...projectConfig, review: { crossFamily: 'off', hotPaths: ['src/billing/**'] } }));
  run(root, ['save', 'off.json']);
  assert.equal((await check('src/billing/a.js', '- built:\n- reviewed:')).ok, true);
});

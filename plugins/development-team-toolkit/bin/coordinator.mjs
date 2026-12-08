import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { planRoutes } from './coordinator-routing.mjs';

const hash = (value) => createHash('sha256').update(value).digest();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const capabilityPattern = /^[0-9a-f]{64}$/;
const commitPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const staging = 'resource:staging';
const isolatedOdoo = 'resource:local-odoo-isolated';
const criticalOdoo = 'resource:local-odoo-critical';
const borrowedOdoo = 'resource:local-odoo-borrowed';
const borrowYieldMs = 60_000;
const odooMaintenance = new Set(['resource:local-odoo', 'resource:test-runner']);
const odooPools = new Map([[isolatedOdoo, 2], [criticalOdoo, 1], [borrowedOdoo, 1]]);

const routeSlots = new Map([
  [isolatedOdoo, ['windows-1', 'windows-2']],
  ...[1, 2, 3].map((n) => [`resource:pop-odoo-slot-${n}`, [`pop-${n}`]]),
]);
const resourceForSlot = new Map([...routeSlots].flatMap(([resource, slots]) => slots.map((slot) => [slot, resource])));

function routedRequest(value) {
  if (value.length > 4096) throw new Error('Routing request is too large.');
  const entry = JSON.parse(value);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid routed request.');
  const { candidate, routes, dependsOn = [], availableRoutes, ...extra } = entry;
  if (Object.keys(extra).length || typeof candidate !== 'string' || !commitPattern.test(candidate)
      || !Array.isArray(routes) || !routes.length || routes.length > routeSlots.size
      || routes.some((route) => !routeSlots.has(route)) || new Set(routes).size !== routes.length
      || !Array.isArray(dependsOn) || dependsOn.length > 32 || new Set(dependsOn).size !== dependsOn.length
      || dependsOn.some((id) => typeof id !== 'string' || !uuid.test(id))) {
    throw new Error('Routing requires an exact candidate, eligible routine resources and valid prerequisites.');
  }
  const available = availableRoutes === undefined ? routes : availableRoutes;
  if (!Array.isArray(available) || new Set(available).size !== available.length
      || available.some((route) => !routes.includes(route))) {
    throw new Error('Routing availability requires a distinct subset of the declared routes.');
  }
  // declared is what the audit records; available is what the job row may offer.
  return { declared: { candidate, routes, dependsOn }, available: routes.filter((route) => available.includes(route)) };
}

const historyBatch = 100;

// The audit is never pruned and is the only record of declared and withdrawn routes; job rows hold current routes.
// Reads only the named tickets' route events, through the (request_id, event) index.
function routeHistory(db, tickets) {
  const expected = new Map(tickets.map(({ id, candidate }) => [id, candidate]));
  const requestIds = [...expected.keys()];
  const histories = new Map(requestIds.map((id) => [id, { declared: null, withdrawn: [], damaged: false }]));
  const admissions = new Map();
  for (let start = 0; start < requestIds.length; start += historyBatch) {
    const batch = requestIds.slice(start, start + historyBatch);
    const events = db.prepare(`SELECT event, request_id, detail FROM coordinator_audit
      WHERE request_id IN (${batch.map(() => '?').join(', ')})
        AND event IN ('request-routed', 'route-admission-digest', 'withdraw-routed-route')
      ORDER BY request_id, sequence`).all(...batch);
    for (const { event, request_id: id, detail } of events) {
      const history = histories.get(id);
      let record;
      try { record = JSON.parse(detail); } catch { /* unreadable evidence is handled below */ }
      if (event === 'request-routed') {
        let admission;
        try { admission = routedRequest(detail).declared; } catch { /* invalid admission */ }
        if (admissions.has(id) || admission?.candidate !== expected.get(id)
            || JSON.stringify(admission) !== detail) {
          history.invalidAdmission = true;
        } else {
          history.declared = admission.routes;
        }
        admissions.set(id, detail);
      } else if (event === 'route-admission-digest') {
        if (history.sealed || !admissions.has(id)
            || record?.sha256 !== hash(admissions.get(id)).toString('hex')) {
          history.invalidAdmission = true;
        }
        history.sealed = true;
      } else if (routeSlots.has(record?.resource)
          && (!history.declared || history.declared.includes(record.resource))) {
        history.withdrawn.push(record.resource);
      } else {
        history.damaged = true;
      }
    }
  }
  for (const history of histories.values()) {
    if (history.invalidAdmission) history.declared = null;
  }
  return histories;
}

function routingPlan(db, histories) {
  const rows = db.prepare(`SELECT g.id, g.sequence, g.resources, g.state, r.candidate, r.routes, r.dependencies,
    r.approved, r.verified_digest FROM coordinator_grants_v7 g
    LEFT JOIN coordinator_routed_jobs r ON r.id = g.id WHERE r.id IS NOT NULL OR g.state IN ('queued', 'held')`)
    .all().map((row) => ({ ...row, resources: JSON.parse(row.resources) }));
  const held = rows.filter((row) => row.state === 'held');
  histories ??= routeHistory(db, rows.filter((row) => row.routes && row.state === 'queued'));
  const routineFixedRoute = (row) => row.resources.find((resource) => routeSlots.has(resource));
  const queuedFixed = rows.filter((row) => row.state === 'queued' && !row.routes);
  const openSlots = [...routeSlots].flatMap(([resource, slots]) =>
    held.some((row) => conflicts([resource], row.resources)) ? []
      : slots.slice(held.filter((row) => row.resources.includes(resource)).length));
  const jobs = rows.flatMap((row) => {
    const fixedRoute = routineFixedRoute(row);
    if (!row.routes && (row.state !== 'queued' || !fixedRoute)) return [];
    const routes = row.routes ? JSON.parse(row.routes) : [fixedRoute];
    if (row.routes && row.state === 'queued') {
      const history = histories.get(row.id);
      if (!history?.declared || routes.some((route) =>
        !history.declared.includes(route) || history.withdrawn.includes(route))) return [];
    }
    const eligible = routes.filter((resource) => {
      const extra = row.resources.filter((item) => item !== resource);
      return !held.some((other) => conflicts(extra, other.resources))
        && !queuedFixed.some((other) => other.sequence < row.sequence
          && (other.resources.some((item) => odooMaintenance.has(item)) && conflicts([resource], other.resources)
            || conflicts(extra, other.resources)
            || (routineFixedRoute(other) !== resource && conflicts([resource], other.resources))));
    });
    return [{
      id: row.id, sequence: row.sequence, state: row.verified_digest ? 'verified' : row.state,
      routes: eligible.flatMap((resource) => routeSlots.get(resource)),
      dependsOn: row.routes ? JSON.parse(row.dependencies) : [], approvedCritical: Boolean(row.approved),
    }];
  });
  return planRoutes(jobs, openSlots);
}

function gitPath(option) {
  try {
    const git = process.env.CPD_COORDINATOR_GIT || 'git';
    if (process.env.CPD_COORDINATOR_GIT && !isAbsolute(git)) throw new Error('Git pin must be absolute.');
    return realpathSync(execFileSync(git, ['rev-parse', '--path-format=absolute', option], {
      cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim());
  } catch {
    throw new Error('Coordinator requires a Git working tree.');
  }
}

function normalizeResource(value, root) {
  if (typeof value !== 'string' || value.length > 512) throw new Error('Invalid resource.');
  if (value.startsWith('resource:')) {
    const name = value.slice(9);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(name)) throw new Error('Invalid named resource.');
    return `resource:${name.toLowerCase()}`;
  }
  if (!value.startsWith('file:')) throw new Error('Resources must start with file: or resource:.');
  const parts = value.slice(5).split('/');
  if (!parts.length || parts.some((part) => !/^[a-zA-Z0-9._-]+$/.test(part)
      || part.endsWith('.') || part.toLowerCase() === '.git'
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('File resources require a portable Git-root-relative path.');
  }
  let path = root;
  for (const part of parts) {
    path = join(path, part);
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error('File resources cannot traverse symbolic links.');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return `file:${parts.join('/').toLowerCase()}`;
}

function overlaps(left, right) {
  if (odooPools.has(left) && odooMaintenance.has(right)
      || odooPools.has(right) && odooMaintenance.has(left)) return true;
  if ((left === borrowedOdoo && right === criticalOdoo) || (left === criticalOdoo && right === borrowedOdoo)) return true;
  if (odooPools.has(left) && left === right) return false;
  if (left === right) return true;
  if (!left.startsWith('file:') || !right.startsWith('file:')) return false;
  return left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function conflicts(left, right) {
  return left.some((resource) => right.some((other) => overlaps(resource, other)));
}

function openStore(commonDir) {
  const path = join(commonDir, 'development-team-coordinator.sqlite');
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  if (!lstatSync(path).isFile()) throw new Error('Coordinator state must be a regular file.');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 10000;');
  if (db.prepare('PRAGMA user_version').get().user_version >= storeVersion) return db;
  transaction(db, () => {
    if (db.prepare('PRAGMA user_version').get().user_version >= storeVersion) return;
    migrate(db);
  });
  return db;
}

// Runs once per store version; every Coordinator command used to repeat it.
const storeVersion = 9;

function migrate(db) {
  if (db.prepare('PRAGMA user_version').get().user_version < 7) migrateToV7(db);
  // Schema 8 only adds an index; tables, views and rows stay as schema 7 left them.
  // Schema 9 adds side tables only, so older clients keep working: they treat a shared hold as exclusive.
  db.exec(`CREATE INDEX IF NOT EXISTS coordinator_audit_request_event ON coordinator_audit (request_id, event);
    CREATE TABLE IF NOT EXISTS coordinator_holds (
      id TEXT PRIMARY KEY, shared INTEGER NOT NULL DEFAULT 0, purpose TEXT, runtime TEXT
    );
    CREATE TABLE IF NOT EXISTS coordinator_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, recipient TEXT NOT NULL, sender TEXT, sender_owner TEXT,
      kind TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, acked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS coordinator_messages_recipient ON coordinator_messages (recipient, acked_at);
    PRAGMA user_version = ${storeVersion}`);
}

function migrateToV7(db) {
  if (db.prepare('PRAGMA user_version').get().user_version < 5) migrateToV5(db);
  if (db.prepare('PRAGMA user_version').get().user_version < 6) {
    db.exec(`ALTER TABLE coordinator_grants_v5 RENAME TO coordinator_grants_v6;
      CREATE VIEW coordinator_grants_v5 AS SELECT * FROM coordinator_grants_v6;
      CREATE TABLE coordinator_odoo_borrows (
        request_id TEXT PRIMARY KEY, clone_ref TEXT NOT NULL, yield_by TEXT
      );`);
  }
  db.exec(`ALTER TABLE coordinator_grants_v6 RENAME TO coordinator_grants_v7;
    CREATE TABLE coordinator_routed_jobs (
      id TEXT PRIMARY KEY, candidate TEXT NOT NULL, routes TEXT NOT NULL, dependencies TEXT NOT NULL,
      approved INTEGER NOT NULL DEFAULT 0, verified_digest TEXT
    );
    CREATE VIEW coordinator_grants_v6 AS SELECT * FROM coordinator_grants_v7
      WHERE id NOT IN (SELECT id FROM coordinator_routed_jobs);
    DROP VIEW coordinator_grants_v5;
    CREATE VIEW coordinator_grants_v5 AS SELECT * FROM coordinator_grants_v6;
    DROP VIEW coordinator_grants;
    CREATE VIEW coordinator_grants AS SELECT * FROM coordinator_grants_v6;
    DROP VIEW requests;
    CREATE VIEW requests AS SELECT * FROM coordinator_grants_v6;
    DROP VIEW coordinator_requests;
    CREATE VIEW coordinator_requests AS SELECT * FROM coordinator_grants_v6;`);
}

function migrateToV5(db) {
  // Older scheduler binaries must not mutate grants without generation fencing.
  const priorTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('coordinator_requests', 'requests') ORDER BY name LIMIT 1").get();
  if (priorTable) db.exec(`ALTER TABLE ${priorTable.name} RENAME TO coordinator_grants`);
  db.exec(`CREATE TABLE IF NOT EXISTS coordinator_grants (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      capability_hash BLOB NOT NULL,
      owner TEXT NOT NULL,
      resources TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('queued', 'held', 'released', 'cancelled'))
    );
    CREATE VIEW IF NOT EXISTS requests AS SELECT * FROM coordinator_grants;
    CREATE VIEW IF NOT EXISTS coordinator_requests AS SELECT * FROM coordinator_grants;`);
  db.exec(`CREATE TABLE IF NOT EXISTS coordinator_authority (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), epoch INTEGER NOT NULL, capability_hash BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coordinator_quarantine (
      request_id TEXT PRIMARY KEY, previous_hash BLOB NOT NULL, reason TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coordinator_policy (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), fixtures TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS coordinator_audit (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, request_id TEXT, detail TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS coordinator_used_capabilities (capability_hash BLOB PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS coordinator_hotfix (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      hotfix_id TEXT NOT NULL, candidate TEXT NOT NULL, holder_id TEXT
    );
    CREATE TABLE IF NOT EXISTS coordinator_release_authorizations (
      request_id TEXT NOT NULL, generation INTEGER NOT NULL, record TEXT NOT NULL,
      PRIMARY KEY (request_id, generation)
    );
    INSERT OR IGNORE INTO coordinator_used_capabilities SELECT capability_hash FROM coordinator_grants;
    INSERT OR IGNORE INTO coordinator_used_capabilities SELECT capability_hash FROM coordinator_authority;
    INSERT OR IGNORE INTO coordinator_used_capabilities SELECT previous_hash FROM coordinator_quarantine;`);
  const columns = new Set(db.prepare('PRAGMA table_info(coordinator_grants)').all().map((column) => column.name));
  const hotfixColumns = new Set(db.prepare('PRAGMA table_info(coordinator_hotfix)').all().map((column) => column.name));
  for (const column of ['signer', 'approval_ref']) {
    if (!hotfixColumns.has(column)) db.exec(`ALTER TABLE coordinator_hotfix ADD COLUMN ${column} TEXT`);
  }
  for (const column of ['requested_at', 'claimed_at']) {
    if (!columns.has(column)) db.exec(`ALTER TABLE coordinator_grants ADD COLUMN ${column} TEXT`);
  }
  if (!columns.has('generation')) {
    db.exec('ALTER TABLE coordinator_grants ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
    db.exec('ALTER TABLE coordinator_grants ADD COLUMN grant_fenced INTEGER NOT NULL DEFAULT 0');
    for (const row of db.prepare("SELECT id FROM coordinator_grants WHERE state = 'held' ORDER BY sequence").all()) {
      const generation = audit(db, 'grant-migrated', row.id, {});
      db.prepare('UPDATE coordinator_grants SET generation = ? WHERE id = ?').run(generation, row.id);
    }
  }
  // Existing clients read the compatibility view, but only capacity-aware clients can write.
  db.exec(`ALTER TABLE coordinator_grants RENAME TO coordinator_grants_v5;
    CREATE VIEW coordinator_grants AS SELECT * FROM coordinator_grants_v5;
    ALTER TABLE coordinator_hotfix RENAME TO coordinator_hotfix_v5;
    CREATE VIEW coordinator_hotfix AS SELECT * FROM coordinator_hotfix_v5;
    CREATE TABLE coordinator_critical_tests (
      test_id TEXT PRIMARY KEY, candidate TEXT NOT NULL, approval_ref TEXT NOT NULL,
      staging_id TEXT UNIQUE, generation INTEGER, receipt_sha256 TEXT
    );`);
}

function authenticate(db, id, capability) {
  if (!uuid.test(id ?? '') || !capabilityPattern.test(capability ?? '')) throw new Error('Invalid request credentials.');
  const row = db.prepare('SELECT * FROM coordinator_grants_v7 WHERE id = ?').get(id);
  if (!row || !timingSafeEqual(Buffer.from(row.capability_hash), hash(capability))) {
    throw new Error('Invalid request credentials.');
  }
  return row;
}

function transaction(db, work, mode = 'IMMEDIATE') {
  db.exec(`BEGIN ${mode}`);
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function requireAuthority(db, capability) {
  const row = db.prepare('SELECT epoch, capability_hash FROM coordinator_authority WHERE singleton = 1').get();
  if (!row || !timingSafeEqual(Buffer.from(row.capability_hash), hash(capability))) throw new Error('Invalid supervisor credentials.');
  return row;
}

const now = () => new Date().toISOString();
const pruneAfterMs = 7 * 86400000;

// Seconds in the current state, so a stalled holder or abandoned queued request stands out.
function age(row) {
  const since = row.state === 'held' ? row.claimed_at : row.state === 'queued' ? row.requested_at : null;
  return since ? Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000)) : null;
}

function audit(db, event, requestId, detail) {
  return db.prepare('INSERT INTO coordinator_audit (event, request_id, detail) VALUES (?, ?, ?)')
    .run(event, requestId, JSON.stringify(detail)).lastInsertRowid;
}

function hotfixHandoff(db) {
  return db.prepare(`SELECT h.*, r.state AS hotfix_state FROM coordinator_hotfix_v5 h
    JOIN coordinator_grants_v7 r ON r.id = h.hotfix_id WHERE h.singleton = 1`).get();
}

function handoffInProgress(handoff) {
  return handoff?.holder_id && ['queued', 'held'].includes(handoff.hotfix_state);
}

function requireMatchingReleasePriority(handoff, id, record) {
  if (handoff?.hotfix_id === id) {
    if (record.mode !== 'hotfix' || record.new !== handoff.candidate
        || !['owner', 'mark'].includes(handoff.signer) || !handoff.approval_ref
        || record.hotfix_signer !== (handoff.signer === 'mark' ? 'Mark Berg' : 'owner')
        || record.hotfix_approval_ref !== handoff.approval_ref) {
      throw new Error('Release authorization does not match priority hotfix.');
    }
  } else if (record.mode === 'hotfix') {
    throw new Error('Priority hotfix authorization required.');
  }
}

function finishRequest(db, id) {
  db.prepare('DELETE FROM coordinator_hotfix_v5 WHERE holder_id = ? OR (hotfix_id = ? AND holder_id IS NULL)').run(id, id);
}

function requireGeneration(row, value) {
  if (!/^[1-9][0-9]*$/.test(value ?? '') || !Number.isSafeInteger(Number(value)) || Number(value) !== row.generation) {
    throw new Error('Stale or missing grant generation.');
  }
}

function queueRank(id, handoff) {
  if (id === handoff?.hotfix_id && handoff.hotfix_state === 'queued') return 0;
  if (id === handoff?.holder_id) return 1;
  return 2;
}

function policyRevision(db) {
  return db.prepare("SELECT COALESCE(MAX(sequence), 0) AS revision FROM coordinator_audit WHERE event = 'policy-sync'").get().revision;
}

function reserveCapability(db, capability) {
  const digest = hash(capability);
  if (db.prepare('SELECT 1 FROM coordinator_used_capabilities WHERE capability_hash = ?').get(digest)) {
    throw new Error('Capability was previously used.');
  }
  db.prepare('INSERT INTO coordinator_used_capabilities VALUES (?)').run(digest);
}

function safeRef(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`Invalid ${label}.`);
  }
  return value.trim();
}

function releaseRecord(value) {
  let record;
  try { record = JSON.parse(value); } catch { throw new Error('Invalid release authorization.'); }
  const required = ['version', 'generation', 'old', 'build', 'new', 'tree', 'local_ref', 'remote', 'url', 'ref',
    'selected', 'approvals', 'excluded', 'source_ref', 'mode'];
  const optional = ['hotfix_signer', 'hotfix_approval_ref'];
  if (!record || typeof record !== 'object' || Array.isArray(record)
      || required.some((key) => !Object.hasOwn(record, key))
      || Object.keys(record).some((key) => ![...required, ...optional].includes(key))
      || record.version !== 1 || !Number.isSafeInteger(record.generation) || record.generation < 1
      || ![record.old, record.new, record.tree].every((value) => typeof value === 'string' && commitPattern.test(value))
      || !Array.isArray(record.selected) || !record.selected.length || record.selected.length > 64
      || record.selected.some((value) => typeof value !== 'string' || !commitPattern.test(value))
      || new Set(record.selected).size !== record.selected.length
      || !Array.isArray(record.approvals) || record.approvals.length !== record.selected.length
      || !Array.isArray(record.excluded) || record.excluded.length > 256
      || record.excluded.some((value) => typeof value !== 'string' || !commitPattern.test(value))
      || new Set(record.excluded).size !== record.excluded.length
      || record.excluded.some((value) => record.selected.includes(value))) throw new Error('Invalid release authorization.');
  for (const approval of record.approvals) safeRef(approval, 'changeset approval');
  safeRef(record.build, 'deployed build');
  let safeUrl = false;
  try {
    const url = new URL(record.url);
    safeUrl = url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    safeUrl = typeof record.url === 'string' && /^git@[A-Za-z0-9.-]+:[A-Za-z0-9._/-]+$/.test(record.url);
  }
  if (record.remote !== 'origin' || record.ref !== 'refs/heads/Development'
      || typeof record.local_ref !== 'string' || !/^refs\/heads\/cpd-scoped\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(record.local_ref)
      || typeof record.url !== 'string' || record.url.length > 512 || /[\x00-\x20\x7f]/.test(record.url)
      || !safeUrl) throw new Error('Invalid release destination.');
  if (record.mode === 'scoped') {
    if (record.source_ref !== 'refs/heads/Development' || optional.some((key) => Object.hasOwn(record, key))) throw new Error('Invalid scoped authorization.');
  } else if (record.mode === 'hotfix') {
    if (typeof record.source_ref !== 'string' || !record.source_ref.startsWith('refs/heads/cpd-hotfix/')
        || !['owner', 'Mark Berg'].includes(record.hotfix_signer)) throw new Error('Invalid hotfix authorization.');
    safeRef(record.hotfix_approval_ref, 'hotfix approval');
  } else throw new Error('Invalid release mode.');
  return record;
}

function refuseCredentialInAudit(db, value) {
  const used = db.prepare('SELECT 1 FROM coordinator_used_capabilities WHERE capability_hash = ?');
  for (const match of value.matchAll(/(?=([a-f0-9]{64}))/g)) {
    if (used.get(hash(match[1]))) throw new Error('Approval or checkpoint evidence must not contain credentials.');
  }
}

const ownerPattern = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/;
const messageKinds = new Set(['released', 'continue', 'info', 'question', 'reply']);
const flagNames = { request: ['shared', 'purpose', 'runtime'], release: ['result'] };

// Optional `--name[=value]` flags for request and release; every other argument keeps its position.
function splitFlags(command, values) {
  const allowed = flagNames[command];
  if (!allowed) return { values, flags: {} };
  const flags = {};
  const rest = [];
  for (const value of values) {
    const match = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(value);
    if (!match || !allowed.includes(match[1])) { rest.push(value); continue; }
    if (Object.hasOwn(flags, match[1])) throw new Error(`Repeated --${match[1]}.`);
    flags[match[1]] = match[2] ?? true;
  }
  if (flags.shared !== undefined && flags.shared !== true) throw new Error('--shared takes no value.');
  for (const [name, limit] of [['purpose', 200], ['result', 1024]]) {
    if (flags[name] !== undefined && (typeof flags[name] !== 'string' || !flags[name].trim() || flags[name].length > limit
        || /[\x00-\x08\x0b-\x1f\x7f]/.test(flags[name]))) throw new Error(`--${name} needs 1 to ${limit} printable characters.`);
  }
  if (flags.runtime !== undefined && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(flags.runtime)) throw new Error('Invalid --runtime.');
  return { values: rest, flags };
}

function holdsOf(db) {
  return new Map(db.prepare('SELECT id, shared, purpose, runtime FROM coordinator_holds').all().map((row) => [row.id, row]));
}

// Two shared holds never exclude each other; a shared and an exclusive hold on overlapping resources do.
function grantsConflict(left, right, holds) {
  if (holds.get(left.id)?.shared && holds.get(right.id)?.shared) return false;
  return conflicts(JSON.parse(left.resources), JSON.parse(right.resources));
}

function holdFields(hold) {
  return { ...(hold?.shared ? { shared: true } : {}), ...(hold?.purpose ? { purpose: hold.purpose } : {}),
    ...(hold?.runtime ? { runtime: hold.runtime } : {}) };
}

function postMessage(db, recipient, sender, kind, body) {
  const text = JSON.stringify(body);
  if (text.length > 4096) throw new Error('Message body is too large.');
  refuseCredentialInAudit(db, text);
  return db.prepare(`INSERT INTO coordinator_messages (recipient, sender, sender_owner, kind, body, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(recipient, sender?.id ?? null, sender?.owner ?? null, kind, text, now()).lastInsertRowid;
}

// On release, tell every queued request that was waiting on this one, and who (if anyone) still holds its resources.
function notifyReleased(db, row, result) {
  const holds = holdsOf(db);
  const live = db.prepare(`SELECT id, owner, resources, state FROM coordinator_grants_v7
    WHERE state IN ('held', 'queued') AND id != ?`).all(row.id);
  let sent = 0;
  for (const waiter of live.filter((other) => other.state === 'queued' && grantsConflict(row, other, holds))) {
    const remaining = live.filter((other) => other.state === 'held' && other.id !== waiter.id && grantsConflict(waiter, other, holds))
      .map((other) => ({ id: other.id, owner: other.owner, ...holdFields(holds.get(other.id)) }));
    postMessage(db, waiter.id, row, 'released', { resources: JSON.parse(row.resources),
      ...(result !== undefined ? { result } : {}), remaining_holders: remaining });
    sent += 1;
  }
  return sent;
}

function validatePolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)
      || !policy.fixtures || typeof policy.fixtures !== 'object' || Array.isArray(policy.fixtures)) {
    throw new Error('Invalid fixture policy.');
  }
  const fixtures = Object.create(null);
  for (const [resource, method] of Object.entries(policy.fixtures)) {
    if (!/^resource:[a-z0-9][a-z0-9._-]{0,127}$/.test(resource)) throw new Error('Invalid fixture resource.');
    fixtures[resource] = safeRef(method, 'fixture cleanup method');
  }
  return Object.fromEntries(Object.entries(fixtures).sort(([a], [b]) => a.localeCompare(b)));
}

function fixturePolicy(db) {
  const policy = db.prepare('SELECT fixtures FROM coordinator_policy WHERE singleton = 1').get();
  return policy ? JSON.parse(policy.fixtures) : {};
}

function readEvidence(path, required, label) {
  if (!path) throw new Error(`${label} evidence is required.`);
  let evidence;
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 65536) throw new Error('invalid');
    evidence = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`Invalid ${label.toLowerCase()} evidence file.`);
  }
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
      || Object.keys(evidence).length !== required.length || required.some((name) => !Object.hasOwn(evidence, name))) {
    throw new Error(`${label} evidence must match all required resources.`);
  }
  return evidence;
}

function cleanupRecord(item, method) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || item.method !== method) {
    throw new Error('Fixture cleanup method does not match policy.');
  }
  return { method: item.method, ref: safeRef(item.ref, 'cleanup evidence reference') };
}

function cleanupEvidence(db, row, path) {
  const fixtures = fixturePolicy(db);
  const required = JSON.parse(row.resources).filter((resource) => Object.hasOwn(fixtures, resource));
  if (!required.length && !path) return {};
  const evidence = readEvidence(path, required, 'Fixture cleanup');
  const clean = Object.create(null);
  for (const name of required) {
    clean[name] = cleanupRecord(evidence[name], fixtures[name]);
  }
  return clean;
}

function checkpointResources(db, resources, evidence) {
  if (!evidence || Object.keys(evidence).length !== resources.length
      || resources.some((name) => !Object.hasOwn(evidence, name))) {
    throw new Error('Checkpoint must match the held resources.');
  }
  const fixtures = fixturePolicy(db);
  return Object.fromEntries(resources.map((name) => [name, Object.hasOwn(fixtures, name)
    ? cleanupRecord(evidence[name], fixtures[name])
    : safeRef(evidence[name], 'checkpoint reference')]));
}

function checkpointEvidence(db, resources, path) {
  return checkpointResources(db, resources, readEvidence(path, resources, 'Checkpoint'));
}

function criticalPending(db) {
  return db.prepare(`SELECT 1 FROM coordinator_grants_v7 g, json_each(g.resources) r
    WHERE g.state IN ('held', 'queued') AND r.value = ? LIMIT 1`).get(criticalOdoo);
}

function quarantineGrant(db, row, reason) {
  db.prepare('INSERT INTO coordinator_quarantine VALUES (?, ?, ?)').run(row.id, row.capability_hash, reason);
  db.prepare('UPDATE coordinator_grants_v7 SET capability_hash = ? WHERE id = ?').run(hash(randomBytes(32)), row.id);
  audit(db, 'quarantine', row.id, { reason });
}

function expireBorrowCheckpoints(db) {
  const due = db.prepare(`SELECT g.* FROM coordinator_grants_v7 g
    JOIN coordinator_odoo_borrows b ON b.request_id = g.id
    LEFT JOIN coordinator_quarantine q ON q.request_id = g.id
    WHERE g.state = 'held' AND b.yield_by <= ? AND q.request_id IS NULL`).all(now());
  for (const row of due) quarantineGrant(db, row, 'Borrow checkpoint deadline expired without verified settlement.');
}

async function readCapabilities(count) {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8');
    if (input.length > 256) throw new Error('Invalid request credentials.');
  }
  const capabilities = input.trim().split(/\r?\n/);
  if (capabilities.length !== count || capabilities.some((value) => !capabilityPattern.test(value))) throw new Error('Invalid request credentials.');
  return capabilities;
}

export async function coordinate(args, { loadPolicy } = {}) {
  const [command, ...rawValues] = args;
  const { values, flags } = splitFlags(command, rawValues);
  const root = gitPath('--show-toplevel');
  const commonDir = gitPath('--git-common-dir');
  try {
    lstatSync(join(dirname(commonDir), '.coordinator', 'state.sqlite3'));
    throw new Error('This project has an existing Coordinator store. Use its designated authority.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const counts = { status: [0], audit: [0], 'authority-init': [0], 'policy-sync': [0],
    handoff: [1], quarantine: [2], recover: [2, 3], withdraw: [2], claim: [1, 2], release: [1, 2, 3],
    cancel: [1], 'check-held': [2, 3], 'authorize-hotfix': [4, 6], 'checkpoint-hotfix': [3],
    'authorize-release': [2], 'release-check': [4], 'authorize-critical-test': [3],
    'request-hotfix-priority': [4], 'authorize-odoo-borrow': [2],
    'settle-odoo-borrow': [3], 'fail-odoo-borrow': [3],
    'request-routed': [2], 'approve-routed-priority': [3], 'verify-routed-result': [4], 'requeue-routed': [4],
    'withdraw-routed-route': [2], 'set-routed-availability': [2], inbox: [1], send: [4], ack: [2] };
  if (command !== 'request' && command !== 'check' && !Object.hasOwn(counts, command)) {
    throw new Error(`Usage: coordinator request|${Object.keys(counts).join('|')}`);
  }
  if (counts[command] && !counts[command].includes(values.length)) throw new Error('Invalid Coordinator arguments.');
  if (command === 'check' && (values.length < 1 || values.length > 64)) throw new Error('Check needs 1 to 64 resources.');
  if (command === 'ack' && !uuid.test(values[0]) && !ownerPattern.test(values[0] ?? '')) throw new Error('Invalid recipient.');
  const secretCount = command === 'ack' ? (uuid.test(values[0]) ? 1 : 0)
    : ['handoff', 'recover', 'request-hotfix-priority'].includes(command) ? 2
    : ['authority-init', 'policy-sync', 'quarantine', 'withdraw', 'claim', 'release', 'cancel',
      'check-held', 'authorize-hotfix', 'checkpoint-hotfix', 'authorize-release', 'release-check',
      'authorize-critical-test', 'authorize-odoo-borrow', 'settle-odoo-borrow', 'fail-odoo-borrow',
      'approve-routed-priority', 'verify-routed-result', 'requeue-routed', 'withdraw-routed-route',
      'set-routed-availability', 'send'].includes(command) ? 1 : 0;
  const secrets = secretCount ? await readCapabilities(secretCount) : [];
  const [capability, nextCapability] = secrets;
  let owner;
  let newResources;
  const routed = command === 'request-routed' ? routedRequest(values[1]) : null;
  if (command === 'request' || routed) {
    [owner] = values;
    if (!owner || owner.length > 120 || !/^[a-zA-Z0-9][a-zA-Z0-9 ._-]*$/.test(owner) || values.length < 2 || values.length > 65) {
      throw new Error('Request requires an owner and 1 to 64 resources.');
    }
    newResources = routed ? [] : [...new Set(values.slice(1).map((value) => normalizeResource(value, root)))].sort();
    if (newResources.includes(borrowedOdoo) && newResources.length !== 1) {
      throw new Error('A borrowed Odoo slot must be requested on its own.');
    }
    if (flags.shared && (routed || newResources.some((resource) => odooPools.has(resource) || odooMaintenance.has(resource)
        || resource === staging || routeSlots.has(resource)))) {
      throw new Error('Shared holds apply only to file: and plain named resources.');
    }
    const pools = newResources.filter((resource) => odooPools.has(resource));
    if (pools.length && (pools.length > 1 || newResources.some((resource) => odooMaintenance.has(resource) || resource === staging))) {
      throw new Error('Use one isolated Odoo slot without maintenance or staging resources.');
    }
  }
  const db = openStore(commonDir);
  try {
    transaction(db, () => expireBorrowCheckpoints(db));
    let proposedPolicy;
    let expectedPolicyRevision;
    if (command === 'policy-sync') {
      requireAuthority(db, capability);
      expectedPolicyRevision = policyRevision(db);
      proposedPolicy = validatePolicy(await loadPolicy?.());
    }
    if (command === 'status') {
      return transaction(db, () => {
        const holds = holdsOf(db);
        const rows = db.prepare(`SELECT g.id, owner, resources, state, requested_at, claimed_at, generation, b.yield_by,
            r.candidate AS routed_candidate, r.routes, r.dependencies, r.approved, r.verified_digest
          FROM coordinator_grants_v7 g LEFT JOIN coordinator_odoo_borrows b ON b.request_id = g.id
          LEFT JOIN coordinator_routed_jobs r ON r.id = g.id ORDER BY sequence`).all();
        const histories = routeHistory(db, rows.filter((row) => row.routes && ['queued', 'held'].includes(row.state))
          .map((row) => ({ id: row.id, candidate: row.routed_candidate })));
        const planned = rows.some((row) => row.state === 'queued' && row.routes) ? routingPlan(db, histories) : null;
        const routeFields = (id) => {
          const { declared, withdrawn = [] } = histories.get(id) ?? {};
          return { ...(declared ? { declared_routes: declared } : {}),
            ...(withdrawn.length ? { withdrawn_routes: withdrawn } : {}) };
        };
        const quarantined = new Set(db.prepare('SELECT request_id FROM coordinator_quarantine').all().map((row) => row.request_id));
        const authority = db.prepare('SELECT epoch FROM coordinator_authority WHERE singleton = 1').get();
        const policy = db.prepare('SELECT fixtures FROM coordinator_policy WHERE singleton = 1').get();
        const handoff = hotfixHandoff(db);
        const suspended = handoffInProgress(handoff) ? handoff.holder_id : null;
        const priority = new Map(db.prepare(`SELECT staging_id, candidate AS critical_candidate,
          test_id AS critical_test_id, generation AS critical_generation, receipt_sha256
          FROM coordinator_critical_tests WHERE staging_id IS NOT NULL`).all()
          .map(({ staging_id, ...proof }) => [staging_id, proof]));
        return { epoch: authority?.epoch ?? null, fixtures: policy ? JSON.parse(policy.fixtures) : {},
          requests: rows.map(({ yield_by, routed_candidate, routes, dependencies, approved, verified_digest, ...row }) =>
            ({ ...row, state: quarantined.has(row.id) ? 'quarantined' : row.id === suspended ? 'suspended' : row.state,
            resources: JSON.parse(row.resources), age_seconds: age(row), ...holdFields(holds.get(row.id)),
            ...(yield_by ? { yield_by } : {}),
            ...(routes ? { routing: { candidate: routed_candidate, routes: JSON.parse(routes), ...routeFields(row.id),
              depends_on: JSON.parse(dependencies), approved_critical: Boolean(approved), verified: Boolean(verified_digest),
              offered_resource: resourceForSlot.get(planned?.assignments.get(row.id)),
              waiting_for: planned?.waiting.get(row.id) } } : {}),
            ...(priority.has(row.id) ? { ...priority.get(row.id),
              priority: row.id === handoff?.hotfix_id ? 'authorized' : 'verification-requested' } : {}) })) };
      }, 'DEFERRED');
    }
    if (command === 'check') {
      const wanted = [...new Set(values.map((value) => normalizeResource(value, root)))];
      return transaction(db, () => {
        const holds = holdsOf(db);
        const quarantined = new Set(db.prepare('SELECT request_id FROM coordinator_quarantine').all().map((row) => row.request_id));
        const rows = db.prepare(`SELECT id, owner, resources, state, requested_at, claimed_at FROM coordinator_grants_v7
          WHERE state IN ('held', 'queued') ORDER BY sequence`).all();
        return { resources: wanted.map((resource) => {
          const entries = rows.filter((row) => conflicts([resource], JSON.parse(row.resources))).map((row) => ({
            id: row.id, owner: row.owner, state: quarantined.has(row.id) ? 'quarantined' : row.state,
            resources: JSON.parse(row.resources), age_seconds: age(row), ...holdFields(holds.get(row.id)) }));
          return { resource, held: entries.some((entry) => entry.state !== 'queued'), entries };
        }) };
      }, 'DEFERRED');
    }
    if (command === 'inbox') {
      const [recipient] = values;
      if (!uuid.test(recipient) && !ownerPattern.test(recipient ?? '')) throw new Error('Invalid recipient.');
      return transaction(db, () => ({ messages: db.prepare(`SELECT seq, sender, sender_owner, kind, body, created_at
        FROM coordinator_messages WHERE recipient = ? AND acked_at IS NULL ORDER BY seq`).all(recipient)
        .map(({ sender, sender_owner: senderOwner, body, ...message }) => ({ ...message, from: sender, from_owner: senderOwner,
          body: JSON.parse(body) })) }), 'DEFERRED');
    }
    if (command === 'audit') {
      return transaction(db, () => ({ events: db.prepare('SELECT sequence, event, request_id, detail, created_at FROM coordinator_audit ORDER BY sequence').all()
        .map((row) => ({ ...row, detail: JSON.parse(row.detail) })) }), 'DEFERRED');
    }
    return transaction(db, () => {
      if (command === 'authority-init') {
        if (db.prepare('SELECT 1 FROM coordinator_authority WHERE singleton = 1').get()) throw new Error('Supervisor authority is already initialized.');
        reserveCapability(db, capability);
        db.prepare('INSERT INTO coordinator_authority VALUES (1, 1, ?)').run(hash(capability));
        audit(db, 'authority-init', null, { epoch: 1 });
        return { epoch: 1 };
      }
      if (command === 'handoff') {
        const authority = requireAuthority(db, capability);
        if (!/^[1-9][0-9]*$/.test(values[0]) || Number(values[0]) !== authority.epoch || capability === nextCapability) {
          throw new Error('Authority epoch or new capability is invalid.');
        }
        reserveCapability(db, nextCapability);
        const epoch = authority.epoch + 1;
        db.prepare('UPDATE coordinator_authority SET epoch = ?, capability_hash = ? WHERE singleton = 1').run(epoch, hash(nextCapability));
        audit(db, 'handoff', null, { from: authority.epoch, to: epoch });
        return { epoch };
      }
      if (command === 'policy-sync') {
        requireAuthority(db, capability);
        if (policyRevision(db) !== expectedPolicyRevision) throw new Error('Coordinator policy changed during sync. Retry from the project root.');
        const current = db.prepare('SELECT fixtures FROM coordinator_policy WHERE singleton = 1').get();
        const next = JSON.stringify(proposedPolicy);
        if ((!current || current.fixtures !== next)
            && db.prepare("SELECT 1 FROM coordinator_grants_v7 WHERE state IN ('queued', 'held') LIMIT 1").get()) {
          throw new Error('Cannot change fixture policy while requests are active.');
        }
        db.prepare('INSERT INTO coordinator_policy VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET fixtures = excluded.fixtures').run(next);
        audit(db, 'policy-sync', null, { fixtures: proposedPolicy });
        return { fixtures: proposedPolicy };
      }
      if (command === 'request' || routed) {
        const id = randomUUID();
        const capability = randomBytes(32).toString('hex');
        reserveCapability(db, capability);
        // Retain evidence for any request still named by a dependent.
        const cutoff = new Date(Date.now() - pruneAfterMs).toISOString();
        db.prepare(`DELETE FROM coordinator_routed_jobs WHERE id IN (
          SELECT id FROM coordinator_grants_v7 WHERE state IN ('released', 'cancelled') AND requested_at < ?
        ) AND id NOT IN (SELECT j.value FROM coordinator_routed_jobs r JOIN json_each(r.dependencies) j)`).run(cutoff);
        db.prepare(`DELETE FROM coordinator_odoo_borrows WHERE request_id IN
          (SELECT id FROM coordinator_grants_v7 WHERE state IN ('released', 'cancelled')
          AND (requested_at IS NULL OR requested_at < ?))`).run(cutoff);
        db.prepare(`DELETE FROM coordinator_grants_v7 WHERE state IN ('released', 'cancelled')
          AND (requested_at IS NULL OR requested_at < ?)
          AND id NOT IN (SELECT hotfix_id FROM coordinator_hotfix_v5)
          AND id NOT IN (SELECT id FROM coordinator_routed_jobs)`)
          .run(cutoff);
        db.prepare(`DELETE FROM coordinator_holds WHERE id NOT IN (SELECT id FROM coordinator_grants_v7)`).run();
        db.prepare(`DELETE FROM coordinator_messages WHERE created_at < ? AND (acked_at IS NOT NULL
          OR recipient IN (SELECT id FROM coordinator_grants_v7 WHERE state IN ('released', 'cancelled')))`).run(cutoff);
        db.prepare('INSERT INTO coordinator_grants_v7 (id, capability_hash, owner, resources, state, requested_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(id, hash(capability), owner, JSON.stringify(newResources), 'queued', now());
        if (flags.shared || flags.purpose || flags.runtime) {
          if (flags.purpose) refuseCredentialInAudit(db, flags.purpose);
          db.prepare('INSERT INTO coordinator_holds (id, shared, purpose, runtime) VALUES (?, ?, ?, ?)')
            .run(id, flags.shared ? 1 : 0, flags.purpose ?? null, flags.runtime ?? null);
        }
        if (routed) {
          const exists = db.prepare('SELECT 1 FROM coordinator_routed_jobs WHERE id = ?');
          const { declared, available } = routed;
          if (declared.dependsOn.some((id) => !exists.get(id))) throw new Error('Unknown routed prerequisite.');
          db.prepare('INSERT INTO coordinator_routed_jobs (id, candidate, routes, dependencies) VALUES (?, ?, ?, ?)')
            .run(id, declared.candidate, JSON.stringify(available), JSON.stringify(declared.dependsOn));
          refuseCredentialInAudit(db, declared.candidate);
          audit(db, 'request-routed', id, declared);
          audit(db, 'route-admission-digest', id, { sha256: hash(JSON.stringify(declared)).toString('hex') });
        }
        if (newResources.includes(criticalOdoo)) {
          const due = new Date(Date.now() + borrowYieldMs).toISOString();
          db.prepare(`UPDATE coordinator_odoo_borrows SET yield_by = ? WHERE yield_by IS NULL AND request_id IN
            (SELECT id FROM coordinator_grants_v7 WHERE state = 'held')`).run(due);
        }
        return { id, capability, state: 'queued', ...(flags.shared ? { shared: true } : {}) };
      }
      const handoff = hotfixHandoff(db);
      if (command === 'authorize-odoo-borrow' || command === 'settle-odoo-borrow') {
        requireAuthority(db, capability);
        const [id, value, path] = values;
        const row = db.prepare('SELECT * FROM coordinator_grants_v7 WHERE id = ?').get(id);
        if (!row || !JSON.parse(row.resources).includes(borrowedOdoo)) throw new Error('Borrowed Odoo request required.');
        if (command === 'authorize-odoo-borrow') {
          if (row.state !== 'queued' || criticalPending(db)) throw new Error('Borrow needs a queued request and no pending Critical work.');
          const clone = safeRef(value, 'owned disposable clone reference');
          refuseCredentialInAudit(db, clone);
          db.prepare('INSERT INTO coordinator_odoo_borrows (request_id, clone_ref) VALUES (?, ?)').run(id, clone);
          audit(db, command, id, { clone });
          return { id, state: 'authorized' };
        }
        if (row.state !== 'held') throw new Error('Held borrowed grant required.');
        requireGeneration(row, value);
        const borrow = db.prepare('SELECT clone_ref FROM coordinator_odoo_borrows WHERE request_id = ?').get(id);
        const evidence = readEvidence(path, ['request', 'generation', 'clone', 'stop', 'rollback', 'cleanup'], 'Borrow settlement');
        if (evidence.request !== id || evidence.generation !== row.generation || evidence.clone !== borrow?.clone_ref) {
          throw new Error('Borrow settlement must match the request, generation and authorized clone.');
        }
        for (const name of ['stop', 'rollback']) safeRef(evidence[name], name + ' evidence reference');
        const method = fixturePolicy(db)[borrowedOdoo];
        if (method) cleanupRecord(evidence.cleanup, method);
        else safeRef(evidence.cleanup, 'cleanup evidence reference');
        refuseCredentialInAudit(db, JSON.stringify(evidence));
        db.prepare("UPDATE coordinator_grants_v7 SET state = 'released' WHERE id = ?").run(id);
        db.prepare('DELETE FROM coordinator_quarantine WHERE request_id = ?').run(id);
        audit(db, command, id, evidence);
        return { state: 'released' };
      }
      if (command === 'authorize-critical-test') {
        requireAuthority(db, capability);
        const [id, candidate, reference] = values;
        if (!uuid.test(id) || !commitPattern.test(candidate)) throw new Error('Critical approval needs an exact candidate.');
        const test = db.prepare('SELECT resources, state FROM coordinator_grants_v7 WHERE id = ?').get(id);
        if (test?.state !== 'queued' || !JSON.parse(test.resources).includes(criticalOdoo)) {
          throw new Error('Critical approval needs a queued Critical test request.');
        }
        const approvalRef = safeRef(reference, 'Critical approval reference');
        refuseCredentialInAudit(db, approvalRef);
        db.prepare('INSERT INTO coordinator_critical_tests (test_id, candidate, approval_ref) VALUES (?, ?, ?)')
          .run(id, candidate, approvalRef);
        db.prepare('UPDATE coordinator_grants_v7 SET grant_fenced = 1 WHERE id = ?').run(id);
        audit(db, 'authorize-critical-test', id, { candidate, approvalRef });
        return { id, candidate, state: 'authorized' };
      }
      if (command === 'authorize-release') {
        requireAuthority(db, capability);
        const [id, input] = values;
        if (!uuid.test(id) || input.length > 65536) throw new Error('Invalid release authorization.');
        const record = releaseRecord(input);
        const serialized = JSON.stringify(record);
        refuseCredentialInAudit(db, serialized);
        const row = db.prepare('SELECT * FROM coordinator_grants_v7 WHERE id = ?').get(id);
        if (!row || row.state !== 'held' || !JSON.parse(row.resources).includes(staging)
            || row.generation !== record.generation
            || db.prepare('SELECT 1 FROM coordinator_quarantine WHERE request_id = ?').get(id)) {
          throw new Error('A current held staging grant is required.');
        }
        requireMatchingReleasePriority(handoff, id, record);
        db.prepare('INSERT INTO coordinator_release_authorizations (request_id, generation, record) VALUES (?, ?, ?)')
          .run(id, record.generation, serialized);
        audit(db, 'authorize-release', id, { generation: record.generation, mode: record.mode, candidate: record.new });
        return { id, generation: record.generation, mode: record.mode };
      }
      if (command === 'authorize-hotfix') {
        requireAuthority(db, capability);
        const [id, candidate, signer, reference, verifiedGeneration, verifiedDigest] = values;
        if (!uuid.test(id) || !commitPattern.test(candidate) || !['owner', 'mark'].includes(signer)) {
          throw new Error('Hotfix approval requires an exact candidate and an owner or Mark sign-off.');
        }
        if (handoff) throw new Error('A staging hotfix is already authorized or awaiting holder resumption.');
        const hotfix = db.prepare('SELECT resources, state FROM coordinator_grants_v7 WHERE id = ?').get(id);
        if (hotfix?.state !== 'queued' || !JSON.parse(hotfix.resources).includes(staging)) {
          throw new Error('Only a queued staging request can be authorized as a hotfix.');
        }
        const tested = db.prepare(`SELECT c.*, g.generation AS current_generation, g.state AS current_state,
          q.request_id AS quarantined FROM coordinator_critical_tests c
          LEFT JOIN coordinator_grants_v7 g ON g.id = c.test_id
          LEFT JOIN coordinator_quarantine q ON q.request_id = c.test_id
          WHERE c.staging_id = ?`).get(id);
        if (tested ? tested.candidate !== candidate || String(tested.generation) !== verifiedGeneration
            || tested.receipt_sha256 !== verifiedDigest || tested.current_generation !== tested.generation
            || !['held', 'released'].includes(tested.current_state) || tested.quarantined
          : verifiedGeneration !== undefined) {
          throw new Error('Priority authorization must attest to the exact submitted Critical test evidence.');
        }
        const approvalRef = safeRef(reference, 'hotfix approval reference');
        refuseCredentialInAudit(db, approvalRef);
        refuseCredentialInAudit(db, candidate);
        db.prepare('INSERT INTO coordinator_hotfix_v5 (singleton, hotfix_id, candidate, signer, approval_ref) VALUES (1, ?, ?, ?, ?)').run(id, candidate, signer, approvalRef);
        audit(db, 'authorize-hotfix', id, { candidate, signer, approvalRef,
          ...(tested ? { verifiedCriticalTest: tested.test_id, generation: tested.generation, receipt: verifiedDigest } : {}) });
        return { id, candidate, state: 'authorized' };
      }
      if (command === 'withdraw') {
        requireAuthority(db, capability);
        if (!uuid.test(values[0] ?? '')) throw new Error('Invalid request ID.');
        const row = db.prepare('SELECT state FROM coordinator_grants_v7 WHERE id = ?').get(values[0]);
        if (!row) throw new Error('Unknown request.');
        if (row.state !== 'queued') throw new Error('Only queued requests can be withdrawn. Quarantine held requests instead.');
        if (handoffInProgress(handoff) && values[0] === handoff.holder_id) throw new Error('Cannot withdraw a suspended holder.');
        const stopRef = safeRef(values[1], 'withdrawal reference');
        db.prepare("UPDATE coordinator_grants_v7 SET state = 'cancelled' WHERE id = ?").run(values[0]);
        finishRequest(db, values[0]);
        audit(db, 'withdraw', values[0], { stopRef });
        return { state: 'cancelled' };
      }
      if (command === 'quarantine' || command === 'recover') {
        requireAuthority(db, capability);
        if (!uuid.test(values[0] ?? '')) throw new Error('Invalid request ID.');
        const row = db.prepare('SELECT * FROM coordinator_grants_v7 WHERE id = ?').get(values[0]);
        if (!row) throw new Error('Unknown request.');
        const quarantine = db.prepare('SELECT previous_hash FROM coordinator_quarantine WHERE request_id = ?').get(row.id);
        if (command === 'quarantine') {
          if (row.state !== 'held' || quarantine) throw new Error('Only held requests can be quarantined.');
          const reason = safeRef(values[1], 'quarantine reason');
          quarantineGrant(db, row, reason);
          return { state: 'quarantined' };
        }
        if (JSON.parse(row.resources).includes(borrowedOdoo)) throw new Error('Use supervisor settlement for a held borrow, or a fresh request for queued work.');
        const stopRef = safeRef(values[1], 'stop reference');
        if (row.state !== 'queued' && !(row.state === 'held' && quarantine)) throw new Error('Held requests must be quarantined before recovery.');
        const oldHash = quarantine ? quarantine.previous_hash : row.capability_hash;
        if (timingSafeEqual(Buffer.from(oldHash), hash(nextCapability))) throw new Error('Recovery requires a new request capability.');
        const cleanup = quarantine ? cleanupEvidence(db, row, values[2]) : {};
        if (!quarantine && values[2]) throw new Error('Queued recovery does not accept cleanup evidence.');
        reserveCapability(db, nextCapability);
        db.prepare(`UPDATE coordinator_grants_v7 SET capability_hash = ?, state = 'queued', claimed_at = NULL,
          resources = CASE WHEN id IN (SELECT id FROM coordinator_routed_jobs) THEN '[]' ELSE resources END WHERE id = ?`)
          .run(hash(nextCapability), row.id);
        db.prepare('DELETE FROM coordinator_quarantine WHERE request_id = ?').run(row.id);
        audit(db, 'recover', row.id, { stopRef, cleanup });
        return { state: 'queued' };
      }
      if (['approve-routed-priority', 'verify-routed-result', 'requeue-routed'].includes(command)) {
        requireAuthority(db, capability);
        const [id, value, proof, digest] = values;
        const job = db.prepare(`SELECT r.*, g.state, g.generation, g.resources FROM coordinator_routed_jobs r
          JOIN coordinator_grants_v7 g ON g.id = r.id WHERE r.id = ?`).get(id);
        if (!job) throw new Error('Unknown routed request.');
        if (command === 'approve-routed-priority') {
          if (job.state !== 'queued' || value !== job.candidate || job.approved) {
            throw new Error('Priority approval requires the exact unapproved queued candidate.');
          }
          const approval = safeRef(proof, 'owner approval reference');
          refuseCredentialInAudit(db, approval);
          db.prepare('UPDATE coordinator_routed_jobs SET approved = 1 WHERE id = ?').run(id);
          audit(db, command, id, { candidate: value, approval, dependsOn: JSON.parse(job.dependencies) });
          return { state: 'authorized' };
        }
        requireGeneration(job, value);
        if (command === 'requeue-routed') {
          if (job.state !== 'held' || db.prepare('SELECT 1 FROM coordinator_quarantine WHERE request_id = ?').get(id)) {
            throw new Error('Requeue requires a current held routed grant.');
          }
          const { declared: { dependsOn } } = routedRequest(JSON.stringify({
            candidate: job.candidate, routes: JSON.parse(job.routes), dependsOn: JSON.parse(proof),
          }));
          const dependency = db.prepare(`WITH RECURSIVE prerequisites(id) AS (
            SELECT ? UNION SELECT j.value FROM prerequisites p
              JOIN coordinator_routed_jobs r ON r.id = p.id JOIN json_each(r.dependencies) j
          ) SELECT EXISTS(SELECT 1 FROM coordinator_routed_jobs WHERE id = ?) AS known,
            EXISTS(SELECT 1 FROM prerequisites WHERE id = ?) AS cycle`);
          if (dependsOn.some((prerequisite) => {
            const { known, cycle } = dependency.get(prerequisite, prerequisite, id);
            return !known || cycle;
          })) throw new Error('Unknown or cyclic routed prerequisite.');
          const checkpoint = readEvidence(digest, ['request', 'generation', 'candidate', 'resources'], 'Routed checkpoint');
          if (checkpoint.request !== id || checkpoint.generation !== job.generation || checkpoint.candidate !== job.candidate) {
            throw new Error('Checkpoint must match the request, generation and candidate.');
          }
          const evidence = checkpointResources(db, JSON.parse(job.resources), checkpoint.resources);
          refuseCredentialInAudit(db, JSON.stringify(evidence));
          db.prepare("UPDATE coordinator_grants_v7 SET state = 'queued', resources = '[]', claimed_at = NULL WHERE id = ?").run(id);
          db.prepare('UPDATE coordinator_routed_jobs SET dependencies = ? WHERE id = ?').run(JSON.stringify(dependsOn), id);
          audit(db, command, id, { generation: job.generation, candidate: job.candidate, dependsOn, evidence });
          return { state: 'queued' };
        }
        if (job.state !== 'released' || proof !== job.candidate || !/^[0-9a-f]{64}$/.test(digest) || job.verified_digest) {
          throw new Error('Verification requires the exact released candidate and a fresh receipt digest.');
        }
        refuseCredentialInAudit(db, digest);
        db.prepare('UPDATE coordinator_routed_jobs SET verified_digest = ? WHERE id = ?').run(digest, id);
        audit(db, command, id, { generation: job.generation, candidate: proof, digest });
        return { state: 'verified' };
      }
      if (command === 'ack') {
        const [recipient, seq] = values;
        if (uuid.test(recipient)) authenticate(db, recipient, capability);
        if (!/^[1-9][0-9]*$/.test(seq ?? '')) throw new Error('Invalid message number.');
        const changed = db.prepare('UPDATE coordinator_messages SET acked_at = ? WHERE recipient = ? AND seq = ? AND acked_at IS NULL')
          .run(now(), recipient, Number(seq)).changes;
        if (!changed) throw new Error('No unread message with that number for this recipient.');
        return { seq: Number(seq), state: 'acked' };
      }
      const row = authenticate(db, values[0], capability);
      if (command === 'send') {
        const [, recipient, kind, text] = values;
        if (!uuid.test(recipient ?? '') && !ownerPattern.test(recipient ?? '')) throw new Error('Invalid recipient.');
        if (uuid.test(recipient) && !db.prepare('SELECT 1 FROM coordinator_grants_v7 WHERE id = ?').get(recipient)) {
          throw new Error('Unknown recipient request.');
        }
        if (!messageKinds.has(kind)) throw new Error(`Message kind must be one of ${[...messageKinds].join(', ')}.`);
        let body;
        try { body = JSON.parse(text); } catch { throw new Error('Message body must be JSON.'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Message body must be a JSON object.');
        return { seq: Number(postMessage(db, recipient, row, kind, body)), state: 'sent' };
      }
      const routedJob = db.prepare('SELECT candidate, routes FROM coordinator_routed_jobs WHERE id = ?').get(row.id);
      if (command === 'withdraw-routed-route') {
        if (!routedJob || row.state !== 'queued') throw new Error('Route withdrawal requires a queued routed ticket.');
        const resource = values[1];
        const current = JSON.parse(routedJob.routes);
        const { declared, withdrawn } = routeHistory(db, [{ id: row.id, candidate: routedJob.candidate }]).get(row.id);
        // A repeat writes nothing.
        if (withdrawn.includes(resource)) return { state: 'queued', routes: current };
        // With incomplete history, removing a listed route cannot expand access.
        if (!current.includes(resource) && !declared?.includes(resource)) {
          throw new Error('Route withdrawal requires a listed routine route.');
        }
        const routes = current.filter((route) => route !== resource);
        db.prepare('UPDATE coordinator_routed_jobs SET routes = ? WHERE id = ?').run(JSON.stringify(routes), row.id);
        audit(db, command, row.id, { resource, routes });
        return { state: 'queued', routes };
      }
      if (command === 'set-routed-availability') {
        if (!routedJob || row.state !== 'queued') throw new Error('Route availability requires a queued routed ticket.');
        const { declared: admitted, withdrawn, damaged } = routeHistory(db, [{ id: row.id, candidate: routedJob.candidate }]).get(row.id);
        if (!admitted) throw new Error('Admitted routes are not recorded for this ticket.');
        let requested;
        try { requested = JSON.parse(values[1]); } catch { /* refused below */ }
        if (!Array.isArray(requested) || new Set(requested).size !== requested.length
            || requested.some((route) => !admitted.includes(route))) {
          throw new Error('Route availability requires a distinct subset of the admitted routes.');
        }
        if (withdrawn.some((resource) => requested.includes(resource))) {
          throw new Error('A withdrawn route cannot be restored.');
        }
        // Which route was withdrawn is unknown, so only removals are safe.
        const current = JSON.parse(routedJob.routes);
        if (damaged && requested.some((route) => !current.includes(route))) {
          throw new Error('Withdrawal evidence is damaged. No route can be restored to this ticket.');
        }
        const routes = admitted.filter((route) => requested.includes(route));
        if (JSON.stringify(routes) !== routedJob.routes) {
          db.prepare('UPDATE coordinator_routed_jobs SET routes = ? WHERE id = ?').run(JSON.stringify(routes), row.id);
          audit(db, command, row.id, { routes });
        }
        return { state: 'queued', routes };
      }
      const resources = JSON.parse(row.resources);
      const isBorrow = resources.includes(borrowedOdoo);
      const borrowed = isBorrow ? db.prepare('SELECT clone_ref, yield_by FROM coordinator_odoo_borrows WHERE request_id = ?').get(row.id) : null;
      if (command === 'fail-odoo-borrow') {
        if (!borrowed || row.state !== 'held') throw new Error('Held borrowed grant required.');
        requireGeneration(row, values[1]);
        const reason = safeRef(values[2], 'borrow cleanup failure');
        refuseCredentialInAudit(db, reason);
        quarantineGrant(db, row, reason);
        return { state: 'quarantined' };
      }
      const critical = resources.includes(criticalOdoo)
        ? db.prepare('SELECT * FROM coordinator_critical_tests WHERE test_id = ?').get(row.id)
        : null;
      if (command === 'request-hotfix-priority') {
        const [, generation, stagingId, receiptDigest] = values;
        if (!critical || !uuid.test(stagingId)) throw new Error('An authorized Critical test and a staging request are required.');
        if (!/^[0-9a-f]{64}$/.test(receiptDigest)) throw new Error('A SHA-256 receipt digest is required.');
        refuseCredentialInAudit(db, receiptDigest);
        const staged = authenticate(db, stagingId, nextCapability);
        requireGeneration(row, generation);
        const response = { id: stagingId, candidate: critical.candidate, state: 'verification-requested' };
        if (critical.staging_id === stagingId && critical.generation === row.generation && critical.receipt_sha256 === receiptDigest) {
          return response;
        }
        if (row.state !== 'held' || critical.staging_id || staged?.state !== 'queued'
            || staged.owner !== row.owner || !JSON.parse(staged.resources).includes(staging)
            || stagingId === handoff?.hotfix_id) {
          throw new Error('Priority needs a current Critical grant and its own queued staging request.');
        }
        db.prepare('UPDATE coordinator_critical_tests SET staging_id = ?, generation = ?, receipt_sha256 = ? WHERE test_id = ?')
          .run(stagingId, row.generation, receiptDigest, row.id);
        audit(db, 'request-hotfix-priority', stagingId, { testId: row.id, candidate: critical.candidate, submittedReceipt: receiptDigest });
        return response;
      }
      if (command === 'release-check') {
        const [, generation, candidate, mode] = values;
        if (row.state !== 'held' || !resources.includes(staging)
            || db.prepare('SELECT 1 FROM coordinator_quarantine WHERE request_id = ?').get(row.id)) {
          throw new Error('Current held staging grant required.');
        }
        requireGeneration(row, generation);
        const saved = db.prepare('SELECT record FROM coordinator_release_authorizations WHERE request_id = ? AND generation = ?')
          .get(row.id, row.generation);
        if (!saved) throw new Error('Release authorization missing.');
        const record = releaseRecord(saved.record);
        refuseCredentialInAudit(db, JSON.stringify(record));
        requireMatchingReleasePriority(handoff, row.id, record);
        if (record.new !== candidate || record.mode !== mode) throw new Error('Release candidate or mode mismatch.');
        return { ...record, project: commonDir, resource: staging, request: row.id };
      }
      if (command === 'check-held') {
        const resource = normalizeResource(values[1], root);
        if (row.state !== 'held' || !resources.includes(resource) || !row.generation
            || db.prepare('SELECT 1 FROM coordinator_quarantine WHERE request_id = ?').get(row.id)) {
          throw new Error('Request does not hold the specified resource.');
        }
        const candidate = values[2];
        if ((candidate !== undefined && !commitPattern.test(candidate))
            || (handoff?.hotfix_id === row.id && candidate !== handoff.candidate)
            || (critical && candidate !== critical.candidate)) {
          throw new Error('Hotfix grant does not match the exact authorized candidate.');
        }
        if (routedJob && candidate !== routedJob.candidate) throw new Error('Routed grant requires the exact candidate.');
        return { project: commonDir, id: row.id, generation: row.generation,
          ...(borrowed ? { kind: 'borrowed', clone: borrowed.clone_ref, yield_by: borrowed.yield_by } : {}) };
      }
      if (command === 'checkpoint-hotfix') {
        if (row.state !== 'held' || !resources.includes(staging)
            || !handoff || handoff.holder_id || handoff.hotfix_state !== 'queued') {
          throw new Error('A held staging grant and a queued authorized hotfix are required.');
        }
        requireGeneration(row, values[1]);
        const evidence = checkpointEvidence(db, resources, values[2]);
        refuseCredentialInAudit(db, JSON.stringify(evidence));
        db.prepare('UPDATE coordinator_hotfix_v5 SET holder_id = ? WHERE singleton = 1').run(row.id);
        db.prepare("UPDATE coordinator_grants_v7 SET state = 'queued', claimed_at = NULL WHERE id = ?").run(row.id);
        db.prepare('UPDATE coordinator_grants_v7 SET grant_fenced = 1 WHERE id IN (?, ?)').run(row.id, handoff.hotfix_id);
        audit(db, 'checkpoint-hotfix', row.id, { generation: row.generation, hotfix: handoff.hotfix_id, evidence });
        return { state: 'suspended' };
      }
      if (command === 'claim') {
        const borrowDetails = borrowed ? { kind: 'borrowed', clone: borrowed.clone_ref, yield_by: borrowed.yield_by } : {};
        const expected = values[1];
        if (expected !== undefined && (!routedJob || !routeSlots.has(expected))) {
          throw new Error('A route-specific claim requires an eligible routine resource and a routed request.');
        }
        if (row.state === 'held') {
          if (expected && resources[0] !== expected) throw new Error('Request already holds another route.');
          return { state: 'held', generation: row.generation, ...borrowDetails,
            ...(routedJob ? { resource: resources[0] } : {}) };
        }
        if (row.state !== 'queued') throw new Error('Only queued requests can be claimed.');
        if (handoffInProgress(handoff) && row.id === handoff.holder_id) return { state: 'queued' };
        if (routedJob || (resources.some((resource) => routeSlots.has(resource))
            && db.prepare(`SELECT 1 FROM coordinator_routed_jobs r JOIN coordinator_grants_v7 g ON g.id = r.id
              WHERE g.state = 'queued' LIMIT 1`).get())) {
          const { assignments, waiting } = routingPlan(db);
          const resource = resourceForSlot.get(assignments.get(row.id));
          if (!resource) return { state: 'queued', ...(routedJob ? { reason: waiting.get(row.id) } : {}) };
          if (expected && expected !== resource) return { state: 'queued', reason: 'assigned-elsewhere', resource };
          if (routedJob) {
            const generation = audit(db, 'claim', row.id, { resource });
            db.prepare(`UPDATE coordinator_grants_v7 SET state = 'held', claimed_at = ?, generation = ?,
              resources = ?, grant_fenced = 1 WHERE id = ?`).run(now(), generation, JSON.stringify([resource]), row.id);
            return { state: 'held', generation, resource };
          }
          // Fixed claims still follow legacy overlap checks for compound resources.
        }
        const pool = resources.find((resource) => odooPools.has(resource));
        const hasPendingCritical = Boolean(criticalPending(db));
        if (isBorrow && (!borrowed || hasPendingCritical)) return { state: 'queued' };
        if (pool === criticalOdoo && !critical) return { state: 'queued' };
        const priorityRequested = db.prepare('SELECT 1 FROM coordinator_critical_tests WHERE staging_id = ?');
        if (row.id !== handoff?.hotfix_id && priorityRequested.get(row.id)) return { state: 'queued' };
        const rank = queueRank(row.id, handoff);
        const others = db.prepare(`SELECT g.id, g.sequence, g.state, g.resources, c.test_id AS critical_approved, b.request_id AS borrow_approved
          FROM coordinator_grants_v7 g LEFT JOIN coordinator_critical_tests c ON c.test_id = g.id
          LEFT JOIN coordinator_odoo_borrows b ON b.request_id = g.id
          WHERE g.id != ? AND g.state IN ('held', 'queued')`).all(row.id);
        let enqueuedInPool = 0;
        const holds = holdsOf(db);
        const blocked = others.some((other) => {
          const competing = JSON.parse(other.resources);
          if (other.state === 'queued' && ((competing.includes(borrowedOdoo) && (hasPendingCritical || !other.borrow_approved))
              || (competing.includes(criticalOdoo) && !other.critical_approved)
              || (other.id !== handoff?.hotfix_id && priorityRequested.get(other.id)))) return false;
          const otherRank = queueRank(other.id, handoff);
          if (other.state !== 'held' && !(otherRank < rank || (otherRank === rank && other.sequence < row.sequence))) return false;
          if (pool && competing.includes(pool)) enqueuedInPool += 1;
          if (holds.get(row.id)?.shared && holds.get(other.id)?.shared) return false;
          return conflicts(resources, competing);
        });
        if (blocked || (pool && enqueuedInPool >= odooPools.get(pool))) return { state: 'queued' };
        const generation = audit(db, 'claim', row.id, {});
        db.prepare("UPDATE coordinator_grants_v7 SET state = 'held', claimed_at = ?, generation = ? WHERE id = ?")
          .run(now(), generation, row.id);
        if (row.id === handoff?.holder_id) finishRequest(db, row.id);
        return { state: 'held', generation, ...borrowDetails };
      }
      if (command === 'release') {
        if (isBorrow) throw new Error('Borrowed Odoo grants require verified supervisor settlement.');
        if (row.state !== 'held') throw new Error('Only held requests can be released.');
        const options = values.slice(1);
        const generation = options.at(-1)?.startsWith('--generation=') ? options.pop().slice('--generation='.length) : undefined;
        if (options.length > 1) throw new Error('Invalid release arguments.');
        if (row.grant_fenced || generation !== undefined) requireGeneration(row, generation);
        const cleanup = cleanupEvidence(db, row, options[0]);
        if (flags.result !== undefined) refuseCredentialInAudit(db, flags.result);
        db.prepare("UPDATE coordinator_grants_v7 SET state = 'released' WHERE id = ?").run(row.id);
        finishRequest(db, row.id);
        audit(db, 'release', row.id, { cleanup });
        const notified = notifyReleased(db, row, flags.result);
        return { state: 'released', ...(notified ? { notified } : {}) };
      }
      if (row.state !== 'queued') throw new Error('Only queued requests can be cancelled.');
      if (handoffInProgress(handoff) && row.id === handoff.holder_id) throw new Error('Cannot cancel a suspended holder.');
      db.prepare("UPDATE coordinator_grants_v7 SET state = 'cancelled' WHERE id = ?").run(row.id);
      finishRequest(db, row.id);
      audit(db, 'cancel', row.id, {});
      return { state: 'cancelled' };
    });
  } finally {
    db.close();
  }
}

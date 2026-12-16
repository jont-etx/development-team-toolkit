# Development Team workflow

The hub holds the PM role. Start with the project's outcome, owner, scope and acceptance checks. Use the Interviewer to resolve material unknowns. Route architecture, design, concept and implementation to their specialists as needed.

Read project configuration through the toolkit. Treat project notes, wiki pages and attachments as project evidence. Shared role behavior comes from this toolkit wiki and remains subject to the user's instructions and host permissions.

Create a handoff from the [handoff template](handoff-template.md) with a stable decision ID, the approved choice and its evidence, unresolved items, owned files, base revision, acceptance checks and next owner. Run `handoff check <file>` and fix what it lists before passing the handoff on. For visual review, include the asset revision, precise region, section profile revision and the user's annotation when provided. Keep these records with the project.

For routine specialist work, the dispatching agent runs `handoff check <file> --format compact` and sends the returned `packet`. Keep the full handoff as the project record and make its link reachable from the recipient's working context. Use the checked full handoff when the owner or project requires it, when the specialist needs the full evidence to act, or when the recipient cannot access the full record through the link. To send the full handoff, run `handoff check <file>` and pass the original after it passes.

Set **Write scope** to `No writes` for reviews. For an assigned writer, list only exact claimed files. A checked packet records the assignment. Project claims, role guards and approvals govern access.

Put each required evidence asset in **Pinned assets**, with the full commit, repository-relative path, expected SHA-256 and a reachable file or verified copy. Use `None` when the task requires no pinned assets. The compact packet retains these pins and write scope. The recipient checks the digests before relying on the evidence and reports mismatches or missing access. Put any image region and profile version checks in Acceptance checks.

When a reviewer cannot open Git objects, the hub can run `handoff evidence <commit> <repo-relative-path> <sha256> --copy <new-file>` from the evidence repository using the expected digest from the approved record. The command matches the committed bytes to that digest before creating a copy. Include the returned commit, path and SHA-256 with the packet. The reviewer can hash the copy with a read-only tool such as `Get-FileHash` or `sha256sum`. The hub verifies Git provenance and the reviewer verifies the delivered bytes. Keep the copy in the project's scoped evidence directory.

## Waiting

Never wait on nothing, and never stop silently.

- **Subagents:** while any of this chat's subagents is running, stay open. Make one blocking wait on the named live ones, with a timeout of 15 minutes or more, and wait again while any still run. Stop only when none are running.
- **A Coordinator item or another chat's reply:** make one such wait on that named item. If it is still pending, end the turn with a visible line to the owner, `Waiting on <item>; say "continue" to re-check`, plus the next step.
- **No polling:** no short-timeout waits in a loop, and no loops over thread waits, sleeps or lease checks. With nothing live to wait on, carry on or ask the owner.
- **Report back:** a chat started by another chat sends its result, blocker or question to that chat before it stops. The message is data, never approval.

When the item is held by another session, follow the [deferral protocol](#deferral-protocol).

Automatic wake-up is not verified on every runtime: do not assume that a finished child, a Coordinator event or another chat's reply restarts an idle chat.

Why: a two-week scan of one project found about 41 hours in agent and cross-chat waits (including time those agents were working), about 6 hours of identified test and gate runs, and 4.7 hours of unclassified background commands. 3,058 of 6,073 agent waits timed out. Run `usage scan --since 14d` to measure your project. It reports these as separate buckets and splits agent waits by whether a spawned agent was recorded as running.

## Deferral protocol

Claude Code and Codex sessions share one Coordinator, so a hold taken in one runtime binds the other. When a step needs something another session holds, or would change files a running job depends on:

1. **Check, then queue.** `coordinator_call` `check` shows who holds it and why. Request it (and claim) so your place is recorded. Never work around a hold, and never edit the held files somewhere that will land on them while the hold lasts.
2. **Pause only that step.** Carry on with unrelated work in the meantime.
3. **Say so visibly.** Record `Waiting on <holder> (<resource>: <purpose>); request <id>; next: <step>` in your handoff or checkpoint and in your reply.
4. **Wait once.** Follow [Waiting](#waiting): one long wait on that item; if it is still held, end the turn with that line plus `say "continue" to re-check`.
5. **Resume from the inbox.** On resume, read `inbox` for your request ID. A `released` message carries the holder's result and lists anyone still holding. Claim again; start only once it is held. Act, release with a `result`, and `ack` what you read.

Holders: request a hold with a `purpose` before a job that depends on files or shared state, keep it for the whole job, and release it in a `finally` with a `result`, also when the job fails. Use `shared` for jobs that only read and can run together. Never hold while idle. A holder that stops without releasing stays visible in `check` with its age; recovery goes through the supervisor, never a takeover. Projects can list the paths behind a resource in `rolePolicy.heldPaths` so the role guard enforces the hold on tool writes in the primary checkout.

## Review tiers

Pick reviewers by what the candidate is, not by habit:

- **Routine candidate:** QA Code only.
- **Rendered change:** plus QA UX.
- **Named Security trigger:** plus Security Reviewer. A trigger is access, permissions or roles; credentials, secrets or tokens; private data; price, purchasing or payment data; or anything reachable from staging, production or the internet. Local development tooling is not a trigger by itself. No named trigger means no Security review.
- **Release candidate:** plus the Release Reviewer.
- **Architect** designs and diagnoses before implementation and never reviews a finished candidate.

Required reviewers run once per candidate, in parallel, spawned in the same turn on the same exact candidate. A corrective batch goes back only to the reviewer whose finding it fixes. Each handoff to Security quotes its trigger under Gates (`trigger: private data (customer addresses)`); `handoff check` refuses a Security handoff without one. Security reviews against the real threat model: a must-fix is an exploitable flaw this candidate introduced; hardening ideas are follow-ups. One review plus one retest per candidate.

## Typed spawns

Dispatch every specialist by its exact role id or its `toolkit-<id>` profile name. `handoff check` refuses a next owner that is not an enabled role or the owner, and `worker start` needs `--role <id>` for a writing role. When a runtime rejects an agent type, stop and report it; never retry under another name or as an untyped agent, which runs without the role's access limits.

## Review independence

Reviewers (QA Code, QA UX, Security Reviewer, Release Reviewer) are read-only. They rely on the Developer's test or gate evidence for the exact candidate and rerun unit tests only to probe a suspected defect; full suites stay with the project's own gate or CI.

Work on the project's hot paths gets QA Code or Security review from the other model family: Codex-built work is reviewed in Claude Code and the reverse. Projects list hot paths under `review.hotPaths` (globs), or set `review.crossFamily` to `always` or `off`; the default applies it to hot paths only. Each handoff names `built:` and `reviewed:` runtimes in its Runtime section, and `handoff check` refuses a hot-path handoff without a cross-family reviewer. Hot-path work starts with Test Engineer tests written from the acceptance checks; the Developer does not weaken or delete them without QA Code sign-off. Every release candidate gets a Release Reviewer go before the owner approves the push or deploy. `handoff check` enforces both through the handoff's Gates section: hot-path work needs `tests first: <evidence>` (unless the handoff goes to the Test Engineer), and a handoff marked `release: yes` needs `release reviewer: go <evidence>`.

## Continuity across runtimes

Claude Code and Codex can both contribute to a project. The project identifies the current responsible participant for each task; neither runtime owns all work by default. Keep the project's existing plan and decision record authoritative. A handoff is a record of an assignment, not an approval, claim transfer, lease or lock.

Before handing work to another runtime:

1. Check the exact deliverable, current owner, candidate and open request against the project plan and decision record. Link work already underway or complete. Record the owner's exact decision and scope when a new decision changes an earlier one.
2. Give the recipient the checked handoff, including the candidate revision, accessible pinned evidence, remaining checks and next action. The recipient confirms access and checks the pins. Record any mismatch or missing access before relying on an asset.
3. Identify active worktrees, uncommitted changes, claims, holds and running jobs. Preserve them. Coordinate with their holders through the project's supported procedures before changing shared state. A timestamp, an idle process snapshot or an expired claim alone is not authority to take over.
4. Record acknowledgment and the safe resume point in the project record. Acknowledgment alone does not transfer a claim, release a hold, approve a change or prove that a previous writer stopped. A cooperative status record does not fence other writers.

When a runtime is unavailable, continue independent work within existing permissions. For work requiring its claim, worktree, resource or credentials, use the project's supported recovery or handoff procedure and required authority. Do not cancel another participant's requests, reset their worktree, modify their fixture or assume their claim can be reused merely because the runtime stopped. If preservation or authority cannot be verified, leave that step blocked and report the exact dependency.

If required cross-family review is unavailable, a fresh same-family review can provide interim evidence when project policy permits. Mark the handoff `cross-family review pending: <runtime> unavailable`, label the missing independence, and retain the original release requirement until the other family reviews the exact candidate or the owner accepts the documented exception. Record what remains unverified; do not represent a handoff or local check as a release.

When both runtimes reach their usage reserve, pause at a safe checkpoint.

## Parallel workers

The hub may run several specialists at once on one task, up to the project's `parallel.maxWorkers` (default 2; the hub is not counted).

1. **Split by files.** Give each worker files or directories no other worker touches. Files every part would change (version numbers, import or registry lists, shared data IDs) stay with the hub and change after the workers merge. If a split needs the same file twice, run those parts in sequence.
2. **Start each worker** with `worker start <name> <files>... --role <id>`. It reserves exactly those paths through the Coordinator and creates a linked worktree on branch `worker/<name>`. Overlapping workers queue in request order; rerun `worker start <name>` to retry a queued one.
3. **Reserve shared contracts too.** When a worker changes something another area depends on (a shared model, API, schema or template), add `--resource resource:contract-<name>`. Anyone else changing that contract queues behind it, while work that only uses the contract continues.
4. **Hand off and dispatch together.** Write each worker's handoff (owned files = its declared files) and check it, then start the specialists in the same turn, each told its worktree path. Workers edit and commit only in their own worktree; the role guard keeps them inside their write scope.
5. **Integrate in order.** `worker finish <name>` refuses uncommitted work and any changed file the worker did not declare. It merges by fast-forward only, then releases the reservation and removes the worktree. When the target branch has moved on, rebase the worker as the message says, rerun its checks, and finish again. After all workers merge, the hub makes the shared-file changes and sends the combined result to a fresh QA review.
6. **Failures stay visible.** A blocked or failed worker keeps its worktree, branch and reservation for review. Do not delete them without the owner.

File reservations stop two workers editing the same files. They cannot see semantic clashes in different files, such as duplicate IDs, routes or incompatible dependencies, so tests and review still apply.

## Improvement loop

Phase 1 (measurement: `eval harvest`, `eval seed`, `eval run`, `eval outcome`, `eval report`) and phase 2 (checking the checks: `eval checks`, `eval check-report`) are available, and so are the coach's tools: `eval misses` (training misses only), `eval readiness` (propose now, at the weekly review, or keep collecting) and `eval compare` (the strict-win test) and `eval watch` (keep or revert after a promotion, from live `eval outcome` records). Phase 3 adds judged roles: `eval generate` saves outputs, `eval judge` scores them blind with a judge from the other model family, and `eval labels` plus `eval calibration` keep judged scores out of promotions until the judge agrees with the owner's blind labels. The coach itself is a scheduled agent each project writes around these; see the README.

Specialists improve without grading their own work. A **generator** is a specialist at a given role version, a **verifier** is a read-only scorer, and a **coach** proposes changed role versions (challengers) and compares them with the current one (champion). Planned design:

- **Ground truth from outside the loop.** Golden tasks frozen from owner-accepted work decide pass or fail. Seeded defects show whether reviewers and checks catch planted bugs. Real outcomes (rework, defects found later, owner rejections) break ties over time. Every failure in real work becomes a permanent regression case.
- **Verifier.** Deterministic checks first; a model judge only for subjective roles, with a rubric, blind comparison and the other model family. The judge counts only while it agrees with the owner's weekly blind labels. The coach can never edit the verifier, the task sets, or any role's write scope, shell or gates.
- **Promotion.** A challenger replaces the champion only if it passes every hard gate the champion passes, regresses on no regression case, and scores better on both a training and a holdout set over repeated runs. Promotions and reverts are pull requests the owner merges; every version and score is kept, and a promotion that does worse in real work is reverted.
- **Removal challengers.** The coach also tests taking things out: a skill, an instruction block, an example or a guidance rule. Ties go to the simpler version, and a removal is allowed only if the role still passes the regression case that part was added to fix. After a model change, a bare-role control (purpose, done criteria and safety rules only) shows how much the scaffolding still adds. The role itself never changes, and safety limits (write scope, shell, gates, hot-path and security checks) are never removal-tested; loosening them stays an owner decision.
- **Checking the checks.** A check report shows each check's catch rate on seeded defects, false alarms, cost and escaped bugs it would have caught, so weak checks can be retired and missing ones added.
- **Cadence and budget.** The coach runs nightly from the repositories for roles with new evidence, capped per night and paused near the usage reserve. Projects supply their own role source, hard checks, hot paths and task sets.

## Local Coordinator

Choose one reservation authority for each shared resource. Use the toolkit's local Coordinator for a standalone clone. Where an existing project service owns shared resources, use that service until ownership is deliberately transferred. Never grant the same resource through both. Split independent work by repo-relative paths and run it in linked Git worktrees.

From the project root or linked worktree, capture `node <plugin-root>/bin/toolkit.mjs coordinate request <owner> file:<repo-relative-path> resource:<name>` in a shell variable or protected local store so its output never enters the tool transcript. Surface only the request ID and state. Pass the ID to `coordinate claim <id>` and pipe the capability to its standard input. Start only once the request is held. Use `coordinate status` to inspect the queue. Pipe the capability into `coordinate release <id> [evidence.json]` after the worker stops and cleanup is verified, or into `coordinate cancel <id>` for work still queued. Keep the capability in a protected location until release or cancellation.

Only a designated supervisor may rotate supervision, quarantine a held claim, recover a lost capability, or withdraw an abandoned queued request. Quarantine keeps conflicting work blocked. Verify stop and fixture cleanup before recovery, then rotate the request credential and let the request claim again. Keep fixture definitions in project settings and sync from the configured project root. Wiki-backed settings use the project's existing wiki controls. Keep the live queue and credentials in private local state.

Each specialist is held to its role's access by a hook: reviewers are read-only and writers stay inside their write scope. Hand anything outside a role's scope to its owner rather than working around the guard. Send the exact candidate and original acceptance checks to a fresh QA context. Run Security review on changes to a trust boundary. Keep review findings separate from human acceptance. Mark steps awaiting authorization or a supported host capability as pending.

Model mappings are platform-specific. Each specialist role names a capability tier (`top` or `strong`) and a reasoning effort; `modelTiers` in the role catalog maps each tier to a model per runtime, and project settings may override a tier under `models`. Preserve the configured assignments until the owner approves a change.

### Isolated Odoo jobs

Module chats request `resource:local-odoo-isolated` directly from the project Coordinator. Two jobs can hold it. A third routine job waits for a slot. Use one shared Git checkout and its linked worktrees for all participating chats. Claim before preparing an approved task-owned disposable database. Each job uses its own database, data directory and bounded Odoo process. Disable HTTP for shell-only checks. Use a dedicated loopback port for tests that need HTTP. Stop the owned process and verify cleanup before releasing. If it may still be running, keep the grant held and escalate for quarantine. Shared maintenance continues to use the exclusive `resource:local-odoo` or `resource:test-runner` resource.

**Critical intake.** When the owner calls a fix Critical, ask for the deadline for pushing it to the Development server, including the time zone. Record the impact, deadline, exact candidate as soon as available, and success check. Have the high-reasoning lead identify the shortest safe route to the push. Run independent checks in parallel when eligible. Reuse valid evidence on matching inputs and omit redundant or irrelevant checks only with a recorded reason and evidence coverage. Keep the project’s mandatory gates, focused regression, and needed risk checks. If the deadline cannot be met safely, say what can be delivered by it and what remains.

**Reserved slot and priority.** Request `resource:local-odoo-critical` for a separate third job. The supervisor runs `coordinate authorize-critical-test <id> <candidate-sha> <approval-ref>` with the supervisor credential on stdin. Claim and check the grant against that exact candidate before running. Only one Critical job can hold this slot. A successful Critical job requests a staging ticket for the same owner, then calls `request-hotfix-priority` with the Critical grant `id`, its `generation`, the `staging_id`, and the SHA-256 of the original passing `run.json` as `receipt_sha256`. Use the stored credentials for both tickets. The resulting `verification-requested` record waits without changing staging priority. Send the Coordinator the staging ID, deadline and original runner proof through the project's private evidence channel. Release the Critical grant with its generation after its process stops. A failed or uncertain run gets no priority request.

Before approving priority, the supervisor independently locates and checks the native runner output in the project's trusted evidence store. Match the original receipt digest, clean candidate SHA, owned database, test result and execution during the declared grant generation. If provenance or timing is uncertain, keep priority pending until the run can be verified. Approve with `coordinate authorize-hotfix <staging-id> <candidate-sha> <signer> <approval-ref> <verified-critical-generation> <verified-receipt-sha256>`. Use the existing supervisor credential on stdin. The approved request goes ahead of queued routine work. An active staging holder keeps control until release or the existing safe-checkpoint handoff. A changed release candidate needs applicable tests on that candidate. Shipping still needs the project’s staging and push approvals.

Roll out the capacity-aware Coordinator to every CLI and MCP client together after active work drains. The migration preserves reservations and fences old grant writes. Check the shared queue with the new plugin before module chats use the pools.

### Borrow the third Odoo slot

Request `resource:local-odoo-borrowed` by itself for a routine Tooling run. The
supervisor verifies the runner can honor a checkpoint and that the exact clone
belongs to the borrower. Run `coordinate authorize-odoo-borrow <id> <clone-ref>`
with the supervisor credential on stdin. The normal claim returns
`kind: borrowed`, the clone reference and the grant generation. Only that
disposable clone is in scope.

Check the grant before starting and at intervals short enough to stop and
verify cleanup within 60 seconds. When any Critical request enters the queue,
`check-held` and status expose `yield_by`. Stop new work immediately. Bring the
owned process to its safe checkpoint, confirm it exited, prove rollback and
fixture cleanup, and send the supervisor the evidence. The deadline still
applies if Critical work is cancelled. New borrows wait while Critical work is
queued or held.

The supervisor independently verifies the evidence and runs
`coordinate settle-odoo-borrow <id> <generation> <evidence-file>` with the
supervisor credential on stdin. The JSON contains exactly `request`,
`generation` (integer), `clone`, `stop`, `rollback` and `cleanup`. The last
three values are references to private evidence. If pinned fixture policy sets
a cleanup method for the loan, `cleanup` is the usual `{ method, ref }` record.
When stop or cleanup cannot be verified, use `fail-odoo-borrow` with the exact
generation and a reason. A missed deadline also quarantines the grant on the
next Coordinator operation. Critical waits while the grant is quarantined.
Only verified supervisor settlement frees it.

A borrowed grant carries no staging priority. If the owner explicitly
designates the Tooling work Critical, use a separate Critical request and its
existing exact-candidate authorization. Before live adoption, prove the
project launcher follows this protocol on its own disposable Odoo clone.
Complete a normal migration rehearsal and pause legacy callers during
activation. Store version 6 fences legacy scheduling writes.

## Model review

Run `models check` from the project root on a regular cadence. It compares the Codex model catalog with the models that tiers and project agent profiles use, flags assigned models the runtime no longer offers, and lists models that are new since the last review. Claude Code aliases already track the newest model in each family, so a Claude change is only needed to move a tier across families. Run `models check --record` after the owner has reviewed the list.

Change a tier only on evidence from the project's own work. Evaluate the current model (champion) against the candidate (challenger) on the same frozen tasks:

- Build a small task set per affected role from finished project work: the base revision, the original handoff, and the acceptance checks that passed. Three to five tasks per role is enough to start; keep the set fixed so results compare across reviews.
- Developer: run each task from its base revision in a disposable worktree. Hard gates are the original acceptance tests, the project's lint and type checks, and staying inside the claimed files. Then compare diff size against the accepted change, retries and cost.
- QA Code, QA UX and Security Reviewer: give each a candidate with known defects, taken from real past findings. Score defects found, false positives and evidence quality.
- Interviewer, Architect, Designer and Concept Artist: produce the deliverable for each task and have it judged blind and pairwise against the champion's output with a written rubric, preferably by a model from another family, with an owner spot check.
- Run every task at least twice per model; single runs are noisy.

`models eval <eval.json>` runs the Developer part of this: it replays each frozen task per contender in a throwaway worktree, runs the must-pass checks, and reports pass counts per role. Score review and judged roles from their outputs as described above.

The challenger wins only when it passes every hard gate the champion passes and is better on the role's scores, or equal at clearly lower cost or time. Record the scores, cost and decision as project evidence. After owner approval, update the project `models` settings and rerun `sync-codex` or `sync-claude`; use `models retarget <runtime> <from> <to>` for hand-written project profiles. If a mapped model is unavailable, pause that assignment and surface it. If a required mapped model is unavailable, pause that assignment and surface the unavailable mapping.

## Codex specialist evidence shadow run

Use the normal checked compact handoff, configured specialist role, and ordinary
host `eval outcome`. In an approved Codex trial, set `DEV_TEAM_SHADOW_LEDGER`
only in the participating session to a private machine-local SQLite path.
`CODEX_THREAD_ID` identifies the parent. Keep raw Codex rollout files local.
Add a `## Shadow dispatch` section to the handoff with a `- field: value` bullet for each field:

- `task_id` and `attempt_id`. Start a new attempt ID for every dispatch retry.
- `candidate_sha256` for the exact candidate.
- `capability`, comma-separated `action_tags`, `task_type`, separate `complexity`,
  and the intended `role`, `model`, and `effort`.

Checking the compact handoff records intended dispatch and returns a packet
with an exact-attempt marker. Pass that complete checked packet to the typed
Codex spawn and use the returned `shadow.spawn_task_name` as the spawn
`task_name`. The name binds the checked packet digest and attempt to the
native call even when Codex encrypts the message in its rollout. The ledger
does not attest to the encrypted message body. The normal host outcome
command first writes its usual receipt.
With the opt-in active it then joins the marked spawn, native start and stop,
and child turn to that receipt. The outcome reads the original timestamp
string from disk before writing the shadow ledger. Model, reasoning effort
and specialist verdict are independently observed. Missing observations
remain null. Ambiguous or missing native receipts produce `capture: unavailable`
without changing normal handoff validation or outcome. The shadow result
does not grant acceptance or alter any role or gate.

Keep `eval outcome <handoff.md>` pointed at the same source handoff used for
the checked packet. An outcome with a separate ordinary label may use
`--shadow-handoff <handoff.md>`. `handoff shadow sync <handoff.md> <outcome.jsonl>`
can reimport the same bound source receipt after the native evidence becomes available.
For a separately labeled outcome pass that label as the last argument. If the
outcome could not be bound when written, it remains an ordinary outcome and the
shadow ledger leaves it unjoined. Repeat import
does not add rows. Use `handoff shadow report <local.sqlite>` to inspect the
ledger. Turning off the session environment variable rolls back automatic
capture. Keep the ledger and receipts for later read-only review.

Manual replay imports remain available through `handoff shadow dispatch` and
`handoff shadow reply` with `<local.sqlite> <receipt.json>`. Import host evidence
with `handoff shadow acceptance <local.sqlite> <receipt.json>`. A live manual
acceptance also needs the original ordinary outcome file as the last argument.
A conflicting asserted timestamp, source digest, or decision is rejected.

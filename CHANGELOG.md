# Changelog

Releases are tagged `vX.Y.Z`. `node scripts/release.mjs <version>` adds the next entry from the commits since the
last tag.

## 0.20.1 - 2026-12-11

- fix: score planted bugs only from findings near the planted file, ignoring keywords the prompt already contains; rows from the old scorer are re-run

## 0.20.0 - 2026-12-10

- feat: capture optional specialist evidence in a local shadow ledger
- feat: capture Codex handoff outcomes from source receipts
- fix: bind Codex ledger attempts to visible native task names

## 0.19.1 - 2026-12-10

- feat: pin evidence and scope in compact handoffs

## 0.19.0 - 2026-12-08

- feat(coordinator): shared holds, hold purpose, check, durable mailbox and held-path guard

## 0.18.1 - 2026-12-07

- docs: default routine specialist dispatch to compact handoffs

## 0.18.0 - 2026-12-07

- feat: draft compact handoffs and pinned evidence verification

## 0.17.1 - 2026-12-02

- test(evals): Pick the scope row regardless of ledger file order
- feat(evals): Keep each reviewer's answer in its ledger row

## 0.17.0 - 2026-11-30

- Add reversible route availability, route admission validation, and indexed Coordinator audit lookup.

## 0.16.0 - 2026-11-30

- feat(evals): Capture judged deliverables from isolated copies
- feat(coordinator): lend idle Critical Odoo capacity safely
- test: define cross-host routing and dependency priority
- feat(coordinator): plan eligible routes and prerequisite order
- test: exercise routed claims through coordinator CLI
- feat(coordinator): route queued local test grants across eligible slots
- fix(coordinator): fence all legacy views from routed grants

## 0.15.0 - 2026-11-24

- Add two routine isolated Odoo test slots and one supervisor-authorized Critical slot.
- Request staging priority after a passing Critical run and retain the existing release approvals.
- Ask for the push deadline at Critical intake and document how to reuse evidence and avoid redundant tests.

## 0.14.0 - 2026-11-24

- feat(coordinator): Authorize scoped staging and cooperative hotfix handoff

## 0.13.1 - 2026-11-24

- Correct the usage scan, its figures and the waiting rule

## 0.13.0 - 2026-11-24

- Add waiting and review-tier rules, typed spawns, a usage scan and the memo skill

## 0.12.0 - 2026-11-23

- Add judged roles: saved outputs, a blind judge and owner calibration

## 0.11.0 - 2026-11-23

- Add the post-promotion watch window and write one file per outcome

## 0.10.0 - 2026-11-23

- Add coach tools: training misses, a readiness gate and the strict-win comparison

## 0.9.0 - 2026-11-23

- Write each eval run to its own ledger or checks file

## 0.8.0 - 2026-11-23

- Add eval checks and check-report (improvement loop phase 2)

## 0.7.2 - 2026-11-23

- Accept --evals-dir before or after the eval action and add --task to eval run

## 0.7.1 - 2026-11-23

- Let eval commands keep tasks in another repository with --evals-dir

## 0.7.0 - 2026-11-23

- Document the planned generator, verifier and coach improvement loop
- Add removal challengers to the planned improvement loop
- Add eval harvest, seed, run, outcome and report (improvement loop phase 1)

## 0.6.0 - 2026-11-21

- Add release script, update-installs and handoff gates
- Pass test files explicitly in the release script

## 0.5.0 - 2026-11-21

- Add guided setup skill, setup scan and doctor
- Accept CRLF checkouts in the setup skill test

## 0.4.0 - 2026-11-21

- Add parallel workers with file and contract reservations

## 0.3.0 - 2026-11-21

- Add Test Engineer and Release Reviewer, cross-family review and runtime fallback

## 0.2.0 - 2026-11-21

- Enforce role access with a guard hook in Claude Code and Codex

## 0.1.12 - 2026-11-20

- Add handoff check, local MCP credentials, and models eval

## 0.1.11 - 2026-11-20

- Prune retired profiles and old requests, add supervisor withdraw

## 0.1.10 - 2026-11-20

- Run the Coordinator tool without approval prompts in Codex
- Fetch full history in CI for the legacy-migration test

## 0.1.9 - 2026-11-20

- Ship the Coordinator MCP server from the plugin

## 0.1.8 - 2026-11-20

- Add Claude Code support alongside Codex
- Map roles to model tiers and add model review

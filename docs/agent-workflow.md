# Agent workflow (parallel work)

This is the repository copy of the master plan's §0 execution contract and §13 agent roster/rhythm (the plan is supplied by the operator, not stored here). Tool-enforced rules and the tiered definition of done (verification proportional to the diff) are in `../AGENTS.md`; cross-repo rules are in the workspace `../../AGENTS.md`. The coordinator splits work and reviews; agents own files and do not decide scope.

## Roles and file ownership

- One owner per file and per directory in a wave. Never write into another agent's area, even for a one-line formatting fix. If two tasks need the same file, stop and ask the coordinator.
- Write agents work in their own worktree; the coordinator, verifier and integrator do not own feature files. The integrator alone writes `CHANGELOG.md`, version bumps and release tags. **Feature agents never edit `CHANGELOG.md`.**
- A work package (WP) is bounded: one stream, a named file list, a named acceptance check. Do not widen it to "while I am here" fixes. No speculative abstractions, no new top-level folder in `src/`, no new file role suffix without asking.
- Report every task as DONE / SKIPPED / DEFERRED / USER-VISIBLE with the commands you ran and their outcomes, risks, and anything you could not verify. A green tick without command output is not a report. If a check was already red before your change, show the evidence.

## Worktrees and branches

- Create one worktree per agent at the program root (`worktrees/`), off the current integration branch. Symlink `node_modules`, copy `.env`; never write into another agent's tree, and never stage or commit in another repo.
- Branch names are `wp/<wp-id>/<short-slug>`, lowercase kebab-case — for example `wp/a2-query-engine`, `wp/h2-docs`, `wp/g1-session-ban`. One branch per WP; do not develop two WPs on one branch.
- Stage only your own files. No `git add -A`, no `git add .`, no rebasing another agent's branch. Treat any file you did not read first as someone else's work.
- Keep the worktree until the WP is merged; deleting it early loses the diff the verifier needs.

## Before you start

1. Read `architecture.md` for the current tree, `../AGENTS.md` for enforced rules and verification tiers, the workspace `../../AGENTS.md` for cross-repo rules, and your WP's acceptance criteria.
2. Confirm the contract origin: a shared shape, enum, error code or client type starts in `sdk/`, then the server, then the website. A data/authorization/state decision starts in the server; rendering starts in the website. Do not work around the chain.
3. Restate the file list and the exact commands for the gate in your report before editing, so a reviewer can tell when scope changed.

## Gates (before you call a WP done)

The table below is the **Tier 3 (shared/release) gate**; per-repo tiers in each
repo's `AGENTS.md` define the smaller runs for isolated changes (docs-only = no
repo-wide checks at all). Run from the touched repo's root, after your last
**in-scope** edit, and report each outcome (an edit invalidates results only for
its scope):

| Repo         | Commands                                                                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sdk/`       | `bun run build`, `bun run lint`, `bun run check-types`, `bun run test`                      | Contract changes also need schema↔SDK parity and serialization tests; a hardcoded count is not parity.                                                                                                                                                                                                                                                                                                                                                  |
| `reelvault/` | `bun run format`, `bun run lint`, `bun run test`                                            | `format` writes Bun formatter fixes; `lint` is the gate for **every** static check (`fmt`, `lint`, `types`, `deadcode`, `duplicates`, `tests`, `awaits`, `blocking`, `guard`, `migrations`). `bun run lint types` is the type check — there is no `check-types` script here. `bun run coverage` runs in CI; add `bun run lint migrations` and `bun run db:check` for schema changes; benchmark hot paths before/after with `bun run benchmark <suite>`. |
| `website/`   | `bun run format`, `bun run lint`, `bun run check-types`, `bun run deadcode`, `bun run test` | `format` is formatting only; `lint:biome` writes fixes; `lint:ci` is read-only. For changed components/hooks: scoped `bunx react-doctor@latest --scope changed --blocking warning` (full 100/100 is the Tier 3/release gate, per `website/AGENTS.md`). Add `bun run build` for bundle/routing changes.                                                                                                                                                  |

- A wave gate is automated DoD + review + read-only verifier. A contract change additionally needs an OpenAPI/SDK parity check; a migration needs the migration upgrade and drift checks; a performance claim needs before/after numbers from `bun run benchmark`; a UI change needs a browser check.
- Zero suppression to get green: no `oxlint-disable`, `@ts-ignore`, `@ts-expect-error`, `test.skip`, `test.todo`, `.only`, or `knip ignore`. Fix the root cause. A deliberately ordered pair of awaits is documented, not suppressed.
- Docs-only work does not get a repo-wide format/lint sweep: verify the links, relative paths and command names you changed, and say so in the report.
- Three human gates only: (1) D-001…D-015 and scope freeze, (2) migration and breaking changes, (3) SDK publication and release. Everything else is default-accepted for an owned WP; do not wait for permission.

## Rebase before merge

1. Fetch the integration branch and rebase **your own** branch onto it: `git fetch && git rebase origin/<integration-branch>`. Never rebase a branch you do not own and never force-push a shared branch.
2. Resolve conflicts from your own files only. If a conflict is in another agent's file, stop and ask the coordinator; do not pick a side to "keep the build green".
3. After rebase, re-run the tier-appropriate gate (the full table when shared files moved or conflicts touched them). A clean pre-rebase run is not evidence for the merged state. Re-run contract parity if a sibling repo moved.
4. Push your branch, open the merge request with the WP id, files touched, gate output and verifier notes, then stop editing. The integrator merges sequentially; sequencing, not simultaneity, is the conflict-resolution strategy.

## Conflict-resolution rules

- Ownership prevents most conflicts; when it does not, the owner of the file decides the final content and the other agent drops its competing change. A formatter never resolves a semantic conflict.
- Merge order is **SDK → server → website → plugins → docs**. If a contract moved after your rebase, re-derive your change from the new contract rather than patching around it.
- Never resolve a conflict by deleting a check, a test, a migration or another agent's behaviour. If resolution requires a scope decision, escalate.
- After a conflict, re-check the query contract (`query-contract.md`), version pins (`release-1.4.0.md`) and human gate 2 before re-reporting DONE.

## SDK sync procedure

1. Land the contract change in `sdk/` first (`common/contract/`, client types, plugin host API, event map). Run the SDK gate: `build`, `lint`, `check-types`, `test` plus schema↔SDK parity tests for the changed shape.
2. Do not copy `dist/` into another repo. Publication is a tag-driven, human-approved step from `sdk/` with provenance; human gate 3 owns it.
3. After publication, bump `@reelvault/sdk` to the **exact** published version in `reelvault/`, `website/` and each plugin consumer (including the template). Rebuild the SDK before refreshing the website's local copy; never import SDK value symbols from the website's root barrel.
4. Re-run all consumers' gates and check the field, enum or error code end to end. A contract change after publication needs a new SDK version and a fresh round of bumps — no silent edits to an already published version.
5. Only the integrator raises versions in `package.json`, writes release entries and tags. See `release-1.4.0.md` for the publish gate and version-alignment table.

## Merge checklist

- [ ] WP id and owner named; changes stay inside the owned file list.
- [ ] Branch is `wp/<id>/<slug>`, rebased on the current integration branch, and gates were re-run after the rebase.
- [ ] All required gates pass with output in the report; no suppressed diagnostics; pre-existing failures evidenced.
- [ ] Contract origin respected; SDK published/bumped and parity re-checked if a shared shape moved.
- [ ] Migrations, drift and backup checks pass if data changed; no hand-written or edited migration.
- [ ] No `CHANGELOG.md`, version bump or tag in a feature agent's diff.
- [ ] Negative tests included for a bypass that the change makes possible; security changes point at `tests/security/`.
- [ ] Verifier review done; merge happens in SDK → server → website → plugins → docs order; integrator owns the merge commit.

## Related documents

- `../AGENTS.md` — commands, tests, lifecycle and enforced rules.
- `architecture.md` — current tree and where a change goes.
- `query-contract.md`, `security.md` — contracts a change must not break.
- `release-1.4.0.md` — SDK publish gate, version alignment and release checklist.
- `../../AGENTS.md` — workspace repo map, cross-repo rules and verification tiers.

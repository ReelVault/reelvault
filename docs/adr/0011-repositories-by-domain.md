# ADR 0011 — Repositories organized by domain

- **Status:** Accepted
- **Date:** 2026-12-11
- **Owner:** Server architect
- **Sources:** `src/repositories/` (257 files, 151 entries in its root before this decision), `docs/architecture.md` (D-001 keeps the layered model), `AGENTS.md` ("Layout and naming", "Architecture"), `scripts/lint/config-guard.script.ts`.

## Context

The data layer had grown into a flat list of 141 files plus 10 folders, and the folders meant three different things at once:

- **Internals of a facade that sat beside them.** `playback.repository.ts` next to `playback/progress.repository.ts`; `watched-history.repository.ts` next to `watched-history/history-export.reader.ts`; `metadata.repository.ts` next to `metadata/` and `metadata-relations/`.
- **Independent readers without a facade.** `collections/` while `collections.repository.ts` stayed outside.
- **A mixture.** `libraries/`, `media-files/`, `worker-jobs/` (whose facade was `worker.repository.ts`).

A reader could not tell from a path whether a file was public, private, or part of another file's implementation. Tests were mixed with implementation files, some named after a behavior (`bulk-update-by-id.test.ts`, `worker-job-list.test.ts`) rather than the module they cover. Non-repositories lived in the layer too (`recommendation-census.store.ts`, `worker-job.projection.ts`).

The same pattern repeats elsewhere (`utils/` has 93 entries, `integrations/drizzle-orm/schemas/` more than 50, `api/routes/v1` 72), but the data layer is the worst case and the first one fixed.

## Decision

1. **A repository domain is a folder.** `src/repositories/<domain>/` mirrors the service domain that owns the tables' lifecycle. The domains are: `admin`, `artifacts`, `auth`, `catalog`, `downloads`, `images`, `libraries`, `media`, `notifications`, `playback`, `playlists`, `plugins`, `shared`, `subtitles`, `trickplay`, `updates`, `users`, `workers`.

2. **Everything of a domain lives inside its folder.** There are no loose files in `src/repositories/`. Subdomains are nested (`catalog/metadata/`, `media/media-files/`, `users/watched-history/`, `workers/worker-jobs/`), at most three levels below the domain root.

3. **The public surface is the role, not an extra barrel.** `*.repository.ts` and `*.reader.ts` at the root of a domain (or subdomain) are its public entry points. `*.writer.ts`, `*.mapper.ts`, `*.utils.ts`, `*.types.ts`, `*.constants.ts` and files below a subdomain are internal. A domain may later adopt an `index.ts` barrel to hide its internals further; that is a separate, incremental step.

4. **A test sits next to its subject and is named after it.** `metadata.repository.test.ts`, `previews.reader.test.ts`. A second file for one subject names the behavior (`collections.repository.has-more.test.ts`). Cross-layer contract tests live under `tests/`.

5. **`shared/` has an admission rule.** Code moves there only when at least two domains use it, it knows no domain, and its owner agrees. Otherwise it stays in its domain. `shared.utils.ts` is not a name: name the concept (`keyset-page.utils.ts`).

6. **The layered model stays.** `api → services → repositories`; no ports, no `wiring/`, no dependency-injection container (D-001 in `docs/architecture.md`).

7. **The layout is enforced.** `bun run lint guard` checks that the repository root holds only domain folders, that the set of domains matches this ADR, and that nothing is nested deeper than `src/repositories/<domain>/<subdomain>/<file>`.

## Consequences

- A reader finds a repository by the feature they are working on: `services/catalog` → `repositories/catalog`.
- Moving a domain is a folder move plus an import codemod (708 import lines across 394 files at the time of the move), with no behavior change.
- The domain list is a deliberate contract: adding one is an ADR-and-guard change, not an accidental folder.
- A pure helper is private to its domain. `*.utils.ts`, `*.types.ts`, `*.mapper.ts`, `*.sql.ts`, `*.schema.ts` and `*.constants.ts` may not be imported from another domain (`bun run lint guard` enforces it); the file moves to the owning domain's root when it is genuinely public, or to `repositories/shared/` when two domains need it and it knows no domain. Repositories, readers and writers are the cross-domain API.
- No `shared.*` catch-all file remains: each was renamed to the concept it holds (`libraries.types.ts`, `worker-jobs.utils.ts`, `metadata-tables.utils.ts`, …).

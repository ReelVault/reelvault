# Test failure log

Every test failure that gets fixed is logged here before the fix is merged, with one
verdict:

- **caught regression** - the test failed because the product broke. It earns its keep.
- **change detector** - nothing broke; the test only noticed that code moved, and it
  would have failed for any equivalent refactor. Deleted after the two-week window,
  and its pattern is banned in `AGENTS.md`.
- **test bug** - the test itself was wrong or fragile (order-dependent, load-dependent,
  a bound it did not pin). Fixed at the root, not with a wider timeout.

Tests for authorization, privacy, migrations or concurrency are never deleted, whatever
the verdict.

| date       | test                                                                                                                                           | what happened                                                                                                                                                                     | verdict                                                        | action                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 2026-12-10 | `src/integrations/drizzle-orm/database.playlist-dedupe.test.ts`                                                                                | `readdirSync` listed the 1.6.0 migration first, so the "before" migrations were never copied and the test failed with "Migrations directory not found"                            | test bug: depended on directory order                          | sort the names (`toSorted`) and create the folder                                      |
| 2026-12-10 | `src/modules/metadata-sidecars/offline-catalog-rebuild.test.ts` (1,000 episodes)                                                               | hit bun's 5s default on a loaded runner at 5.7s; the aborted transaction then failed the rollback test after it                                                                   | test bug: an implicit timeout acted as a speed assertion       | explicit 30s bound, like the neighbouring 2 MiB test                                   |
| 2026-12-10 | `src/utils/logging/coalescing.stream.test.ts` (drops lines beyond the pending bound)                                                           | one failure at `--parallel=8`, never reproduced in three full runs                                                                                                                | open: needs a cause before a verdict                           | reproduce under load, then classify                                                    |
| 2026-12-10 | `src/repositories/metadata/poster-presence.writer.test.ts`, `src/repositories/metadata/rating-value.writer.test.ts` (1.4.0 migration upgrade)  | the "previous" copy removed only the 1.4.0 folder, so the 1.6.0 migration's `DROP INDEX scan_blocked_paths_library_path_idx` ran before 1.4.0 created that index: "no such index" | test bug: it simulated a migration order no real upgrade takes | remove 1.4.0 and every later release folder from the previous copy                     |
| 2026-12-11 | `src/repositories/metadata/queries.reader.test.ts` (title and sortTitle pagination order)                                                      | the sort now folds accents and case, so Ąłatwy sorts under A and the old byte order no longer holds; expected orders rewritten from the folded keys                               | caught regression (intended behaviour change)                  | expected values changed to the new documented order (1.6.1 CHANGELOG)                  |
| 2026-12-11 | `src/integrations/drizzle-orm/database.*` 1.4.0 hasPoster and ratingValue migration tests                                                      | the 1.6.1 migration folder was not named `*_release`, so the test kept it and applied it to a pre-1.4.0 database                                                                  | test bug                                                       | folder renamed to `1.6.1_release`                                                      |
| 2026-12-11 | `tests/api/openapi-two-factor.test.ts`, route-authorization, route-classification, auth middleware, SDK endpoint count (1.7.0 route migration) | these pin route paths and counts that the 1.7.0 migration renamed on purpose (`/bootstrap`, `/capabilities`, `/setup/status`, `/auth/sessions`, `/auth/two-factor/*`)             | caught regression (intended contract change)                   | expected paths and the endpoint count changed to the routes in `docs/migration-1.7.md` |
| 2026-12-11 | `tests/api/routes.contract.test.ts` route table count                                                                                          | The SDK client calls one endpoint fewer after `POST /me/ratings` merged into `PUT /me/ratings/:metadataId`                                                                        | change detector                                                | Expected count updated to 425 with the intended route removal                          |

## Two-week window

Started 2026-12-10. At the end: every row must carry a verdict, change-detector files are
deleted, and the patterns they used are added to the banned list in `AGENTS.md`.

# Releasing 1.4.0

The 1.4.0 release has three human gates (see `../../START-HERE.md`): contract/architecture freeze,
migration/breaking-change approval, and SDK publication plus final release. Everything else is
automated DoD, review and verifier. This guide records the SDK publish gate, version alignment,
artifact verification, backup/restore and the clean-install checklist. The integrator owns version
bumps and CHANGELOG entries; agents do not.

## SDK publish gate

The SDK is published **from `sdk/`** (`@reelvault/sdk`), never by copying `dist/` into another repo.

1. Land contract changes in `sdk/` first (`common/contract/`, `plugin/`, `client/`). Run these from
   the `sdk/` root (not the server root): `bun run build`, `bun run lint`,
   `bun run check-types`, `bun run test`. For contract
   changes also run the schema↔SDK parity and serialization tests; a hardcoded expected count is
   not parity.
2. The package publishes with `publishConfig.provenance: true` and `files: ["dist"]`; `prepack`
   rebuilds `dist/`. Publishing is a tag-driven, human-approved step (`v*` in `sdk/`), not a local
   `bun publish`.
3. After publication, bump `@reelvault/sdk` to the **exact published version** in the server, the
   website and the plugin consumers. Rebuild the SDK before refreshing the website's local copy
   (command in `website/AGENTS.md`); never import SDK value symbols from the website's root barrel.
4. Re-run the consumers: server `format`/`lint`/`test` (plus `lint migrations` and `db:check` for a
   schema change); website `format`/`lint`/`check-types`/`deadcode`/`test`. Then re-check parity
   across all three repos for the changed field, enum or code.
5. Do not tag anything until the gate is approved. A contract change after publication needs a new
   SDK version and a fresh round of consumer bumps.

## Version alignment

| Surface            | Source of truth                                                      | 1.4.0 requirement                                                                                            |
| ------------------ | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Server binary      | `package.json` `version` → `SERVER_VERSION`                          | `1.4.0`; `bootstrap.server.version` and health report it.                                                    |
| HTTP/JSON contract | `API_CONTRACT_VERSION` in `src/config/version.constants.ts`          | `1.4.0`; sent in `/health` and `/bootstrap`.                                                                 |
| Minimum web build  | `MIN_WEB_VERSION` in `bootstrap.service.ts`                          | `1.4.0`; the client checks it before trusting new payload fields.                                            |
| SDK                | `sdk/package.json` `version`                                         | `1.4.0` published; consumer ranges aligned (server/website `^1.4.0`, plugin/template `^1.3.0` admits 1.4.0). |
| Website            | `website/package.json` `version`                                     | `1.4.0`; web release `release.json` matches the archive.                                                     |
| Plugins / template | each plugin's `package.json` SDK pin and manifest `minServerVersion` | Compatible with `1.4.0`; boot floor rechecked by `PluginLoader`.                                             |
| Installer / Docker | `installer` tag and pins                                             | Tag `v1.4.0`, never `latest` for a pinned component; bundle names carry server and web versions.             |

Note: the consumer semver range is `^1.4.0` in both the server and the website; a fresh
`bun install --frozen-lockfile` fails until `@reelvault/sdk@1.4.0` is published and both lockfiles
are refreshed.

The server, website and SDK packages are all at `1.4.0`, the API contract constant is `1.4.0`, and
the website's `reelvault.metadata.minServerVersion` is `1.4.0`, so the earlier pre-release version
mismatch is closed. Publication is the remaining step: both `bun.lock` files still resolve the last
published SDK, `@reelvault/sdk@1.3.2`, while the consumer manifests now declare `^1.4.0`. In order:
(1) publish `@reelvault/sdk@1.4.0` from `sdk/` through the tag-driven gate above; (2) run
`bun install` from the server root and from `website/` so each consumer resolves `^1.4.0` and
rewrites its `bun.lock`; (3) re-run `bun install --frozen-lockfile`, the consumer gates and the
contract parity checks.

`/v1` stays. Compatibility aliases from the 1.4.0 vocabulary (`Title`, `MediaFile`, `Viewing`, …)
remain in 1.4.x and are removed only in 2.0.0. Error responses keep `statusCode`/`code`/`params`
beside the additive RFC 9457 fields (`query-contract.md`).

## Artifacts and verification

- `reelvault/scripts/release.sh <version>` assembles the server archives for linux-x64,
  linux-arm64 and windows-x64 with a checksum-verified bundled Bun runtime, the sources,
  production dependencies, admin commands and launchers. It writes `SHA256SUMS.txt` and uploads
  nothing; a human creates the GitHub release.
- The website release writes `reelvault-web-<version>.zip` with `release.json` and
  `SHA256SUMS.txt`; the installer combines them into versioned bundles (optionally `--full` with
  pinned static ffmpeg/ffprobe) and Docker images. Component archives are verified against the
  published `SHA256SUMS.txt` by the installer and update paths.
- Cryptographic artifact signing, SBOM attachment and the final immutable release assets are part
  of human gate 3. Today the automated checks are SHA256 checksums and npm provenance; do not
  describe a checksum as a signature or claim an SBOM exists before it is attached.
- A release tag matches `package.json`; CI checks the tag before publishing. Final tag push is by a
  human. Performance claims in a CHANGELOG need before/after numbers from `bun run benchmark`.

## Backups and restore

- `bun run db:backup [target.sqlite]` checks integrity, then writes a consistent snapshot and an
  atomic sidecar `<backup>.manifest.json`. The manifest (`formatVersion: 1`) records `sha256`,
  `sizeBytes`, `createdAt`, `serverVersion`, `migrationTags` and `schemaVersion`.
- `bun run db:check` runs `PRAGMA quick_check`, checks `hasPoster`/`ratingValue` drift
  (`data-model.md`) and verifies every backup manifest in the backups directory. A legacy backup
  without a manifest passes until its content is actually used; a manifest that no longer matches
  its file is `invalid`.
- Admin restore verifies the manifest **before** staging: checksum, size and migration tags must
  match. A newer-schema backup is refused rather than downgraded. Legacy backups fall back to
  SQLite's quick check.
- Restore refuses while streams are active unless forced, copies the chosen backup out of the
  rotation, creates a pre-restore backup of the live database, removes WAL/SHM sidecars and
  restarts the server through the platform restart path. It is never an in-place swap in a running
  process.
- `bun run db:migrate` takes the pre-migration backup automatically: `migrateWithBackup()`
  first refuses a database from a newer build, then writes a manifest-backed snapshot to the
  backups folder and only then applies pending migrations. A failed backup leaves the database
  untouched, so no manual backup step is required. Rehearse restore on a copy; gate 2 approves
  the migration and its breaking changes before they land.

## Clean-install checklist

1. Use a signed/verified release bundle or verify the downloaded archives against
   `SHA256SUMS.txt` before installing. Pin installer/Docker to the release tag, never `latest`.
2. Start with an empty data directory. The server creates its directories, applies pending
   migrations, runs the 1.4.0 `hasPoster`/`ratingValue`/`latestMediaCreatedAt` backfills and builds
   media stats at boot before accepting traffic.
3. Open `/v1/bootstrap` (or the web app) and confirm: `setup.required`/`next`, `server.version`
   `1.4.0`, `apiContractVersion` `1.4.0`, `minWebVersion` `1.4.0`, health `status`, expected
   `server.capabilities`, and a `session`/`navigation` that matches the first admin account.
4. Complete first-run setup (including the setup token when required), sign in, select a profile
   and confirm that permissions and actions come from the server, not from a stale cached bundle.
5. Add one library path and verify the scanner: a discovered file becomes a `media_files` row, a
   title gets a metadata record, and the `hasPoster`/`ratingValue` summaries stay consistent.
6. Run `bun run db:check` and confirm the query-plan audit (`bun run benchmark query-plan --strict`)
   on a seeded copy. Take a first backup and verify its manifest.
7. Install a v2 plugin and confirm the boot floor, capability declarations and manifest validation;
   remember that 1.4.0 plugins are trusted in-process code (ADR-0009).

## Related documents

- `server-capabilities.md` — bootstrap, permissions and actions to verify at first boot.
- `data-model.md` — migrations, denormalizations and ownership.
- `plugin-platform.md` — manifest v2 and ADR-0009.
- `../../START-HERE.md`, `../AGENTS.md` — gates and DoD.

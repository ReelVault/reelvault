# Server capabilities, viewer and actions (1.4.0)

This guide describes the server-owned decision payloads that 1.4.0 clients consume. The contract
lives in `@reelvault/sdk` (`sdk/common/contract/actions.ts`, `sdk/common/capabilities.ts`); the
server implements it in `src/services/auth/` and `src/api/routes/v1/bootstrap.routes.ts`. The
website's matching rules are in `../../website/docs/data-only-ui.md`. Do not re-derive any of these
decisions in a client. See `architecture.md` for the layered model and `query-contract.md` for list
routes.

## `/bootstrap`

`GET /v1/bootstrap` is public: an anonymous request gets a full payload with `session: null`. The
route is rate-limited (`bootstrap`, 120 per window) and its response is validated against
`BootstrapResponseSchema`. The client method is `reelvault.bootstrap.get()`.

`buildBootstrap()` (`src/services/auth/bootstrap.service.ts`) assembles one snapshot from existing
services — it does not re-implement health, setup, capability, preference or permission logic:

| Field                                                 | Source                                                     | Meaning                                                                                                                                 |
| ----------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `server.version`                                      | `SERVER_VERSION` (`package.json`)                          | Version of the running server binary.                                                                                                   |
| `server.apiContractVersion`                           | `API_CONTRACT_VERSION` (`src/config/version.constants.ts`) | Version of the HTTP/JSON contract; `1.4.0`.                                                                                             |
| `server.minWebVersion`                                | constant in the bootstrap service                          | Oldest web build that understands this payload and its permission strings.                                                              |
| `server.status`                                       | health service                                             | `health.status`.                                                                                                                        |
| `server.capabilities`                                 | `serverCapabilitiesService.get()`                          | Optional features: `trickplay`, `downloads`, `cast` (the `cast.enabled` setting), `discovery` (listener bound).                         |
| `setup.required`, `setup.tokenRequired`, `setup.next` | first-run setup service                                    | `next` is `setup`, `login`, `profiles` or `app` — where the client should go.                                                           |
| `session`                                             | resolved user/profile                                      | `null` when anonymous; otherwise public `user`, public `profile` (nullable), `permissions`, `capabilities`, `profileSelectionRequired`. |
| `navigation`                                          | `getNavigation(permissions)`                               | Stable **route ids** in `admin`, `user`, `hidden` and `pluginPages`; ids are not URLs.                                                  |
| `preferences`                                         | profiles service                                           | Effective profile preferences, or `null` without a signed-in profile.                                                                   |

The server still enforces authorization on every route. `adminOnly` and the auth macro are the
enforcement fast path; the bootstrap lists tell clients what to offer, not what is safe to call.
`/me` supplies the smaller, session-scoped counterpart for authenticated flows.

### Permissions

`Permission` is a closed SDK union (`admin.access`, `library.manage`, `metadata.edit`,
`metadata.delete`, `metadata.refresh`, `media.manage`, `user.manage`, `plugin.manage`,
`server.update`, `settings.manage`, `audit.read`, `download.manage`, `playback.play`,
`watchlist.manage.own`). `getPermissions()` in `src/services/auth/permission.service.ts` maps a
principal to that list: admins receive all permissions, other signed-in users receive
`playback.play` and `watchlist.manage.own`, anonymous requests receive none. `getNavigation()`
derives route ids from the same list; plugin pages are reserved and currently empty.

Permissions answer "may this session attempt this kind of operation?" They do not answer "is this
specific object playable right now?" — that is an action.

### Actions and state

- **State** is a fact about an object for the current viewer: `userState` on
  `MetadataDetailsViewResponse` (`inWatchlist`, `rating`, `isWatched`, `progress`), playback
  progress, lifecycle state, job state. State has no policy in it.
- **Actions** are server-owned policy for one object: `actions` is an optional
  `ResourceActionsSchema` block on details views, media DTOs, admin users, plugins, updates and
  downloads. Each present field is an `ActionDecision`: `{ allowed: true }` or
  `{ allowed: false, reason: "<stable code>" }`. A **missing** action means it is not offered; a
  `reason` is a machine code for the client to translate, never a user-facing message.

Decision builders live in `src/services/auth/`:

- `resource-actions.service.ts` — `metadataActions`, `mediaFileActions`, `collectionActions`,
  `libraryActions`. Playback considers the resolved profile and the file's enabled flag; download
  additionally requires the `downloads` server capability; management follows catalog/library
  permissions.
- `admin-actions.service.ts` — admin users (no self-management, no last-admin deletion), plugins
  (pinned/incompatible/disabled states), updates (archive install type, active streams, job state)
  and downloads (retry/cancel by job status).

`toResourceActionContext()` / `actionViewer()` derive the pure decision inputs from the session the
route already resolved. `withActions()` attaches the block without shipping `actions: undefined`.
The route or service that builds the DTO owns the call — the client never builds an action.

### Live playback progress and the rating ceiling

The profile rating ceiling (`allowedRatings`, `includeUnrated`) filters catalog reads and guards
manual watch-state writes: watchlist, ratings, watched history, manual viewings and the bulk
"mark watched" action refuse a hidden title through `assertTitleAllowedForProfile` /
`assertTitlesAllowedForProfile`
(`src/services/users/content-rating.service.ts`).

The live progress write (`updatePlaybackProgress`, used by the playback-session heartbeat and the
player's progress endpoint) is deliberately **not** rating-guarded. A heartbeat arrives after
playback started, so refusing it would drop the viewer's position and the completion row for a
stream the server is already serving; a ceiling changed mid-session would leave that stream unable
to report anything. Stopping playback is the profile policy rule `blockPlayback`, checked when a
stream session starts and on stream access (`profile.playback_blocked`) — not the rating filter's
job.

This is a documented boundary, not a forgotten check. Adding a rating assertion to the live write
path would change playback behavior and needs a product decision first.

### Adding a permission

1. Add the literal to `PermissionSchema` in the SDK (`sdk/common/contract/actions.ts`) and add its
   test literals. This is a contract change: follow `rv-contract-sync`.
2. Add it to the role lists in `src/services/auth/permission.service.ts`; add navigation route ids
   there only if the permission gates a page. Keep `adminOnly` or an equivalent route guard as the
   enforcement point — a new string in a response never protects a route by itself.
3. Update consumers: the SDK build, the server pin, the website viewer (`useViewer()` has
   `hasPermission`) and any plugin. Add a translation key for a new refusal reason if one is used.
4. Test both sides with literals: the permission list for a role, navigation inclusion/exclusion,
   and a route that refuses a caller without the permission. Assert `code`, not message text.

### Adding an action

1. Add an optional field to `ResourceActionsSchema` in the SDK (with its test). Keep the field
   additive: existing DTOs must still validate without it.
2. Add a decision builder in the owning module (`resource-actions.service.ts` for catalog/media
   objects, `admin-actions.service.ts` for admin objects). Derive inputs from the viewer context
   and object facts only; return a stable `reason` code for every refusal. Do not put a display
   string or a role name in the decision.
3. Attach the decision with `withActions()` where the DTO is built. Include `actions` in the
   route's TypeBox response schema through the SDK DTO; never widen a response with an unlisted
   field.
4. Render it in the website from the DTO (`actions.<name>.allowed`, `actions.<name>.reason`) and
   translate the reason with `translateByKey`. Do not add a local role check beside it.
5. Verify: SDK `build`/`lint`/`check-types`/`test`; server `format`/`lint`/`test`; website
   `format`/`lint`/`check-types`/`test` plus `react-doctor` for changed components. Contract
   changes require the SDK publication gate in `release-1.4.0.md`.

### Error contract

Errors are a separate surface from actions. The server throws `DomainError(category, message, {
code, params })`; the message is for logs. RFC 9457 problem details are **implemented**, not a
1.4.0 target: `domainErrorsMiddleware` answers every error with
`Content-Type: application/problem+json` and adds `type` (a stable
`https://reelvault.org/problems/<code>` URI, or `about:blank` for unrecognised codes), `title`
and `detail` (status-derived English text, never the thrown message), `status` and `instance`
(the normalized request path). Request validation also adds `errors` with JSON-pointer/parameter
entries. The legacy `statusCode`, `code`, `params`, `details` and `requestId` fields remain
alongside them, and the SDK's `ApiErrorResponseSchema` keeps every problem member optional so
older clients stay valid. Tests assert `category`/`code`, never message text; the client
translates `code` with `params`.

## Related documents

- `architecture.md` — layers, lifecycle, plugin extension points, data ownership.
- `query-contract.md` — list envelope, filters, facets and the error envelope.
- `plugin-platform.md` — manifest v2, capabilities, consent and boot floor.
- `../../website/docs/data-only-ui.md` — how the website consumes these payloads.
- `../AGENTS.md`, `../../START-HERE.md` — rules, DoD and merge order.

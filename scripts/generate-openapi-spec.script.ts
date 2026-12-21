/**
 * `bun run openapi:generate` — regenerates `tests/api/openapi-spec.json` from the
 * published OpenAPI document, using the same app, middleware and router
 * `tests/api/openapi-completeness.test.ts` builds.
 */
import { resolve } from "node:path";

import { Elysia } from "elysia";

import { openapiMiddleware } from "@/api/middleware/http/openapi.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";

/** The published snapshot is about 3.3 MiB; it is generated, never hand-edited. */
const SNAPSHOT_PATH = resolve(import.meta.dir, "..", "tests", "api", "openapi-spec.json");

const app = new Elysia().use(openapiMiddleware).use(apiRouter);
const response = await app.handle(new Request(`http://localhost${serverConfig.api.openapi.path}/json`));
if (!response.ok) throw new Error(`The published OpenAPI document answered ${response.status}`);

const document: unknown = await response.json();
await Bun.write(SNAPSHOT_PATH, `${JSON.stringify(document, null, 2)}\n`);

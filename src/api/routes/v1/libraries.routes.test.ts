import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/rate-limit.middleware";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { removeTreeSync } from "@/utils/directory.utils";
import { stubSignedInSession } from "../../../../tests/helpers/better-auth-session.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { librariesRoutes } from "./libraries.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(librariesRoutes);
useTestDatabase();
const stubs: MethodStub[] = [];
const tempDirs: string[] = [];

beforeEach(() => {
	clearRateLimitBuckets();
	stubs.push(stubMethod(libraryWatcherService, "syncWatchers", () => Promise.resolve()));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	for (const dir of tempDirs.splice(0)) removeTreeSync(dir);
});

test("POST /libraries accepts a local videos library and reports its type", async () => {
	const root = mkdtempSync(join(tmpdir(), "rv-local-route-"));
	tempDirs.push(root);
	stubs.push(stubSignedInSession("admin-1", "admin"));

	const response = await app.handle(
		new Request("http://localhost/libraries", {
			method: "POST",
			headers: { authorization: "Bearer test", "content-type": "application/json" },
			body: JSON.stringify({ name: "Home videos", type: "local_videos", paths: [{ path: root }] }),
		}),
	);

	expect(response.status).toBe(200);
	const body = (await response.json()) as { type: string; name: string };
	expect(body).toMatchObject({ name: "Home videos", type: "local_videos" });
});

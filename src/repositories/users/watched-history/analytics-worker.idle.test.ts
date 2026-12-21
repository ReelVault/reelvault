import { describe, expect, test } from "bun:test";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { runWrapped } from "./analytics-worker.runner";

const db = useTestDatabase();

describe("watched-history analytics worker lifecycle", () => {
	test("reuses the worker while tasks are queued and spawns a fresh one after it idles", async () => {
		let created = 0;
		const options = {
			databasePath: db.sqlite().filename,
			createWorker: () => {
				created++;
				return new Worker(new URL("./analytics.worker.ts", import.meta.url).href, { name: "watched-history-analytics-idle" });
			},
			idleTimeoutMs: 25,
		};
		const wrapped = { profileId: "profile-1", year: 2026, contentRatingPolicy: undefined };

		await runWrapped(wrapped, options);
		await runWrapped(wrapped, options);
		expect(created).toBe(1);

		await Bun.sleep(150);

		// The idle worker was terminated, so the next compute pays one spawn again.
		await runWrapped(wrapped, options);
		expect(created).toBe(2);
	});
});

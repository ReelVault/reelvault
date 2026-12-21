import { describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { getPluginStorageBytes, invalidatePluginStorageBytes, updatePluginStorageBytes } from "./plugin-storage-quota.service";

// useTestDatabase clears the cached byte totals before each test.
const db = useTestDatabase();

/** Seeds 8 stored bytes ("12345" + "abc") directly, bypassing the byte-total cache. */
async function seedStorageBytes(pluginId: string): Promise<void> {
	await db
		.client()
		.insert(schema.pluginStorage)
		.values([
			{ pluginId, key: "first", value: "12345" },
			{ pluginId, key: "second", value: "abc" },
		]);
}

describe("getPluginStorageBytes", () => {
	test("computes the summed byte total on a cold check", async () => {
		const pluginId = "org.reelvault.quota-cold";
		await seedStorageBytes(pluginId);

		expect(await getPluginStorageBytes(pluginId)).toEqual({ totalBytes: 8, blobEarliestExpiryMs: null });
	});

	test("serves the cached byte total after rows are removed outside the quota cache", async () => {
		const pluginId = "org.reelvault.quota-hit";
		await seedStorageBytes(pluginId);
		expect(await getPluginStorageBytes(pluginId)).toEqual({ totalBytes: 8, blobEarliestExpiryMs: null });

		await db.client().delete(schema.pluginStorage);

		// A recomputation would sum the now-empty table and report 0; the cached total is 8.
		expect(await getPluginStorageBytes(pluginId)).toEqual({ totalBytes: 8, blobEarliestExpiryMs: null });
	});

	test("serves a cached zero total after values are stored outside the quota cache", async () => {
		const pluginId = "org.reelvault.quota-zero";
		expect(await getPluginStorageBytes(pluginId)).toEqual({ totalBytes: 0, blobEarliestExpiryMs: null });

		await seedStorageBytes(pluginId);

		expect(await getPluginStorageBytes(pluginId)).toEqual({ totalBytes: 0, blobEarliestExpiryMs: null });
	});

	test("concurrent cold checks return the computed byte total", async () => {
		const pluginId = "org.reelvault.quota-concurrent";
		await seedStorageBytes(pluginId);

		expect(await Promise.all([getPluginStorageBytes(pluginId), getPluginStorageBytes(pluginId), getPluginStorageBytes(pluginId)])).toEqual([
			{ totalBytes: 8, blobEarliestExpiryMs: null },
			{ totalBytes: 8, blobEarliestExpiryMs: null },
			{ totalBytes: 8, blobEarliestExpiryMs: null },
		]);
	});
});

describe("updatePluginStorageBytes", () => {
	test("replaces the cached total only while the checked entry is still cached", async () => {
		const pluginId = "org.reelvault.quota-update";
		await seedStorageBytes(pluginId);
		const checked = await getPluginStorageBytes(pluginId);
		const written = { totalBytes: 20, blobEarliestExpiryMs: null };

		updatePluginStorageBytes(pluginId, checked, written);
		expect(await getPluginStorageBytes(pluginId)).toBe(written);

		// After invalidation the checked entry is gone, so the stale update must not resurrect it:
		// the next check recomputes the stored 8 bytes instead of serving the rejected 99.
		invalidatePluginStorageBytes(pluginId);
		updatePluginStorageBytes(pluginId, checked, { totalBytes: 99, blobEarliestExpiryMs: null });
		expect(await getPluginStorageBytes(pluginId)).toEqual({ totalBytes: 8, blobEarliestExpiryMs: null });
	});
});

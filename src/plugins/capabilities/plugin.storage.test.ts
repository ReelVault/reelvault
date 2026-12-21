import { describe, expect, test } from "bun:test";

import { PLUGIN_MAX_STORAGE_KEYS } from "@reelvault/sdk/common";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginStorageData } from "@/services/plugins/plugin-data.service";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { pluginStorageService } from "./plugin.storage";
import { assertStorageKey, serializeStorageValue } from "./plugin.storage.validator";

const db = useTestDatabase();

describe("plugin storage", () => {
	test("accepts namespaced JSON values with safe keys", () => {
		expect(serializeStorageValue({ enabled: true, retries: 3 })).toBe('{"enabled":true,"retries":3}');
	});

	test("refuses a key with path characters", () => {
		expect(() => assertStorageKey("../private")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.invalid_key" }),
		);
	});

	test("refuses a key longer than the storage limit", () => {
		expect(() => assertStorageKey("a".repeat(129))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.invalid_key" }),
		);
	});

	test("refuses a value that does not serialize to JSON", () => {
		expect(() => serializeStorageValue(undefined)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.invalid_value" }),
		);
	});

	test("refuses a value larger than the key-value store's per-value limit", () => {
		expect(() => serializeStorageValue("x".repeat(64 * 1024))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.value_too_large" }),
		);
	});

	test("accepts a value whose serialization is exactly the byte limit", () => {
		const value = "x".repeat(65_534); // the two JSON quote bytes bring it to 64 KiB
		expect(serializeStorageValue(value)).toBe(`"${value}"`);
	});

	test("accepts a unicode value whose serialization is exactly the byte limit", () => {
		const value = "é".repeat(32_767); // 2 UTF-8 bytes each, plus the two JSON quote bytes = 64 KiB
		expect(serializeStorageValue(value)).toBe(`"${value}"`);
	});

	test("refuses a unicode value one byte over the byte limit", () => {
		expect(() => serializeStorageValue(`${"é".repeat(32_767)}x`)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.value_too_large" }),
		);
	});

	test("escapes lone surrogates in the serialized JSON value", () => {
		expect(serializeStorageValue("a\ud800b\udc00c")).toBe(String.raw`"a\ud800b\udc00c"`);
	});

	test("accepts a value whose escaped lone surrogates and unicode reach exactly the byte limit", () => {
		// Each lone surrogate serializes to the 6 ASCII bytes of its \u escape; the é adds 2 bytes.
		const value = `${"\ud800".repeat(10_922)}é`;
		expect(serializeStorageValue(value)).toHaveLength(65_535);
	});

	test("refuses a value one byte over the byte limit through escaped lone surrogates", () => {
		const value = `${"\ud800".repeat(10_922)}éx`;
		expect(() => serializeStorageValue(value)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.value_too_large" }),
		);
	});

	test("refuses a value that cannot be serialized to JSON", () => {
		const circular: Record<string, unknown> = {};
		circular.self = circular;

		expect(() => serializeStorageValue(circular)).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.storage.invalid_value" }),
		);
	});

	test("a corrupt stored value fails with a specific code instead of a generic error", async () => {
		const stub = stubMethod(pluginStorageData, "findValue", () => Promise.resolve("not-json"));
		try {
			await expect(pluginStorageService.get("example.plugin", "settings")).rejects.toMatchObject({
				category: "internal",
				code: "plugin.storage_corrupt",
			});
		} finally {
			stub.restore();
		}
	});

	test("refuses a write that would exceed the manifest storage quota and keeps the stored value", async () => {
		await pluginStorageService.set("org.reelvault.quota", "first", "12345", 10);

		await expect(pluginStorageService.set("org.reelvault.quota", "second", "123456", 10)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});

		const rows = await db.client().select({ key: schema.pluginStorage.key, value: schema.pluginStorage.value }).from(schema.pluginStorage);
		expect(rows).toEqual([{ key: "first", value: '"12345"' }]);
	});

	test("caps the returned keys at the SDK storage-key limit", async () => {
		const client = db.client();
		const storedKeys = PLUGIN_MAX_STORAGE_KEYS + 1;
		for (let start = 0; start < storedKeys; start += 500) {
			const count = Math.min(500, storedKeys - start);
			await client.insert(schema.pluginStorage).values(
				Array.from({ length: count }, (_, index) => ({
					pluginId: "org.reelvault.bulk",
					key: `key-${start + index}`,
					value: "1",
				})),
			);
		}

		const keys = await pluginStorageService.list("org.reelvault.bulk");

		expect(keys).toHaveLength(PLUGIN_MAX_STORAGE_KEYS);
	});
});

describe("plugin storage key cap", () => {
	test("refuses a new key at the SDK key limit while overwrites and deletes still work", async () => {
		const client = db.client();
		const pluginId = "org.reelvault.key-cap";
		for (let start = 0; start < PLUGIN_MAX_STORAGE_KEYS; start += 500) {
			const count = Math.min(500, PLUGIN_MAX_STORAGE_KEYS - start);
			await client.insert(schema.pluginStorage).values(
				Array.from({ length: count }, (_, index) => ({
					pluginId,
					key: `key-${start + index}`,
					value: "1",
				})),
			);
		}

		await expect(pluginStorageService.set(pluginId, "new-key", 2)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
			params: { maxKeys: PLUGIN_MAX_STORAGE_KEYS },
		});
		await pluginStorageService.set(pluginId, "key-0", 2);
		await pluginStorageService.update(pluginId, "key-0", () => 3);
		expect(await pluginStorageService.get(pluginId, "key-0")).toBe(3);
		expect(await pluginStorageService.get(pluginId, "new-key")).toBeUndefined();

		await pluginStorageService.delete(pluginId, "key-0");
		await pluginStorageService.set(pluginId, "new-key", 2);
		expect(await pluginStorageService.get(pluginId, "new-key")).toBe(2);
	});
});
describe("plugin storage quota verdicts", () => {
	test("refuses the second consecutive write when the first write's bytes fill the quota", async () => {
		await pluginStorageService.set("org.reelvault.quota-cache", "first", "12345", 10);

		await expect(pluginStorageService.set("org.reelvault.quota-cache", "second", "12", 10)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});

		expect(await pluginStorageService.get("org.reelvault.quota-cache", "first")).toBe("12345");
		expect(await pluginStorageService.get("org.reelvault.quota-cache", "second")).toBeUndefined();
	});

	test("accepts a write that fits only because deleting a key freed its bytes", async () => {
		await pluginStorageService.set("org.reelvault.quota-delete", "first", "12345", 10);

		await pluginStorageService.delete("org.reelvault.quota-delete", "first");
		await pluginStorageService.set("org.reelvault.quota-delete", "second", "1234567", 10);

		expect(await pluginStorageService.get("org.reelvault.quota-delete", "second")).toBe("1234567");
	});

	test("refuses a checked write that a preceding unchecked write pushed over the quota", async () => {
		await pluginStorageService.set("org.reelvault.quota-unchecked", "first", "12345", 10);
		await pluginStorageService.set("org.reelvault.quota-unchecked", "second", "12");

		await expect(pluginStorageService.set("org.reelvault.quota-unchecked", "third", "1", 10)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});

		expect(await pluginStorageService.get("org.reelvault.quota-unchecked", "third")).toBeUndefined();
	});

	test("accepts an update that fits only through the bytes it replaces and refuses one that does not", async () => {
		await pluginStorageService.set("org.reelvault.quota-update", "state", "12345", 10);

		await pluginStorageService.update("org.reelvault.quota-update", "state", () => "1234567", 10);

		expect(await pluginStorageService.get("org.reelvault.quota-update", "state")).toBe("1234567");
		await expect(pluginStorageService.update("org.reelvault.quota-update", "state", () => "123456789", 10)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});
		expect(await pluginStorageService.get("org.reelvault.quota-update", "state")).toBe("1234567");
	});

	test("accepts a checked unicode replacement that fits only through the bytes it replaces and refuses one that does not", async () => {
		await pluginStorageService.set("org.reelvault.quota-unicode", "state", "éé", 10);

		await pluginStorageService.set("org.reelvault.quota-unicode", "state", "éééé", 10);

		expect(await pluginStorageService.get("org.reelvault.quota-unicode", "state")).toBe("éééé");
		await expect(pluginStorageService.set("org.reelvault.quota-unicode", "state", "ééééé", 10)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});
		expect(await pluginStorageService.get("org.reelvault.quota-unicode", "state")).toBe("éééé");
	});

	test("counts a lone surrogate's escaped serialized bytes against the storage quota", async () => {
		await pluginStorageService.set("org.reelvault.quota-lone", "first", "\ud800\ud800\ud800", 20);

		await expect(pluginStorageService.set("org.reelvault.quota-lone", "second", "\ud800\ud800\ud800", 20)).rejects.toMatchObject({
			category: "validation",
			code: "plugin.storage_quota_exceeded",
		});

		expect(await pluginStorageService.get("org.reelvault.quota-lone", "first")).toBe("\ud800\ud800\ud800");
		expect(await pluginStorageService.get("org.reelvault.quota-lone", "second")).toBeUndefined();
	});

	test("an update of a corrupt stored value fails with the corrupt code and keeps the stored bytes", async () => {
		await pluginStorageData.set("org.reelvault.quota-corrupt", "settings", "not-json");

		await expect(pluginStorageService.update("org.reelvault.quota-corrupt", "settings", (current) => current)).rejects.toMatchObject({
			category: "internal",
			code: "plugin.storage_corrupt",
		});
		expect(await pluginStorageData.findValue("org.reelvault.quota-corrupt", "settings")).toBe("not-json");
	});
});

describe("plugin storage write serialization", () => {
	/** An updater blocked on a gate the test opens, so a racing write's turn is observable. */
	function gatedUpdater() {
		let open!: () => void;
		let entered = false;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});

		return {
			gate,
			open: () => open(),
			entered: () => entered,
			markEntered: () => {
				entered = true;
			},
		};
	}

	/** Settlement flag for a write started while an updater holds the key. */
	function trackWrite(promise: Promise<void>) {
		let settled = false;
		const tracked = promise.then(
			() => {
				settled = true;
			},
			() => {
				settled = true;
			},
		);

		return { settled: () => settled, done: tracked };
	}

	/** Seeds "initial", then starts an update whose updater blocks on the gate until the test opens it. */
	async function startBlockedUpdate(pluginId: string) {
		await pluginStorageService.set(pluginId, "state", "initial");
		const control = gatedUpdater();
		const updatePromise = pluginStorageService.update(pluginId, "state", () => {
			control.markEntered();

			return control.gate.then(() => "updated");
		});
		await waitFor(() => control.entered());

		return { control, updatePromise };
	}

	test("a set racing an update is not visible until the update finishes", async () => {
		const pluginId = "org.reelvault.mutex-set";
		const { control, updatePromise } = await startBlockedUpdate(pluginId);

		const racingSet = trackWrite(pluginStorageService.set(pluginId, "state", "from-set"));
		await Bun.sleep(25);

		expect(racingSet.settled()).toBe(false);
		expect(await pluginStorageService.get(pluginId, "state")).toBe("initial");

		control.open();
		await updatePromise;
		await racingSet.done;

		expect(await pluginStorageService.get(pluginId, "state")).toBe("from-set");
	});

	test("a delete racing an update runs after it instead of being resurrected by the updater", async () => {
		const pluginId = "org.reelvault.mutex-delete";
		const { control, updatePromise } = await startBlockedUpdate(pluginId);

		const racingDelete = trackWrite(pluginStorageService.delete(pluginId, "state"));
		await Bun.sleep(25);

		expect(racingDelete.settled()).toBe(false);
		expect(await pluginStorageService.get(pluginId, "state")).toBe("initial");

		control.open();
		await updatePromise;
		await racingDelete.done;

		expect(await pluginStorageService.get(pluginId, "state")).toBeUndefined();
	});
});

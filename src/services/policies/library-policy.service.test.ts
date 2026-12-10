import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { resolveDownloadsPolicy } from "./library-policy.service";

useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("resolveDownloadsPolicy", () => {
	test("reads the server downloads switch live for a path without its own policy", async () => {
		systemSettingsStore.setRuntimeValue("downloads.enabled", false);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("disabled");

		systemSettingsStore.setRuntimeValue("downloads.enabled", true);

		expect(await resolveDownloadsPolicy("/media/movie.mkv")).toBe("enabled");
	});
});

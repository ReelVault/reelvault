import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createUpdateStateStore, type PersistedUpdateCheckState } from "./update-check.store";

const directories: string[] = [];
afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function statePath(): string {
	const directory = mkdtempSync(join(tmpdir(), "rv-update-state-"));
	directories.push(directory);

	return join(directory, "update-state.json");
}

const SAVED_STATE: PersistedUpdateCheckState = {
	serverLatest: {
		version: "1.3.9",
		name: "ReelVault Server v1.3.9",
		url: "https://github.com/ReelVault/reelvault/releases/tag/v1.3.9",
		publishedAt: "2026-11-22T01:59:42Z",
		notes: "## Changes",
		minServerVersion: null,
		assets: [{ name: "ReelVault-Server-1.3.9-linux-x64.tar.gz", url: "https://example.com/server.tar.gz", size: 118_000_000 }],
	},
	webLatest: {
		version: "1.3.6",
		name: "ReelVault Web v1.3.6",
		url: "https://github.com/ReelVault/website/releases/tag/v1.3.6",
		publishedAt: null,
		notes: null,
		minServerVersion: "1.3.9",
		assets: [{ name: "reelvault-web-1.3.6.zip", url: "https://example.com/web.zip", size: 4_800_000 }],
	},
	lastCheckedAt: "2026-11-22T03:06:11.293Z",
	nextCheckAt: 1_795_316_066_000,
	serverLastError: null,
	webLastError: "update.rate_limited",
};

describe("update check state store", () => {
	test("round-trips the last known state", async () => {
		const path = statePath();
		const store = createUpdateStateStore(path);

		expect(store.load()).toBeNull();

		await store.save(SAVED_STATE);

		expect(store.load()).toEqual(SAVED_STATE);
	});

	test("ignores a corrupted state file", () => {
		const path = statePath();
		writeFileSync(path, "{ this is not json");

		expect(createUpdateStateStore(path).load()).toBeNull();
	});

	test("rejects a state file with an unknown format version", () => {
		const path = statePath();
		writeFileSync(path, JSON.stringify({ version: 2, ...SAVED_STATE }));

		expect(createUpdateStateStore(path).load()).toBeNull();
	});
});

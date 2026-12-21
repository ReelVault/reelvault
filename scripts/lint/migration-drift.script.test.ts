import { describe, expect, test } from "bun:test";

import { registryFindings } from "./migration-drift.script";

const released = "20261211010220_1.6.1_release";
const olderReleased = "20261210163626_1.6.0_release";
const unversioned = "20260923211103_init";
const unreleased = "20261213004135_1.7.0_release";
const secondUnreleased = "20261214000000_1.8.0_release";

describe("migration registry plan", () => {
	test("accepts a registry matching the released folders alongside one unreleased folder", () => {
		const findings = registryFindings({
			folders: [released, unreleased],
			packageVersion: "1.6.1",
			registry: { [released]: "hash-a" },
			hashes: { [released]: "hash-a" },
		});

		expect(findings).toEqual([]);
	});

	test("names a released folder whose content changed after the registry was frozen", () => {
		const findings = registryFindings({
			folders: [released],
			packageVersion: "1.6.1",
			registry: { [released]: "hash-a" },
			hashes: { [released]: "tampered" },
		});

		expect(findings).toEqual([
			"migration 20261211010220_1.6.1_release changed after release: its content no longer matches migration-hashes.json",
		]);
	});

	test("names a released folder with no registry entry", () => {
		const findings = registryFindings({
			folders: [olderReleased],
			packageVersion: "1.6.1",
			registry: {},
			hashes: {},
		});

		expect(findings).toEqual(["released migration 20261210163626_1.6.0_release has no entry in migration-hashes.json"]);
	});

	test("names a registry entry whose folder disappeared", () => {
		const findings = registryFindings({
			folders: [],
			packageVersion: "1.6.1",
			registry: { [released]: "hash-a" },
			hashes: {},
		});

		expect(findings).toEqual(["migration-hashes.json lists 20261211010220_1.6.1_release, but its folder is missing"]);
	});

	test("names every folder beyond the one allowed unreleased folder", () => {
		const findings = registryFindings({
			folders: [unreleased, secondUnreleased],
			packageVersion: "1.6.1",
			registry: {},
			hashes: {},
		});

		expect(findings).toEqual([
			"more than one unreleased migration folder (20261213004135_1.7.0_release, 20261214000000_1.8.0_release): keep exactly one unreleased folder until the release is tagged",
		]);
	});

	test("counts an unversioned folder outside the registry as the one unreleased folder", () => {
		const findings = registryFindings({
			folders: [unversioned, released],
			packageVersion: "1.6.1",
			registry: { [released]: "hash-a" },
			hashes: { [released]: "hash-a" },
		});

		expect(findings).toEqual([]);
	});
});

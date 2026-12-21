import { describe, expect, test } from "bun:test";

import { parsePluginCatalogManifest, type PluginCatalogEntry, resolveCatalogCandidate } from "./catalog-manifest.utils";

const VALID_ENTRY = {
	id: "org.reelvault.tmdb",
	name: "TMDB Metadata Provider",
	version: "1.2.0",
	description: "Metadata provider backed by The Movie Database API.",
	category: "metadata",
	downloadUrl: "https://example.com/tmdb-1.2.0.zip",
	checksum: `sha256-${"0".repeat(64)}`,
};

const sha = (digit: string): string => `sha256-${digit.repeat(64)}`;

const entryWithVersions = (versions: unknown): unknown => ({
	...VALID_ENTRY,
	versions,
});

const validVersion = (version: string, digest = "1"): Record<string, string> => ({
	version,
	downloadUrl: `https://example.com/tmdb-${version}.zip`,
	checksum: sha(digest),
	date: "2026-09-01T12:00:00.000Z",
	changelog: `Release ${version}`,
});

describe("plugin catalog manifest", () => {
	test("parses a valid manifest and applies category defaults", () => {
		const manifest = parsePluginCatalogManifest(
			JSON.stringify({ apiVersion: 1, name: "ReelVault Official", plugins: [{ ...VALID_ENTRY, category: undefined }] }),
		);
		expect(manifest.name).toBe("ReelVault Official");
		expect(manifest.plugins).toHaveLength(1);
		expect(manifest.plugins[0]?.category).toBe("other");
		expect(manifest.plugins[0]?.checksum).toBe(`sha256-${"0".repeat(64)}`);
	});

	test("rejects an unsupported apiVersion", () => {
		expect(() => parsePluginCatalogManifest(JSON.stringify({ apiVersion: 2, name: "x", plugins: [] }))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.catalog_api_version_unsupported" }),
		);
	});

	test("rejects invalid JSON", () => {
		expect(() => parsePluginCatalogManifest("{not json")).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.catalog_not_json" }),
		);
	});

	test("rejects an entry with a bad identifier", () => {
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, id: "../escape" }] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_id_invalid" }));
	});

	test("rejects an entry with a malformed checksum", () => {
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, checksum: "sha256-tooshort" }] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});

	test("rejects an entry with a non-https download URL", () => {
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, downloadUrl: "file:///etc/passwd" }] }),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});

	test("rejects an unknown category", () => {
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, category: "games" }] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_category_invalid" }));
	});

	test.each([["javascript", "alert(1)"].join(":"), "data:text/html,<script>", "//evil.example.com", "file:///etc/passwd"])(
		"rejects a non-https homepage: %s",
		(homepage) => {
			expect(() =>
				parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, homepage }] })),
			).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
		},
	);

	test("rejects a non-https iconUrl", () => {
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, iconUrl: "data:image/png;base64,AAAA" }] }),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});

	test("parses a valid version history with dates and changelogs", () => {
		const manifest = parsePluginCatalogManifest(
			JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions([validVersion("1.1.0"), validVersion("1.0.0", "2")])] }),
		);
		expect(manifest.plugins[0]?.versions).toHaveLength(2);
		expect(manifest.plugins[0]?.versions?.[0]?.version).toBe("1.1.0");
		expect(manifest.plugins[0]?.versions?.[0]?.date).toBe("2026-09-01T12:00:00.000Z");
		expect(manifest.plugins[0]?.versions?.[1]?.checksum).toBe(sha("2"));
	});

	test("accepts a manifest without version history", () => {
		const manifest = parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [VALID_ENTRY] }));
		expect(manifest.plugins[0]?.versions).toBeUndefined();
	});

	test("rejects a history entry with a non-semantic version", () => {
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions([{ ...validVersion("1.1.0"), version: "latest" }])] }),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});

	test("rejects a plugin name longer than 200 characters", () => {
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, name: "a".repeat(201) }] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});
});

describe("plugin catalog manifest: history entry validation", () => {
	test("rejects a version history that is not an array", () => {
		expect(() => parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions("1.0.0")] }))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.catalog_versions_not_array", params: { index: 0 } }),
		);
	});

	test("omits an empty version history from the parsed entry", () => {
		const manifest = parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions([])] }));
		expect(manifest.plugins[0]?.versions).toBeUndefined();
	});

	test("rejects a history entry with a non-https download URL", () => {
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({
					apiVersion: 1,
					name: "x",
					plugins: [entryWithVersions([{ ...validVersion("1.1.0"), downloadUrl: "http://example.com/tmdb-1.1.0.zip" }])],
				}),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});

	test("rejects a history entry with a malformed checksum", () => {
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions([{ ...validVersion("1.1.0"), checksum: "md5-abc" }])] }),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});

	test("rejects duplicate versions within the history and against the top level", () => {
		const duplicated = [validVersion("1.1.0"), validVersion("1.1.0", "2")];
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions(duplicated)] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_version_duplicate" }));

		const shadowingLatest = [validVersion("1.2.0"), validVersion("1.1.0", "2")];
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions(shadowingLatest)] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_version_duplicate" }));
	});

	test("rejects more versions than the per-plugin limit", () => {
		const versions = Array.from({ length: 51 }, (_, index) => validVersion(`0.0.${index + 1}`, `${(index % 9) + 1}`));
		expect(() => parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions(versions)] }))).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.catalog_versions_too_many" }),
		);
	});

	test.each(["not-a-date", "2026-13-99T99:99:99Z"])("rejects an invalid date: %s", (date) => {
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({ apiVersion: 1, name: "x", plugins: [entryWithVersions([{ ...validVersion("1.1.0"), date }])] }),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});
});

describe("resolveCatalogCandidate", () => {
	const entry: PluginCatalogEntry = {
		id: "org.reelvault.tmdb",
		name: "TMDB Metadata Provider",
		version: "1.2.0",
		category: "metadata",
		downloadUrl: "https://example.com/tmdb-1.2.0.zip",
		checksum: sha("0"),
		versions: [
			{ version: "1.1.0", downloadUrl: "https://example.com/tmdb-1.1.0.zip", checksum: sha("1") },
			{ version: "1.0.0", downloadUrl: "https://example.com/tmdb-1.0.0.zip", checksum: sha("2") },
		],
	};

	test("without a version resolves to the latest entry", () => {
		const candidate = resolveCatalogCandidate([entry], "org.reelvault.tmdb", undefined);
		expect(candidate).toEqual({ id: entry.id, version: "1.2.0", downloadUrl: entry.downloadUrl, checksum: entry.checksum });
	});

	test("an explicit latest version matches the top-level entry", () => {
		const candidate = resolveCatalogCandidate([entry], "org.reelvault.tmdb", "1.2.0");
		expect(candidate?.downloadUrl).toBe(entry.downloadUrl);
	});

	test("an explicit historical version resolves from the version history", () => {
		const candidate = resolveCatalogCandidate([entry], "org.reelvault.tmdb", "1.0.0");
		expect(candidate).toEqual({ id: entry.id, version: "1.0.0", downloadUrl: "https://example.com/tmdb-1.0.0.zip", checksum: sha("2") });
	});

	test("an unknown version returns undefined", () => {
		expect(resolveCatalogCandidate([entry], "org.reelvault.tmdb", "9.9.9")).toBeUndefined();
		expect(resolveCatalogCandidate([entry], "org.reelvault.unknown", undefined)).toBeUndefined();
	});
});

describe("minServerVersion", () => {
	test("carries the floor from the catalog entry and version history into the candidate", () => {
		const manifest = parsePluginCatalogManifest(
			JSON.stringify({
				apiVersion: 1,
				name: "x",
				plugins: [
					{
						...VALID_ENTRY,
						minServerVersion: "1.2.0",
						versions: [{ ...validVersion("1.1.0"), minServerVersion: "1.1.0" }],
					},
				],
			}),
		);

		const latest = resolveCatalogCandidate(manifest.plugins, "org.reelvault.tmdb", undefined);
		expect(latest?.minServerVersion).toBe("1.2.0");
		const archived = resolveCatalogCandidate(manifest.plugins, "org.reelvault.tmdb", "1.1.0");
		expect(archived?.minServerVersion).toBe("1.1.0");
	});

	test("omits the floor when the entry declares none", () => {
		const manifest = parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY }] }));
		expect(manifest.plugins[0]?.minServerVersion).toBeUndefined();
	});

	test("rejects a non-semantic minServerVersion on the entry and on a history entry", () => {
		expect(() =>
			parsePluginCatalogManifest(JSON.stringify({ apiVersion: 1, name: "x", plugins: [{ ...VALID_ENTRY, minServerVersion: "next" }] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
		expect(() =>
			parsePluginCatalogManifest(
				JSON.stringify({
					apiVersion: 1,
					name: "x",
					plugins: [entryWithVersions([{ ...validVersion("1.1.0"), minServerVersion: "soon" }])],
				}),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.catalog_entry_invalid" }));
	});
});

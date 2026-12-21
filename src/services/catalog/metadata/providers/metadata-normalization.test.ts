import { describe, expect, test } from "bun:test";

import type { MetadataCandidate } from "@reelvault/sdk/common";
import type { ProviderMetadataResult } from "@reelvault/sdk/plugin";

import { applyMetadataCandidate, toMetadataCandidate, validatedProviderMetadata } from "./metadata-normalization.mapper";

function providerResult(overrides: Partial<ProviderMetadataResult> = {}): ProviderMetadataResult {
	return {
		externalId: "42",
		title: "Original Title",
		releaseDate: "2026-01-01",
		posterPath: "/poster.jpg",
		backdropPath: "/backdrop.jpg",
		...overrides,
	};
}

function candidate(overrides: Partial<MetadataCandidate> = {}): MetadataCandidate {
	return {
		type: "movie",
		identity: { providerId: "tmdb", entityType: "movie", externalId: "42" },
		title: "Edited Title",
		releaseDate: "2026-02-02",
		artwork: [{ kind: "poster", url: "/new-poster.jpg" }],
		...overrides,
	};
}

describe("toMetadataCandidate", () => {
	test("maps provider artwork paths to typed artwork entries", () => {
		const mapped = toMetadataCandidate("movie", "tmdb", providerResult({ logoPath: "/logo.png" }));

		expect(mapped.type).toBe("movie");
		expect(mapped.identity).toEqual({ providerId: "tmdb", entityType: "movie", externalId: "42" });
		expect(mapped.artwork).toEqual([
			{ kind: "poster", url: "/poster.jpg" },
			{ kind: "backdrop", url: "/backdrop.jpg" },
			{ kind: "logo", url: "/logo.png" },
		]);
	});

	test("omits artwork kinds without a provider path", () => {
		const mapped = toMetadataCandidate("movie", "tmdb", providerResult({ posterPath: undefined, backdropPath: undefined }));
		expect(mapped.artwork).toEqual([]);
	});
});

describe("applyMetadataCandidate", () => {
	test("applies plugin edits; the candidate owns the full artwork set", () => {
		const original = providerResult({ popularity: 12.5 });
		const applied = applyMetadataCandidate(
			"movie",
			"tmdb",
			original,
			candidate({
				artwork: [
					{ kind: "poster", url: "/new-poster.jpg" },
					{ kind: "backdrop", url: "/new-backdrop.jpg" },
				],
			}),
		);

		expect(applied.title).toBe("Edited Title");
		expect(applied.releaseDate).toBe("2026-02-02");
		expect(applied.posterPath).toBe("/new-poster.jpg");
		expect(applied.backdropPath).toBe("/new-backdrop.jpg");
		expect(applied.popularity).toBe(12.5);
	});

	test("clears artwork kinds the candidate does not include", () => {
		const applied = applyMetadataCandidate("movie", "tmdb", providerResult(), candidate());
		expect(applied.backdropPath).toBeUndefined();
	});

	test("keeps the original releaseDate when the candidate drops it", () => {
		const applied = applyMetadataCandidate("movie", "tmdb", providerResult(), candidate({ releaseDate: undefined }));
		expect(applied.releaseDate).toBe("2026-01-01");
	});

	test("rejects candidates that change the metadata identity", () => {
		const changed = (identity: Partial<MetadataCandidate["identity"]>): MetadataCandidate =>
			candidate({ identity: { providerId: "tmdb", entityType: "movie", externalId: "42", ...identity } });

		expect(() => applyMetadataCandidate("movie", "tmdb", providerResult(), changed({ externalId: "43" }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.identity_change" }),
		);
		expect(() => applyMetadataCandidate("movie", "tmdb", providerResult(), changed({ providerId: "tvdb" }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.identity_change" }),
		);
		expect(() => applyMetadataCandidate("movie", "tmdb", providerResult(), candidate({ type: "tv_show" }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.identity_change" }),
		);
	});

	test("rejects a candidate whose identity names another entity type", () => {
		expect(() =>
			applyMetadataCandidate(
				"movie",
				"tmdb",
				providerResult(),
				candidate({ identity: { providerId: "tmdb", entityType: "tv_show", externalId: "42" } }),
			),
		).toThrow(expect.objectContaining({ category: "validation", code: "metadata.invalid_candidate" }));
	});

	test("rejects candidates without a title or with empty artwork URLs", () => {
		expect(() => applyMetadataCandidate("movie", "tmdb", providerResult(), candidate({ title: "   " }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.invalid_candidate" }),
		);
		expect(() =>
			applyMetadataCandidate("movie", "tmdb", providerResult(), candidate({ artwork: [{ kind: "poster", url: "  " }] })),
		).toThrow(expect.objectContaining({ category: "validation", code: "metadata.artwork_without_url" }));
	});
});

describe("validatedProviderMetadata", () => {
	test("keeps the provider values when no hook ran", () => {
		const validated = validatedProviderMetadata(providerResult({ logoPath: "/logo.png", popularity: 7.5 }));

		expect(validated.title).toBe("Original Title");
		expect(validated.posterPath).toBe("/poster.jpg");
		expect(validated.backdropPath).toBe("/backdrop.jpg");
		expect(validated.logoPath).toBe("/logo.png");
		expect(validated.releaseDate).toBe("2026-01-01");
		expect(validated.popularity).toBe(7.5);
	});

	test("keeps a padded provider title exactly as supplied when no hook ran", () => {
		expect(validatedProviderMetadata(providerResult({ title: "  Padded Title  " })).title).toBe("  Padded Title  ");
	});

	test("drops empty artwork strings when no hook ran", () => {
		const validated = validatedProviderMetadata(providerResult({ posterPath: "", logoPath: "" }));

		expect(validated.posterPath).toBeUndefined();
		expect(validated.backdropPath).toBe("/backdrop.jpg");
		expect(validated.logoPath).toBeUndefined();
	});

	test("rejects an empty or whitespace provider title when no hook ran", () => {
		expect(() => validatedProviderMetadata(providerResult({ title: "" }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.invalid_candidate" }),
		);
		expect(() => validatedProviderMetadata(providerResult({ title: "   " }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.invalid_candidate" }),
		);
	});

	test("rejects whitespace provider artwork URLs when no hook ran", () => {
		expect(() => validatedProviderMetadata(providerResult({ posterPath: "  " }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.artwork_without_url" }),
		);
		expect(() => validatedProviderMetadata(providerResult({ backdropPath: " \t" }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.artwork_without_url" }),
		);
		expect(() => validatedProviderMetadata(providerResult({ logoPath: " " }))).toThrow(
			expect.objectContaining({ category: "validation", code: "metadata.artwork_without_url" }),
		);
	});
});

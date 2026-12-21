import { afterEach, expect, test } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

import { selectMetadata } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { createFromProvider } from "./metadata-create.utils";

const db = useTestDatabase();
const hookUnsubscribes: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of hookUnsubscribes.splice(0).toReversed()) unsubscribe();
});

test("creates a title from the provider values when no metadata save handler is registered", async () => {
	const created = await createFromProvider({
		type: "movie",
		providerName: "tmdb",
		providerMetadata: { externalId: "42", title: "Created Title", releaseDate: "2026-01-01", posterPath: "/poster.jpg", popularity: 3 },
	});

	expect(created.metadata.title).toBe("Created Title");
	expect(created.metadata.posterPath).toBe("/poster.jpg");
	expect((await selectMetadata(db.client())).map((row) => row.title)).toEqual(["Created Title"]);
});

test("refuses to create a title with a whitespace provider title when no metadata save handler is registered", async () => {
	await expect(
		createFromProvider({
			type: "movie",
			providerName: "tmdb",
			providerMetadata: { externalId: "42", title: "   ", releaseDate: "2026-01-01" },
		}),
	).rejects.toMatchObject({ category: "validation", code: "metadata.invalid_candidate" });
	expect(await selectMetadata(db.client())).toEqual([]);
});

test("refuses to create a title with whitespace provider artwork when no metadata save handler is registered", async () => {
	await expect(
		createFromProvider({
			type: "movie",
			providerName: "tmdb",
			providerMetadata: { externalId: "42", title: "Created Title", releaseDate: "2026-01-01", backdropPath: "  " },
		}),
	).rejects.toMatchObject({ category: "validation", code: "metadata.artwork_without_url" });
	expect(await selectMetadata(db.client())).toEqual([]);
});

test("refuses to create a title the metadata save handler rejects", async () => {
	hookUnsubscribes.push(
		pluginHookBus.register("org.example.creator-normalizer", PLUGIN_HOOK_NAMES.metadataSave, () => rejectPluginHook("blocked by policy")),
	);

	await expect(
		createFromProvider({
			type: "movie",
			providerName: "tmdb",
			providerMetadata: { externalId: "42", title: "Created Title", releaseDate: "2026-01-01" },
		}),
	).rejects.toMatchObject({
		category: "forbidden",
		code: "plugin.hook_rejected",
		params: { hook: "beforeMetadataSave", plugin: "org.example.creator-normalizer" },
	});
	expect(await selectMetadata(db.client())).toEqual([]);
});

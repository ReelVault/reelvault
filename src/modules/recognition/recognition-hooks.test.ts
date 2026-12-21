import { afterEach, describe, expect, test } from "bun:test";

import { pluginHookBus } from "@/system/extensions/plugin.hooks";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { recognizeWithPluginHooks } from "./recognition.service";

// The hook path resolves the path's recognition strategy from the database.
useTestDatabase();

const MEDIA_PATH = "/library/Example Movie (2024)/Example Movie (2024).mkv";
const EPISODE_PATH = "/library/Example Show/Season 1/Example Show S01E01.mkv";
const unsubscribers: Array<() => void> = [];

afterEach(() => {
	// The hook bus is process-wide; a hook left behind would rewrite every later recognition.
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

describe("recognition plugin hooks", () => {
	test("returns the recognized identity unchanged when no plugin hook is registered", async () => {
		const result = await recognizeWithPluginHooks(MEDIA_PATH);

		expect(result?.type).toBe("movie");
		expect(result?.identity).toEqual({ title: "Example Movie", type: "movie", year: 2024 });
	});

	test("returns the candidate a plugin normalized to the scanner", async () => {
		unsubscribers.push(
			pluginHookBus.register("org.example.parser", "beforeMediaRecognition", ({ candidate }) => ({
				...candidate,
				title: "Canonical title",
			})),
		);

		await expect(recognizeWithPluginHooks(MEDIA_PATH)).resolves.toMatchObject({
			type: "movie",
			identity: { title: "Canonical title", type: "movie", year: 2024 },
		});
	});

	test("returns null when a plugin transforms the candidate into an invalid one", async () => {
		unsubscribers.push(
			pluginHookBus.register("org.example.parser", "beforeMediaRecognition", ({ candidate }) => ({ ...candidate, title: "" })),
		);

		await expect(recognizeWithPluginHooks(MEDIA_PATH)).resolves.toBeNull();
	});

	test("returns null when a plugin drops the candidate title", async () => {
		unsubscribers.push(
			pluginHookBus.register(
				"org.example.parser",
				"beforeMediaRecognition",
				({ candidate }) => ({ ...candidate, title: undefined }) as unknown as typeof candidate,
			),
		);

		await expect(recognizeWithPluginHooks(MEDIA_PATH)).resolves.toBeNull();
	});

	test("returns null when a plugin replaces the candidate title with a number", async () => {
		unsubscribers.push(
			pluginHookBus.register(
				"org.example.parser",
				"beforeMediaRecognition",
				({ candidate }) => ({ ...candidate, title: 42 }) as unknown as typeof candidate,
			),
		);

		await expect(recognizeWithPluginHooks(MEDIA_PATH)).resolves.toBeNull();
	});

	test("returns null when a plugin makes the episode range descend on an episode candidate", async () => {
		unsubscribers.push(
			pluginHookBus.register("org.example.parser", "beforeMediaRecognition", ({ candidate }) => ({
				...candidate,
				episode: 5,
				episodeEnd: 2,
			})),
		);

		await expect(recognizeWithPluginHooks(EPISODE_PATH)).resolves.toBeNull();
	});

	test("returns null when a plugin sets a negative year on the candidate", async () => {
		unsubscribers.push(
			pluginHookBus.register("org.example.parser", "beforeMediaRecognition", ({ candidate }) => ({ ...candidate, year: -1 })),
		);

		await expect(recognizeWithPluginHooks(MEDIA_PATH)).resolves.toBeNull();
	});
});

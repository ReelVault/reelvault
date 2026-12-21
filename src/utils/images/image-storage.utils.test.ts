import { describe, expect, test } from "bun:test";

import { createImageStableKey, createImageStoragePath, encodeComponent } from "./image-storage.utils";

const posterPathPattern = /^\/data\/images\/posters\/[a-f0-9]{64}\.webp$/;
const backdropPathPattern = /^\/data\/images\/backdrops\/[a-f0-9]{64}\.webp$/;
const peoplePathPattern = /^\/data\/images\/people\/[a-f0-9]{64}\.webp$/;

describe("image storage keys and paths", () => {
	test("builds an image key from owner, type and content hash", () => {
		expect(createImageStableKey({ ownerStableKey: "owner", imageType: "poster", sourceHash: "abc" })).toBe(
			"v1:local:696d616765:6f776e65723a706f737465723a616263",
		);
	});

	test("encodes the image segment as 696d616765", () => {
		expect(encodeComponent("image")).toBe("696d616765");
	});

	test.each([
		{
			label: "empty components",
			input: { ownerStableKey: "", imageType: "", sourceHash: "" },
			expected: "v1:local:696d616765:3a3a",
		},
		{
			label: "a unicode owner",
			input: { ownerStableKey: "café", imageType: "poster", sourceHash: "abc" },
			expected: "v1:local:696d616765:636166c3a93a706f737465723a616263",
		},
		{
			label: "emoji and CJK components",
			input: { ownerStableKey: "映画🎬", imageType: "ポスター", sourceHash: "abc" },
			expected: "v1:local:696d616765:e698a0e794bbf09f8eac3ae3839de382b9e382bfe383bc3a616263",
		},
		{
			label: "fullwidth components",
			input: { ownerStableKey: "ＯＷＮＥＲ", imageType: "ＰＯＳＴＥＲ", sourceHash: "ＡＢＣ" },
			expected: "v1:local:696d616765:6f776e65723a706f737465723a616263",
		},
		{
			label: "spaced mixed-case components",
			input: { ownerStableKey: "  Owner Key  ", imageType: "  POSTER  ", sourceHash: " AbC " },
			expected: "v1:local:696d616765:6f776e6572206b657920203a2020706f7374657220203a20616263",
		},
	])("builds the literal key for $label", ({ input, expected }) => {
		expect(createImageStableKey(input)).toBe(expected);
	});

	test("returns the same literal key on repeated calls", () => {
		const input = { ownerStableKey: "owner", imageType: "poster", sourceHash: "abc" };

		expect(createImageStableKey(input)).toBe("v1:local:696d616765:6f776e65723a706f737465723a616263");
		expect(createImageStableKey(input)).toBe("v1:local:696d616765:6f776e65723a706f737465723a616263");
		expect(createImageStableKey(input)).toBe("v1:local:696d616765:6f776e65723a706f737465723a616263");
	});

	test("builds the categorized image path based on image type", () => {
		const poster = createImageStoragePath({ root: "/data/images", stableKey: "v1:local:metadata:abc", imageType: "poster" });
		const backdrop = createImageStoragePath({ root: "/data/images", stableKey: "v1:local:metadata:abc", imageType: "backdrop" });
		const person = createImageStoragePath({ root: "/data/images", stableKey: "v1:local:metadata:abc", imageType: "profile" });

		expect(poster).toMatch(posterPathPattern);
		expect(backdrop).toMatch(backdropPathPattern);
		expect(person).toMatch(peoplePathPattern);
	});
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { browseFilesystem } from "./filesystem.service";

let root = "";

beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "rv-filesystem-browse-"));
	for (const name of ["grape", "Äpfel", "Cherry", "banana", "éclair", "Fig"]) {
		await mkdir(join(root, name));
	}
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("browseFilesystem", () => {
	test("lists subdirectories in base-sensitivity order, ignoring case and accents", async () => {
		const result = await browseFilesystem(root);

		expect(result.exists).toBe(true);
		expect(result.directories.map((entry) => entry.name)).toEqual(["Äpfel", "banana", "Cherry", "éclair", "Fig", "grape"]);
	});
});

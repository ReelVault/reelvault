import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { PNG_ICON, SAFE_SVG_ICON, SCRIPT_SVG_ICON } from "../../../tests/helpers/library-icon.fixture";
import { insertLibraries, selectLibraries } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { getLibraryIcon, removeLibraryIcon, uploadLibraryIcon } from "./icon.service";
import { libraryIconPath } from "./library-icon.utils";

const db = useTestDatabase();

const UPLOAD_ICON_PATTERN = /^upload:\d{4}-\d{2}-\d{2}T/;

async function insertMovies(name: string): Promise<string> {
	const [library] = await insertLibraries(db.client(), { name, type: "movies" });
	if (!library) throw new Error("Expected the library insert to return a row");

	return library.id;
}

function fileNamed(name: string, type: string): File {
	return new File([name === "png" ? PNG_ICON : SAFE_SVG_ICON], `${name}.upload`, { type });
}

async function storedIcon(libraryId: string): Promise<string | null | undefined> {
	return (await selectLibraries(db.client())).find((row) => row.id === libraryId)?.icon;
}

describe("uploadLibraryIcon", () => {
	test("stores a PNG as the library's icon file and serves the same bytes back", async () => {
		const libraryId = await insertMovies("Films");

		const { icon } = await uploadLibraryIcon(libraryId, fileNamed("png", "image/png"));

		expect(icon).toMatch(UPLOAD_ICON_PATTERN);
		expect(await storedIcon(libraryId)).toBe(icon);
		const served = await getLibraryIcon(libraryId);
		expect(served.contentType).toBe("image/png");
		expect(Buffer.from(await served.file.arrayBuffer())).toEqual(PNG_ICON);
	});

	test("keeps one icon file per library: an SVG upload replaces the PNG", async () => {
		const libraryId = await insertMovies("Series");
		await uploadLibraryIcon(libraryId, fileNamed("png", "image/png"));

		await uploadLibraryIcon(libraryId, fileNamed("svg", "image/svg+xml"));

		expect(existsSync(libraryIconPath(libraryId, "png"))).toBe(false);
		expect((await getLibraryIcon(libraryId)).contentType).toBe("image/svg+xml");
	});

	test("refuses an SVG with a script and leaves the stored icon unchanged", async () => {
		const libraryId = await insertMovies("Guarded");
		const { icon } = await uploadLibraryIcon(libraryId, fileNamed("png", "image/png"));

		await expect(uploadLibraryIcon(libraryId, new File([SCRIPT_SVG_ICON], "x.svg", { type: "image/svg+xml" }))).rejects.toMatchObject({
			category: "validation",
			code: "library.icon_svg_unsafe",
		});

		expect(await storedIcon(libraryId)).toBe(icon);
	});

	test("refuses an upload for a library that does not exist", async () => {
		await expect(uploadLibraryIcon("missing-library", fileNamed("png", "image/png"))).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
		});
	});
});

describe("removeLibraryIcon", () => {
	test("deletes the icon file and clears the stored icon, so the library falls back to its default", async () => {
		const libraryId = await insertMovies("Removable");
		await uploadLibraryIcon(libraryId, fileNamed("png", "image/png"));

		await expect(removeLibraryIcon(libraryId)).resolves.toEqual({ success: true });

		expect(await storedIcon(libraryId)).toBeNull();
		expect(existsSync(libraryIconPath(libraryId, "png"))).toBe(false);
		await expect(getLibraryIcon(libraryId)).rejects.toMatchObject({ category: "not_found", code: "library.icon_not_found" });
	});
});

describe("getLibraryIcon", () => {
	test("answers not found for a library that has no uploaded icon", async () => {
		const libraryId = await insertMovies("Plain");

		await expect(getLibraryIcon(libraryId)).rejects.toMatchObject({ category: "not_found", code: "library.icon_not_found" });
	});
});

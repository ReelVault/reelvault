import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { write } from "bun";

import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { findIgnoredLocalAssets } from "./ignored-assets.diagnostics";

const tempDir = useTempDir("reelvault-assets-");

test("ignored asset diagnostics walks nested folders", async () => {
	const root = tempDir();
	await mkdir(join(root, "nested"));
	await Promise.all([
		write(join(root, "logo.png"), ""),
		write(join(root, "poster.jpg"), ""),
		write(join(root, "nested", "banner.jpg"), ""),
	]);

	const ignored = await findIgnoredLocalAssets(root);

	expect(ignored).toContainEqual({
		path: join(root, "nested", "banner.jpg"),
		fileName: "banner.jpg",
		reason: "unsupported-artwork-type",
	});
});

test("ignored asset diagnostics flags banners and clear logos but accepts logos and posters", async () => {
	const root = tempDir();
	await Promise.all([
		write(join(root, "banner.png"), ""),
		write(join(root, "clearlogo.png"), ""),
		write(join(root, "logo.jpg"), ""),
		write(join(root, "poster.jpg"), ""),
	]);

	const ignored = await findIgnoredLocalAssets(root);

	expect(ignored.map((asset) => asset.fileName).toSorted()).toEqual(["banner.png", "clearlogo.png"]);
});

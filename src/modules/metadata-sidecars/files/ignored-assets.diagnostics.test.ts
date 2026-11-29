import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { write } from "bun";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { findIgnoredLocalAssets } from "./ignored-assets.diagnostics";

const tempDir = useTempDir("reelvault-assets-");

// Which file names count as unsupported artwork is owned by
// local-artwork-selector.test.ts. What is unique here is the walk: a file in a
// nested folder is found too.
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

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { type ImageManifest, writeImageManifest } from "@/services/images/image-manifest.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { writeFile } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { adoptImagesForOwner, scanImagesForAdoption } from "./image-adoption.service";

const OWNER = "owner-key";
const SOURCE_HASH = "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a";
const STABLE_KEY =
	"v1:local:696d616765:6f776e65722d6b65793a706f737465723a39663634613734376531623937663133316661626236623434373239366339623666303230316537396662336335333536653663373765383962366138303661";

describe("image adoption", () => {
	const db = useTestDatabase();
	let root: string;
	let originalImagesPath: string;
	let blobPath: string;
	let manifest: ImageManifest;

	beforeEach(async () => {
		originalImagesPath = serverConfig.paths.images;
		root = await mkdtemp(join(tmpdir(), "reelvault-image-adoption-"));
		serverConfig.paths.images = root;
		blobPath = join(root, "posters", "blob.webp");
		await writeFile(blobPath, Buffer.from([1, 2, 3, 4]));
		manifest = {
			version: 1,
			ownerStableKey: OWNER,
			entries: [
				{
					imageType: "poster",
					stableKey: STABLE_KEY,
					sourceHash: SOURCE_HASH,
					localPath: normalizePath(blobPath),
					contentType: "image/webp",
					width: 320,
					height: 240,
					fileSize: 4,
				},
			],
		};
		await writeImageManifest(root, manifest);
	});

	afterEach(async () => {
		serverConfig.paths.images = originalImagesPath;
		await removeTree(root);
	});

	test("a dry run reports an adoptable image without creating a row", async () => {
		const result = await adoptImagesForOwner({ ownerStableKey: OWNER, dryRun: true });

		expect(result.counts).toEqual({ adopted: 1, skipped: 0, conflict: 0, failed: 0 });
		expect(result.items).toEqual([{ imageType: "poster", code: "adopted", stableKey: STABLE_KEY }]);
		expect(await db.client().select().from(schema.images)).toEqual([]);
	});

	test("adoption creates a row pointing at the existing blob without downloading it", async () => {
		const result = await adoptImagesForOwner({ ownerStableKey: OWNER });

		expect(result.counts).toEqual({ adopted: 1, skipped: 0, conflict: 0, failed: 0 });
		const rows = await db.client().select().from(schema.images);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			stableKey: STABLE_KEY,
			localPath: normalizePath(blobPath),
			contentType: "image/webp",
			width: 320,
			height: 240,
			fileSize: 4,
		});
	});

	test("a row claimed by another stable key is a conflict and is left untouched", async () => {
		await db
			.client()
			.insert(schema.images)
			.values({
				id: "img-other",
				stableKey: "v1:local:other",
				localPath: normalizePath(blobPath),
				contentType: "image/webp",
			});

		const result = await adoptImagesForOwner({ ownerStableKey: OWNER });

		expect(result.counts).toEqual({ adopted: 0, skipped: 0, conflict: 1, failed: 0 });
		const rows = await db.client().select().from(schema.images);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.stableKey).toBe("v1:local:other");
	});

	test("a blob that no longer matches its manifest is reported as failed", async () => {
		await writeFile(blobPath, Buffer.from([9, 9, 9, 9]));

		const result = await adoptImagesForOwner({ ownerStableKey: OWNER });

		expect(result.counts).toEqual({ adopted: 0, skipped: 0, conflict: 0, failed: 1 });
		expect(await db.client().select().from(schema.images)).toEqual([]);
	});

	test("bulk scan can be limited to one owner", async () => {
		const all = await scanImagesForAdoption({ dryRun: true });
		const filtered = await scanImagesForAdoption({ dryRun: true, ownerStableKey: "someone-else" });

		expect(all.scannedOwners).toBe(1);
		expect(all.totals).toEqual({ adopted: 1, skipped: 0, conflict: 0, failed: 0 });
		expect(filtered.scannedOwners).toBe(0);
	});
});

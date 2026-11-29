import { describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { imageRepository, type PersistedImageInput } from "./images.repository";

const db = useTestDatabase();

const POSTER: PersistedImageInput = {
	localPath: "/images/poster-1.jpg",
	contentType: "image/jpeg",
	width: 600,
	height: 900,
	fileSize: 10_000,
	sourceHash: "poster-hash-1",
	stableKey: "poster-stable-1",
};

const BACKDROP: PersistedImageInput = {
	...POSTER,
	localPath: "/images/backdrop-1.jpg",
	sourceHash: "backdrop-hash-1",
	stableKey: "backdrop-stable-1",
};

const LOGO: PersistedImageInput = {
	...POSTER,
	localPath: "/images/logo-1.png",
	sourceHash: "logo-hash-1",
	stableKey: "logo-stable-1",
};

const REPLACEMENT_POSTER: PersistedImageInput = {
	...POSTER,
	localPath: "/images/poster-2.jpg",
	sourceHash: "poster-hash-2",
	stableKey: "poster-stable-2",
};

async function insertTitle(id: string): Promise<void> {
	await db.client().insert(schema.metadata).values({ id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01" });
}

function imageIdByPath(localPath: string): string {
	const row = db.sqlite().query("SELECT id FROM images WHERE local_path = ?").get(localPath) as { id: string } | undefined;
	if (!row) throw new Error(`Image ${localPath} was not stored`);

	return row.id;
}

function storedHasPoster(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT has_poster AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

describe("imageRepository poster presence", () => {
	test("a logo is stored in its own slot without changing the poster flag", async () => {
		await insertTitle("m-1");

		await imageRepository.replaceMetadataImage("m-1", "logo", LOGO);
		const slots = db.sqlite().query("SELECT image_type AS imageType FROM metadata_images WHERE metadata_id = ?").all("m-1") as Array<{
			imageType: string;
		}>;

		expect(slots.map((row) => row.imageType)).toEqual(["logo"]);
		expect(storedHasPoster("m-1")).toBe(0);

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		expect(storedHasPoster("m-1")).toBe(1);
	});

	test("attaching a poster sets the flag and deleting that image clears it", async () => {
		await insertTitle("m-1");

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		expect(storedHasPoster("m-1")).toBe(1);

		const deleted = await imageRepository.deleteAndReturn(imageIdByPath(POSTER.localPath));

		expect(deleted?.localPath).toBe("/images/poster-1.jpg");
		expect(storedHasPoster("m-1")).toBe(0);
	});

	test("replacing a poster keeps the flag set and a backdrop does not clear it", async () => {
		await insertTitle("m-1");

		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		await imageRepository.replaceMetadataImage("m-1", "poster", REPLACEMENT_POSTER);
		await imageRepository.replaceMetadataImage("m-1", "backdrop", BACKDROP);

		expect(storedHasPoster("m-1")).toBe(1);
	});

	test("deleting an unrelated image leaves the poster flag set", async () => {
		await insertTitle("m-1");
		await imageRepository.replaceMetadataImage("m-1", "poster", POSTER);
		await imageRepository.replaceMetadataImage("m-1", "backdrop", BACKDROP);

		await imageRepository.deleteAndReturn(imageIdByPath(BACKDROP.localPath));

		expect(storedHasPoster("m-1")).toBe(1);
	});

	test("findForFileRead returns dimensions and refreshes them after optimization", async () => {
		const id = "image-dimensions";
		await db
			.client()
			.insert(schema.images)
			.values({
				id,
				stableKey: `stable-${id}`,
				localPath: "/images/dimensions.webp",
				contentType: "image/webp",
				width: 1000,
				height: 1500,
			});

		expect(await imageRepository.findForFileRead(id)).toMatchObject({
			localPath: "/images/dimensions.webp",
			contentType: "image/webp",
			width: 1000,
			height: 1500,
		});

		await imageRepository.markImageOptimizationVersion(id, 2, { width: 640, height: 960, fileSize: 12_345 });

		expect(await imageRepository.findForFileRead(id)).toMatchObject({ width: 640, height: 960 });
	});
});

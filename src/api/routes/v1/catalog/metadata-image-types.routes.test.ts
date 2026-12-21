import { afterEach, beforeEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import { insertMetadata, insertProfiles, insertUsers } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRoutes } from "./metadata.routes";

const app = new Elysia({ prefix: "/v1" }).use(domainErrorsMiddleware).use(metadataRoutes);
const { client } = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

interface CardBody {
	status?: number;
	code?: string;
	data: Array<{ images?: Array<{ imageType: string }> }>;
}

async function get(query: string): Promise<{ status: number; body: CardBody }> {
	const response = await app.handle(
		new Request(`http://localhost/v1/metadata?${query}`, { headers: { authorization: "Bearer test", "x-profile-id": "profile-1" } }),
	);

	return { status: response.status, body: (await response.json()) as CardBody };
}

/** One title holding a poster, a backdrop and a logo. */
async function seedTitleWithThreeImages(): Promise<void> {
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertMetadata(client(), { id: "m-1", stableKey: "m-1", title: "Heat", type: "movie", releaseDate: "1995-12-15" });
	const kinds = ["poster", "backdrop", "logo"] as const;
	await client()
		.insert(schema.images)
		.values(
			kinds.map((kind) => ({ id: `img-${kind}`, stableKey: `img-${kind}`, localPath: `/img/${kind}.jpg`, contentType: "image/jpeg" })),
		);
	await client()
		.insert(schema.metadataImages)
		.values(kinds.map((kind) => ({ metadataId: "m-1", imageId: `img-${kind}`, imageType: kind })));
}

beforeEach(async () => {
	clearRateLimitBuckets();
	clearCountCache();
	stubs.push(stubSignedInSession("user-1"));
	await seedTitleWithThreeImages();
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearRateLimitBuckets();
	clearCountCache();
});

test("keeps only the requested image kinds, whether or not the list is projected with fields", async () => {
	const all = await get("metadataIds=m-1&hasMediaFiles=false&fields=id,images.imageType&include=images");
	const projected = await get("metadataIds=m-1&hasMediaFiles=false&fields=id,images.imageType&imageTypes=poster,logo&include=images");
	const unprojected = await get("metadataIds=m-1&hasMediaFiles=false&imageTypes=backdrop&include=images");

	expect({
		all: all.body.data[0]?.images?.map((image) => image.imageType).toSorted(),
		projected: projected.body.data[0]?.images?.map((image) => image.imageType).toSorted(),
		unprojected: unprojected.body.data[0]?.images?.map((image) => image.imageType),
	}).toEqual({ all: ["backdrop", "logo", "poster"], projected: ["logo", "poster"], unprojected: ["backdrop"] });
});

test("refuses an unknown image kind", async () => {
	const { status, body } = await get("metadataIds=m-1&hasMediaFiles=false&imageTypes=poster,banner");

	expect({ status, code: body.code }).toEqual({ status: 400, code: "validation.invalid_image_type" });
});

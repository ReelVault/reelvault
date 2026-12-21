import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { titleSortKey } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";

import { stubSignedInSession } from "../helpers/better-auth-session.helper";
import { clearPolicyState, insertPolicyProfiles } from "../helpers/kids-policy.fixture";
import { insertMovieMediaFile } from "../helpers/media.fixture";
import type { MethodStub } from "../helpers/method-stub.helper";
import { insertSubtitles } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";

/**
 * SQL metacharacters in a request must keep their literal meaning, not only avoid a
 * crash: a concatenated query that still answers 200 with a wider result set would pass
 * a status-only sweep. Every case compares the payload's answer with a control request
 * that cannot match, and the seeded titles make a widened result visible.
 */

const db = useTestDatabase();
const stubs: MethodStub[] = [];

const ADULT_PROFILE = "profile-adult";
const NO_MATCH = "zzzz-no-such-title";

const TITLES = [
	{ id: "sqli-alpha", title: "Alpha Movie" },
	{ id: "sqli-beta", title: "Beta Movie" },
	{ id: "sqli-percent", title: "100% Movie" },
	{ id: "sqli-quote", title: "O'Brien Movie" },
	{ id: "sqli-underscore", title: "Under_score Movie" },
] as const;

interface PageBody {
	data: Array<{ id: string }>;
	total: number;
}

async function seedCatalog(): Promise<void> {
	const client = db.client();
	await insertPolicyProfiles(client);
	let subtitleMediaFileId = "";
	for (const { id, title } of TITLES) {
		const mediaFileId = await insertMovieMediaFile(client, `/movies/${id}.mkv`, id);
		if (id === "sqli-alpha") subtitleMediaFileId = mediaFileId;
		const key = titleSortKey(title);
		await client.update(schema.metadata).set({ title, titleKey: key, sortTitleKey: key }).where(eq(schema.metadata.id, id));
	}
	await insertSubtitles(client, [
		{
			id: "sub-percent",
			mediaFileId: subtitleMediaFileId,
			language: "eng",
			format: "vtt",
			type: "external",
			filePath: "/subs/a.vtt",
			label: "100% Polish",
		},
		{
			id: "sub-plain",
			mediaFileId: subtitleMediaFileId,
			language: "pol",
			format: "vtt",
			type: "external",
			filePath: "/subs/b.vtt",
			label: "Polish",
		},
	]);
}

async function get(path: string): Promise<Response> {
	return await apiRouter.handle(
		new Request(`http://localhost${path}`, { headers: { authorization: "Bearer test", "x-profile-id": ADULT_PROFILE } }),
	);
}

async function getPage(path: string): Promise<PageBody> {
	const response = await get(path);
	expect(response.status).toBe(200);

	return (await response.json()) as PageBody;
}

function ids(body: PageBody): string[] {
	return body.data.map((row) => row.id).toSorted();
}

beforeEach(async () => {
	clearRateLimitBuckets();
	invalidateSessionCache();
	await seedCatalog();
	stubs.push(stubSignedInSession("user-2"));
});

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	clearPolicyState();
	clearRateLimitBuckets();
});

test("a quote payload does not widen the title list", async () => {
	const control = await getPage(`/v1/metadata?q=${NO_MATCH}`);
	const injected = await getPage("/v1/metadata?q=' OR 1=1 --");

	expect(control.total).toBe(0);
	expect(injected.total).toBe(control.total);
	expect(injected.data).toEqual(control.data);
});

test("percent and underscore do not widen the title list", async () => {
	const control = await getPage(`/v1/metadata?q=${NO_MATCH}`);

	expect(ids(await getPage("/v1/metadata?q=%"))).toEqual(ids(control));
	expect(ids(await getPage("/v1/metadata?q=_"))).toEqual(ids(control));
});

test("percent and underscore are literal in a LIKE-backed filter", async () => {
	// Unescaped, `%` and `_` would match both labels ("Polish" included).
	expect(ids(await getPage("/v1/subtitles?q=%"))).toEqual(["sub-percent"]);
	expect(ids(await getPage("/v1/subtitles?q=_"))).toEqual([]);
});

test("a quote inside a search term matches only the literal title", async () => {
	expect(ids(await getPage(`/v1/metadata?q=${encodeURIComponent("O'Brien")}`))).toEqual(["sqli-quote"]);
});

test("a quote payload does not widen universal search", async () => {
	const control = await getPage(`/v1/search?q=${NO_MATCH}`);
	const injected = await getPage("/v1/search?q=' OR 1=1 --");

	expect(control.total).toBe(0);
	expect(injected.total).toBe(control.total);
	expect(injected.data).toEqual(control.data);
});

test("a sort injection is a validation error and leaves the table intact", async () => {
	const response = await get(`/v1/metadata?sortBy=${encodeURIComponent("id; DROP TABLE metadata")}`);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
	expect((await get("/v1/metadata")).status).toBe(200);
});

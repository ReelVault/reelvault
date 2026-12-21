import { afterAll, beforeEach, expect, test } from "bun:test";

import { COMPANY_METADATA_MAX_LIMIT } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";

import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import {
	insertCompanies,
	insertMetadata,
	insertMetadataCompanies,
	insertProfilePolicies,
	insertProfiles,
	insertUsers,
} from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { companiesRoutes } from "./companies.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(companiesRoutes);
const { client } = useTestDatabase();

afterAll(() => clearRateLimitBuckets());

beforeEach(async () => {
	clearRateLimitBuckets();
	await insertUsers(client(), { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client(), { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertCompanies(client(), { id: "company-1", stableKey: "company-1", name: "Studio" });
	await insertMetadata(client(), { id: "movie-1", stableKey: "movie-1", title: "Film", type: "movie", releaseDate: "2026-01-01" });
	await insertMetadataCompanies(client(), { metadataId: "movie-1", companyId: "company-1" });
});

test("GET /companies/:id/metadata defaults to 100 titles and clamps an out-of-range limit into the 1-100 window", async () => {
	stubSignedInSession("user-1");
	const extraTitles = Array.from({ length: 100 }, (_, index) => {
		const id = `movie-${index + 2}`;
		return { id, stableKey: id, title: `Film ${index + 2}`, type: "movie" as const, releaseDate: "2026-01-01" };
	});
	await insertMetadata(client(), extraTitles);
	await insertMetadataCompanies(
		client(),
		extraTitles.map((title) => ({ metadataId: title.id, companyId: "company-1" })),
	);
	const headers = { authorization: "Bearer test", "x-profile-id": "profile-1" };

	const defaulted = await app.handle(new Request("http://localhost/companies/company-1/metadata", { headers }));
	const overLarge = await app.handle(
		new Request(`http://localhost/companies/company-1/metadata?limit=${COMPANY_METADATA_MAX_LIMIT + 1}`, { headers }),
	);
	const underSmall = await app.handle(new Request("http://localhost/companies/company-1/metadata?limit=0", { headers }));

	expect(defaulted.status).toBe(200);
	expect(((await defaulted.json()) as unknown[]).length).toBe(100);
	expect(overLarge.status).toBe(200);
	expect(((await overLarge.json()) as unknown[]).length).toBe(100);
	expect(underSmall.status).toBe(200);
	expect(((await underSmall.json()) as unknown[]).length).toBe(1);
});

test("GET /companies/:id/metadata refuses a fractional limit instead of clamping it", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(
		new Request("http://localhost/companies/company-1/metadata?limit=1.5", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
});

test("GET /companies/:id/metadata lists the company's titles with their new-content fields", async () => {
	stubSignedInSession("user-1");

	const response = await app.handle(
		new Request("http://localhost/companies/company-1/metadata", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect({ status: response.status, body: await response.json() }).toMatchObject({
		status: 200,
		body: [{ id: "movie-1", title: "Film", latestMediaCreatedAt: null, newContent: null }],
	});
});

test("GET /companies/:id/metadata applies the active profile rating ceiling", async () => {
	stubSignedInSession("user-1");
	await insertProfilePolicies(client(), {
		id: "policy-kids",
		name: "Kids",
		rules: { "content.restrictRatings": true, "content.allowedRatings": ["G"], "content.includeUnrated": false },
	});
	await insertProfiles(client(), { id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" });
	await insertMetadata(client(), [
		{ id: "movie-g", stableKey: "movie-g", title: "Allowed", type: "movie", releaseDate: "2026-01-01", contentRating: "G" },
		{ id: "movie-r", stableKey: "movie-r", title: "Hidden", type: "movie", releaseDate: "2026-01-01", contentRating: "R" },
	]);
	await insertMetadataCompanies(client(), [
		{ metadataId: "movie-g", companyId: "company-1" },
		{ metadataId: "movie-r", companyId: "company-1" },
	]);

	const response = await app.handle(
		new Request("http://localhost/companies/company-1/metadata", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-kids" },
		}),
	);

	expect(response.status).toBe(200);
	expect(((await response.json()) as Array<{ id: string }>).map((item) => item.id)).toEqual(["movie-g"]);
});

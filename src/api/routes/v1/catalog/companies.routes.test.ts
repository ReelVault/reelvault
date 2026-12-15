import { afterAll, beforeEach, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { clearRateLimitBuckets } from "@/api/middleware/http/rate-limit.middleware";
import { stubSignedInSession } from "../../../../../tests/helpers/better-auth-session.helper";
import {
	insertCompanies,
	insertMetadata,
	insertMetadataCompanies,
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

test("GET /companies/:id/metadata still clamps an out-of-range limit into the 1–100 window", async () => {
	stubSignedInSession("user-1");

	const overLarge = await app.handle(
		new Request("http://localhost/companies/company-1/metadata?limit=999", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);
	const underSmall = await app.handle(
		new Request("http://localhost/companies/company-1/metadata?limit=0", {
			headers: { authorization: "Bearer test", "x-profile-id": "profile-1" },
		}),
	);

	expect(overLarge.status).toBe(200);
	expect(((await overLarge.json()) as Array<{ id: string }>).map((row) => row.id)).toEqual(["movie-1"]);
	expect(underSmall.status).toBe(200);
	expect(((await underSmall.json()) as Array<{ id: string }>).map((row) => row.id)).toEqual(["movie-1"]);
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

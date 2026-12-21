import { afterEach, expect, test } from "bun:test";

import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { metadataRefreshService } from "@/services/catalog/metadata/refresh/metadata-refresh.runtime";
import {
	getCachedResponseBody,
	invalidateResponseBodies,
	responseCacheKey,
	setCachedResponseBody,
} from "@/utils/cache/response-body.cache";

import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { refreshMetadataTask } from "./metadata-refresh.worker";

const stubs: Array<{ restore(): void }> = [];
afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	// The response-body cache is process-global; drop the entries this file wrote.
	invalidateResponseBodies();
});

const listKey = responseCacheKey({ pathWithQuery: "/v1/metadata?page=1", cookie: "", profileId: "", auth: "", apiKey: "" });
const unrelatedKey = responseCacheKey({ pathWithQuery: "/v1/admin/settings", cookie: "", profileId: "", auth: "", apiKey: "" });

test("a metadata refresh flushes cached catalog lists but leaves unrelated responses alone", async () => {
	stubs.push(stubMethod(metadataRefreshService, "refresh", () => Promise.resolve({ metadataId: "m1", providerId: "tmdb" })));
	const body = { etag: "e", body: new TextEncoder().encode("{}"), bodyByteLength: 2, expiresAt: Date.now() + 60_000, encoded: new Map() };
	setCachedResponseBody(listKey, body);
	setCachedResponseBody(unrelatedKey, body);

	await refreshMetadataTask({ metadataId: "m1" });

	expect(getCachedResponseBody(listKey)).toBeUndefined();
	expect(getCachedResponseBody(unrelatedKey)).toEqual(body);
});

test("an images-scope refresh refreshes only the artwork and answers the title's primary provider", async () => {
	stubs.push(
		stubMethod(metadataService, "refreshImages", () => Promise.resolve({ success: true })),
		stubMethod(metadataRepository, "findProviderDetails", () => ({ primaryProviderId: "tmdb", providers: [{ name: "tmdb" }] })),
		stubMethod(metadataRefreshService, "refresh", () => Promise.reject(new Error("full refresh must not run"))),
	);
	const result = await refreshMetadataTask({ metadataId: "m1", scope: "images" });

	expect(result).toEqual({ metadataId: "m1", providerId: "tmdb" });
});

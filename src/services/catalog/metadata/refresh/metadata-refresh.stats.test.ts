import { afterEach, beforeEach, expect, test } from "bun:test";

import { providerService } from "@/plugins/capabilities/provider.service";
import {
	findMetadataStatsDrift,
	getCatalogMetadataStats,
	rebuildMetadataStats,
	resetCatalogMetadataStatsCache,
} from "@/repositories/catalog/metadata/metadata-stats.repository";

import { insertSeriesEpisode } from "../../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { metadataRefreshService } from "./metadata-refresh.runtime";

const db = useTestDatabase();
const stubs: MethodStub[] = [];

beforeEach(() => resetCatalogMetadataStatsCache());

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("a provider refresh that reappears with fallback translation raises the summary counter", async () => {
	const { metadataId } = await insertSeriesEpisode(db.client(), "en");
	await rebuildMetadataStats();
	stubs.push(
		stubMethod(providerService, "fetchDetailsByProvider", (_providerId: string, _type: string, externalId: string) =>
			Promise.resolve({ externalId, title: "Show", releaseDate: "2020-01-01", hasMissingTranslation: true }),
		),
	);

	await metadataRefreshService.refresh(metadataId, {});

	expect(await getCatalogMetadataStats()).toEqual({
		totalCount: 1,
		moviesCount: 0,
		tvShowsCount: 1,
		lowConfidenceCount: 0,
		missingTranslationCount: 1,
	});
	expect(await findMetadataStatsDrift()).toMatchObject({ count: 0 });
});

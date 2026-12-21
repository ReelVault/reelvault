import {
	MetadataLookupQuerySchema,
	MetadataProviderSearchResponseSchema,
	SubtitleLookupQuerySchema,
	SubtitleProviderSearchResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { assertRouteMediaAccess } from "@/api/utils/access-context.utils";
import { subtitlesService } from "@/modules/subtitles/core/subtitles.service";
import { providerService } from "@/plugins/capabilities/provider.service";

/** The SDK lookup query with a plain bounded-integer year: the SDK numeric transform throws on out-of-range instead of answering 400. */
const MetadataLookupRequestSchema = t.Object({
	...MetadataLookupQuerySchema.properties,
	year: t.Optional(t.Integer({ minimum: 1888, maximum: 3000 })),
});

/** Splits `language=en,pl` into codes; blanks are dropped so a trailing comma is harmless. */
function parseLanguages(language: string | undefined): string[] | undefined {
	if (language === undefined) return undefined;
	const codes = language
		.split(",")
		.map((code) => code.trim())
		.filter((code) => code.length > 0);

	return codes.length > 0 ? codes : undefined;
}

/** Searches that reach external services: nothing here is stored, every call asks the providers again. */
export const lookupRoutes = new Elysia({ prefix: "/lookup", tags: ["Lookup"] })
	.use(commonModel)
	.use(authMiddleware)
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get(
		"/metadata",
		async ({ query }) => {
			const { q, ...rest } = query;

			return await providerService.search(q === undefined ? rest : { ...rest, title: q });
		},
		{
			rateLimit: routeLimit("lookup-metadata", 30),
			query: MetadataLookupRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED, 200: t.Array(MetadataProviderSearchResponseSchema) },
			detail: {
				operationId: "lookupMetadata",
				summary: "Look a title up at the metadata providers",
				description:
					"Search movies or TV shows across all enabled metadata providers by `q` (with optional `year`), or fetch one title by `providerId` and `externalId`.",
			},
		},
	)
	.get(
		"/subtitles",
		async ({ query, user, profile }) => {
			// Looking up subtitles reads the media item's title, year and external ids
			// and asks the installed subtitle providers, so it is stream-adjacent: the
			// same profile ceiling, playback block and plugin access policy apply.
			await assertRouteMediaAccess({ user, profile }, query.mediaFileId, "subtitle");
			const languages = parseLanguages(query.language);
			if (languages === undefined) return await subtitlesService.searchProviders({ mediaFileId: query.mediaFileId });

			return await subtitlesService.searchProviders({ mediaFileId: query.mediaFileId, languages });
		},
		{
			rateLimit: routeLimit("lookup-subtitles", 30),
			query: SubtitleLookupQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 403: "error.response", 200: t.Array(SubtitleProviderSearchResponseSchema) },
			detail: {
				operationId: "lookupSubtitles",
				summary: "Look subtitles up at the subtitle providers",
				description: "Search the installed subtitle providers for a media file; `language` is one code or several separated by commas.",
			},
		},
	);

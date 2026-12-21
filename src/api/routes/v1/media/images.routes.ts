import type { ImageQuery } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { IMAGE_OPTIMIZATION_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cacheControlFor, type CacheOptions } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BinaryNotModifiedSchema, commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { ImageIdParams } from "@/api/schemas/common/route-params.schema";
import { binaryFileResponse } from "@/api/utils/binary-response.utils";
import { mergeVary } from "@/api/utils/http-response.utils";
import { imagesService } from "@/modules/images/images.service";

// Variants are content-addressed by image id, requested options and source
// version, so their bytes never change under the same URL or ETag.
const IMAGE_CACHE_OPTIONS: CacheOptions = { maxAge: 31_536_000, immutable: true };
const IMAGE_CACHE_CONTROL = cacheControlFor(IMAGE_CACHE_OPTIONS);

export const imagesRoutes = new Elysia({
	prefix: "/images",
	tags: ["Images"],
})
	.use(commonModel)
	.use(rateLimitMiddleware)
	// INTENTIONALLY PUBLIC (mounted before authMiddleware below): posters/backdrops
	// must render in <img> contexts that cannot attach auth headers (TV browsers,
	// QR flows, plugin UI assets). IDs are unguessable UUIDs and the route is
	// rate-limited + ETag-cached. Revisit after the images-module audit if threat
	// model changes.
	.get(
		"/:imageId",
		async ({ params, query, request, set }) => {
			// The response-cache macro seeded this Vary before the handler ran
			// (its cache never stores binary Responses); keep the header identical.
			set.headers.vary = mergeVary(set.headers.vary, "Accept-Encoding");

			const width = query.width ?? query.w;
			const height = query.height ?? query.h;
			const quality = query.quality ?? query.q;

			const imageQuery: ImageQuery = { width, height, quality };
			const image = await imagesService.getOptimizedById(params.imageId, imageQuery, request.signal);

			return binaryFileResponse(image.file, image.contentType, IMAGE_CACHE_CONTROL, request.headers.get("if-none-match"), {
				headers: set.headers,
				etag: image.etag,
				lastModifiedMs: image.lastModifiedMs,
				ifModifiedSince: request.headers.get("if-modified-since"),
			});
		},
		{
			rateLimit: routeLimit("image-optimization", 250, IMAGE_OPTIMIZATION_WINDOW_MS),
			deduplicate: {},
			params: ImageIdParams,
			query: t.Object({
				width: t.Optional(t.Numeric({ minimum: 1, maximum: 4096 })),
				w: t.Optional(t.Numeric({ minimum: 1, maximum: 4096 })),
				height: t.Optional(t.Numeric({ minimum: 1, maximum: 4096 })),
				h: t.Optional(t.Numeric({ minimum: 1, maximum: 4096 })),
				quality: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
				q: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
			}),
			response: { 400: "error.response", ...BinaryNotModifiedSchema, 404: "error.response", 429: "error.response" },
			detail: {
				operationId: "getImage",
				summary: "Retrieve an image file by its ID, with optional resizing support",
				security: [],
				description: "Retrieve an image file by its ID, with optional resizing support.",
			},
		},
	)
	.use(authMiddleware)
	.delete(
		"/:imageId",
		async ({ params, set }) => {
			await imagesService.delete(params.imageId);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("image-delete", 30),
			adminOnly: true,
			params: ImageIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteImage",
				summary: "Permanently remove an image and optionally its physical file from storage",
				description: "Permanently remove an image and optionally its physical file from storage.",
			},
		},
	);

import { expect, test } from "bun:test";

import { apiRouter } from "@/api/routes/api.routes";

import { LibraryPathParams, MetadataIdParams, PluginArchiveUpload } from "./route-params.schema";

test("pins the shape of a single-key path parameter wrapper", () => {
	const actual: unknown = structuredClone(MetadataIdParams);
	const expected: unknown = {
		type: "object",
		required: ["metadataId"],
		properties: { metadataId: { description: "Metadata identifier.", minLength: 1, maxLength: 128, type: "string" } },
	};

	expect(actual).toEqual(expected);
});

test("pins the shape of a multi-key path parameter wrapper", () => {
	const actual: unknown = structuredClone(LibraryPathParams);
	const expected: unknown = {
		type: "object",
		required: ["libraryId", "pathId"],
		properties: {
			libraryId: { description: "Library identifier.", minLength: 1, maxLength: 128, type: "string" },
			pathId: { description: "Path identifier.", minLength: 1, maxLength: 128, type: "string" },
		},
	};

	expect(actual).toEqual(expected);
});

test("a real route rejects a path parameter that breaks the declared pattern", async () => {
	const response = await apiRouter.handle(new Request("http://localhost/v1/ext/bad%20id"));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("a real route rejects a path identifier over the shared length cap", async () => {
	const response = await apiRouter.handle(new Request(`http://localhost/v1/metadata/${"a".repeat(129)}`));

	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({ code: "validation.invalid_request" });
});

test("the plugin archive upload schema advertises the 50 MiB transport ceiling", () => {
	expect(PluginArchiveUpload.properties.file.maxSize).toBe(50 * 1024 * 1024);
});

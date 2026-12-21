import { describe, expect, test } from "bun:test";

import { type PluginHttpRequest, type PluginHttpRoute, sse } from "@reelvault/sdk/plugin";
import { Type } from "@sinclair/typebox";

import { PluginRouteRegistry, type ResolvedPluginRoute } from "./plugin.routes";

const objectSchema = Type.Record(Type.String(), Type.Unknown());

function mustResolve(registry: PluginRouteRegistry, pluginId: string, method: string, path: string): ResolvedPluginRoute {
	const resolved = registry.resolve(pluginId, method, path);
	if (!resolved) throw new Error("Plugin HTTP route was not resolved");

	return resolved;
}

function pluginRequest(overrides: Partial<PluginHttpRequest> = {}): PluginHttpRequest {
	return { params: {}, query: {}, headers: {}, body: undefined, isPublic: false, user: { id: "user-1", role: "user" }, ...overrides };
}

function grammarRoute(path: string, method: PluginHttpRoute["method"] = "GET"): PluginHttpRoute {
	return { method, path, access: "user", handler: () => ({ body: {} }) };
}

describe("plugin ROUTES registry", () => {
	test("dispatches an owned route with parsed parameters and unregisters it", async () => {
		const registry = new PluginRouteRegistry();
		const route: PluginHttpRoute = {
			method: "POST",
			path: "/refresh/:mediaFileId",
			access: "user",
			params: Type.Object({ mediaFileId: Type.String() }),
			body: objectSchema,
			response: objectSchema,
			handler: ({ params, body, user }) => ({ status: 202, body: { ...params, body, userId: user.id } }),
		};
		registry.register("org.reelvault.trickplay", [route]);

		const resolved = registry.resolve("org.reelvault.trickplay", "POST", "/refresh/file-1");
		if (!resolved) throw new Error("Plugin HTTP route was not resolved");

		await expect(
			registry.dispatch(resolved, {
				params: resolved.params,
				query: {},
				headers: {},
				body: { force: true },
				isPublic: false,
				user: { id: "user-1", role: "user", profileId: "profile-1" },
			}),
		).resolves.toEqual({ status: 202, body: { mediaFileId: "file-1", body: { force: true }, userId: "user-1" } });

		registry.unregisterPlugin("org.reelvault.trickplay");
		expect(registry.resolve("org.reelvault.trickplay", "POST", "/refresh/file-1")).toBeUndefined();
	});

	test("keeps the routes a plugin registered earlier when it registers more", () => {
		const registry = new PluginRouteRegistry();
		const first: PluginHttpRoute = { method: "GET", path: "/first", access: "user", body: objectSchema, handler: () => ({ body: {} }) };
		const second: PluginHttpRoute = { method: "GET", path: "/second", access: "user", body: objectSchema, handler: () => ({ body: {} }) };
		registry.register("org.example.two", [first]);
		registry.register("org.example.two", [second]);

		expect(registry.resolve("org.example.two", "GET", "/first")?.route).toBe(first);
		expect(registry.resolve("org.example.two", "GET", "/second")?.route).toBe(second);
	});

	test("rejects conflicting routes and malformed request data", async () => {
		const registry = new PluginRouteRegistry();
		const route: PluginHttpRoute = {
			method: "GET",
			path: "/status/:id",
			access: "user",
			body: objectSchema,
			handler: () => ({ body: {} }),
		};
		registry.register("org.example.one", [route]);
		expect(() => registry.register("org.example.one", [{ ...route, path: "/status/:other" }])).toThrow(
			expect.objectContaining({ category: "validation", code: "plugin.route_conflict" }),
		);
		// Different plugins can register the same route paths independently
		registry.register("org.example.two", [route]);

		const resolved = registry.resolve("org.example.one", "GET", "/status/1");
		if (!resolved) throw new Error("Plugin HTTP route was not resolved");

		await expect(
			registry.dispatch(resolved, {
				params: resolved.params,
				query: {},
				headers: {},
				body: "invalid",
				isPublic: false,
				user: { id: "user-1", role: "user" },
			}),
		).rejects.toMatchObject({
			category: "validation",
			code: "plugin.route_request_invalid",
			params: { part: "body" },
		});
	});

	test("rejects unsupported and lowercase HTTP methods at registration time", () => {
		const registry = new PluginRouteRegistry();
		// Runtime guard: the type is a closed union, but JS callers can still pass anything.
		for (const method of [JSON.parse('"get"'), JSON.parse('"OPTIONS"')]) {
			expect(() =>
				registry.register("org.example.method", [
					{
						method,
						path: "/items",
						access: "user",
						handler: () => ({ body: {} }),
					},
				]),
			).toThrow(expect.objectContaining({ category: "validation", code: "plugin.route_method_unsupported" }));
		}
	});

	test("rejects unsupported access levels at registration time", () => {
		const registry = new PluginRouteRegistry();
		expect(() =>
			registry.register("org.example.admin", [
				{
					method: "PUT",
					path: "/grant/:userId",
					// Runtime guard: the type is a closed union, but JS callers can still pass anything.
					access: JSON.parse('{"admin": ["update"]}'),
					handler: () => ({ body: {} }),
				},
			]),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.route_access_invalid" }));
	});
});

describe("plugin ROUTES path grammar", () => {
	test("accepts the root and well-formed literal and parameter paths", () => {
		const registry = new PluginRouteRegistry();
		const root = grammarRoute("/");
		const items = grammarRoute("/items");
		const parameterized = grammarRoute("/a-b_c.d/:A9");
		registry.register("org.example.grammar", [root, items, parameterized]);

		expect(registry.resolve("org.example.grammar", "GET", "/")?.route).toBe(root);
		expect(registry.resolve("org.example.grammar", "GET", "/items")?.route).toBe(items);
		expect(registry.resolve("org.example.grammar", "GET", "/a-b_c.d/x1")?.params).toEqual({ A9: "x1" });
	});

	test("refuses malformed route paths with plugin.route_path_invalid", () => {
		const invalidPaths = [
			"",
			"items",
			"/items/",
			"//",
			"/items//42",
			"/items/:",
			"/items/:1bad",
			"/items/:_id",
			"/items/:bad-name",
			"/items/:id/:id",
			"/items/bad segment",
			"/items/café",
			"/items/%20",
			"/items/:café",
		];

		for (const path of invalidPaths) {
			const registry = new PluginRouteRegistry();

			expect(() => registry.register("org.example.invalid-path", [grammarRoute(path)])).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.route_path_invalid" }),
			);
		}
	});
});

describe("plugin ROUTES route conflicts", () => {
	test("refuses a second route when one request could match both", () => {
		const conflicts: Array<[string, string]> = [
			["/items/:id", "/items/:id"],
			["/items/:id", "/items/:name"],
			["/items/:id", "/items/new"],
			["/items/new", "/items/:id"],
			["/", "/"],
			["/a/:b/c", "/a/x/:d"],
		];

		for (const [left, right] of conflicts) {
			const registry = new PluginRouteRegistry();
			registry.register("org.example.conflict", [grammarRoute(left)]);

			expect(() => registry.register("org.example.conflict", [grammarRoute(right)])).toThrow(
				expect.objectContaining({ category: "validation", code: "plugin.route_conflict" }),
			);
		}
	});

	test("accepts routes no single request can match both", () => {
		const distinct: Array<[string, string, string, string]> = [
			["/items/:id", "/items/:id/extra", "/items/42", "/items/42/extra"],
			["/items/new", "/items/old", "/items/new", "/items/old"],
			["/", "/items", "/", "/items"],
			["/a/:b/c", "/a/x/d", "/a/x/c", "/a/x/d"],
		];

		for (const [left, right, leftRequest, rightRequest] of distinct) {
			const registry = new PluginRouteRegistry();
			const leftRoute = grammarRoute(left);
			const rightRoute = grammarRoute(right);
			registry.register("org.example.distinct", [leftRoute, rightRoute]);

			expect(registry.resolve("org.example.distinct", "GET", leftRequest)?.route).toBe(leftRoute);
			expect(registry.resolve("org.example.distinct", "GET", rightRequest)?.route).toBe(rightRoute);
		}
	});

	test("accepts the same conflicting shapes under different methods", () => {
		const registry = new PluginRouteRegistry();
		const getRoute = grammarRoute("/items/:id", "GET");
		const postRoute = grammarRoute("/items/:other", "POST");
		registry.register("org.example.methods", [getRoute, postRoute]);

		expect(registry.resolve("org.example.methods", "GET", "/items/42")?.route).toBe(getRoute);
		expect(registry.resolve("org.example.methods", "POST", "/items/42")?.route).toBe(postRoute);
		expect(registry.resolve("org.example.methods", "DELETE", "/items/42")).toBeUndefined();
	});

	test("refuses an unsupported method or access level before the path grammar", () => {
		const registry = new PluginRouteRegistry();

		expect(() =>
			registry.register("org.example.order", [
				{
					// Runtime guard: the type is a closed union, but JS callers can still pass anything.
					method: JSON.parse('"FETCH"'),
					path: "bad",
					access: "user",
					handler: () => ({ body: {} }),
				},
			]),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.route_method_unsupported" }));

		expect(() =>
			registry.register("org.example.order", [
				{
					method: "GET",
					path: "bad",
					// Runtime guard: the type is a closed union, but JS callers can still pass anything.
					access: JSON.parse('"owner"'),
					handler: () => ({ body: {} }),
				},
			]),
		).toThrow(expect.objectContaining({ category: "validation", code: "plugin.route_access_invalid" }));
	});
});

describe("plugin ROUTES request matching", () => {
	test("matches request paths without decoding percent sequences", () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.raw-request", [grammarRoute("/items/:id"), grammarRoute("/files/report.txt")]);

		expect(registry.resolve("org.example.raw-request", "GET", "/items/%20")?.params).toEqual({ id: "%20" });
		expect(registry.resolve("org.example.raw-request", "GET", "/items/%2e%2e")?.params).toEqual({ id: "%2e%2e" });
		expect(registry.resolve("org.example.raw-request", "GET", "/items/café")?.params).toEqual({ id: "café" });
		expect(registry.resolve("org.example.raw-request", "GET", "/files/%72eport.txt")).toBeUndefined();
	});

	test("trims request slashes and drops empty request segments before matching", () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.slashed-request", [grammarRoute("/"), grammarRoute("/items/:id")]);

		expect(registry.resolve("org.example.slashed-request", "GET", "/items/42/")?.params).toEqual({ id: "42" });
		expect(registry.resolve("org.example.slashed-request", "GET", "//items//42//")?.params).toEqual({ id: "42" });
		expect(registry.resolve("org.example.slashed-request", "GET", "/")?.route.path).toBe("/");
		expect(registry.resolve("org.example.slashed-request", "GET", "/items")).toBeUndefined();
		expect(registry.resolve("org.example.slashed-request", "GET", "/items/42/extra")).toBeUndefined();
		expect(registry.resolve("org.example.slashed-request", "GET", "/other/42")).toBeUndefined();
	});
});

describe("plugin ROUTES request validation", () => {
	test("dispatches a request matching its params, query and body schemas, coercing the body and applying its defaults", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.golden", [
			{
				method: "POST",
				path: "/items/:id",
				access: "user",
				params: Type.Object({ id: Type.String({ minLength: 1 }) }),
				query: Type.Object({ limit: Type.String() }),
				body: Type.Object({
					nested: Type.Object({ count: Type.Number() }),
					flag: Type.Optional(Type.Boolean()),
					level: Type.Optional(Type.Number({ default: 7 })),
				}),
				response: Type.Record(Type.String(), Type.Unknown()),
				handler: (request) => ({ body: { params: request.params, query: request.query, body: request.body } }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.golden", "POST", "/items/f1");

		await expect(
			registry.dispatch(
				resolved,
				pluginRequest({
					params: { id: "f1", extra: "kept" },
					query: { limit: "10", other: "kept" },
					body: { nested: { count: "42" }, flag: "true", dropped: "extra" },
				}),
			),
		).resolves.toEqual({
			body: {
				params: { id: "f1", extra: "kept" },
				query: { limit: "10", other: "kept" },
				body: { nested: { count: 42 }, flag: true, level: 7 },
			},
		});
	});

	test("rejects a request missing a required param", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.params", [
			{
				method: "GET",
				path: "/items/:id",
				access: "user",
				params: Type.Object({ id: Type.String(), mode: Type.String() }),
				handler: () => ({ body: {} }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.params", "GET", "/items/f1");

		await expect(registry.dispatch(resolved, pluginRequest({ params: { id: "f1" } }))).rejects.toMatchObject({
			category: "validation",
			code: "plugin.route_request_invalid",
			params: { part: "params" },
		});
	});

	test("rejects a request missing a required query field", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.query", [
			{
				method: "GET",
				path: "/items/:id",
				access: "user",
				query: Type.Object({ limit: Type.String() }),
				handler: () => ({ body: {} }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.query", "GET", "/items/f1");

		await expect(registry.dispatch(resolved, pluginRequest({ params: resolved.params }))).rejects.toMatchObject({
			category: "validation",
			code: "plugin.route_request_invalid",
			params: { part: "query" },
		});
	});
});

describe("plugin ROUTES default-free body parsing", () => {
	test("strips unknown keys and coerces string values in a body schema without defaults", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.clean-convert", [
			{
				method: "POST",
				path: "/items",
				access: "user",
				body: Type.Object({
					name: Type.String(),
					count: Type.Number(),
					nested: Type.Object({ flag: Type.Boolean() }),
				}),
				handler: (request) => ({ body: request.body }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.clean-convert", "POST", "/items");
		const input = { name: "alpha", count: "42", nested: { flag: "true", junk: 1 }, dropped: "extra" };

		await expect(registry.dispatch(resolved, pluginRequest({ body: input }))).resolves.toEqual({
			body: { name: "alpha", count: 42, nested: { flag: true } },
		});
		expect(input).toEqual({ name: "alpha", count: "42", nested: { flag: "true", junk: 1 }, dropped: "extra" });
	});

	test("accepts a fifty-item body and strips unknown keys from every item", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.fifty", [
			{
				method: "POST",
				path: "/items",
				access: "user",
				body: Type.Object({
					items: Type.Array(Type.Object({ id: Type.Number(), label: Type.String() })),
				}),
				handler: (request) => ({ body: request.body }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.fifty", "POST", "/items");
		const input = {
			items: Array.from({ length: 50 }, (_, index) => ({ id: index, label: `item-${index}`, junk: true })),
		};

		await expect(registry.dispatch(resolved, pluginRequest({ body: input }))).resolves.toEqual({
			body: { items: Array.from({ length: 50 }, (_, index) => ({ id: index, label: `item-${index}` })) },
		});
	});

	test("rejects a body missing a required field under a schema without defaults", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.missing-body", [
			{
				method: "POST",
				path: "/items",
				access: "user",
				body: Type.Object({ name: Type.String(), count: Type.Number() }),
				handler: () => ({ body: {} }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.missing-body", "POST", "/items");

		await expect(registry.dispatch(resolved, pluginRequest({ body: { count: 3 } }))).rejects.toMatchObject({
			category: "validation",
			code: "plugin.route_request_invalid",
			params: { part: "body" },
		});
	});
});

describe("plugin ROUTES interpreted body schemas", () => {
	test("applies a nested default from a default-bearing body schema", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.nested-default", [
			{
				method: "POST",
				path: "/items",
				access: "user",
				body: Type.Object({
					name: Type.String(),
					nested: Type.Object({ label: Type.String(), level: Type.Number({ default: 3 }) }),
				}),
				handler: (request) => ({ body: request.body }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.nested-default", "POST", "/items");

		await expect(registry.dispatch(resolved, pluginRequest({ body: { name: "alpha", nested: { label: "x" } } }))).resolves.toEqual({
			body: { name: "alpha", nested: { label: "x", level: 3 } },
		});
	});

	test("accepts a numeric code under a RegExp body schema", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.regexp-body", [
			{
				method: "POST",
				path: "/code",
				access: "user",
				body: Type.Object({ code: Type.RegExp("[0-9]+") }),
				handler: (request) => ({ body: request.body }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.regexp-body", "POST", "/code");

		await expect(registry.dispatch(resolved, pluginRequest({ body: { code: 123 } }))).resolves.toEqual({
			body: { code: 123 },
		});
	});
});

describe("plugin ROUTES response validation", () => {
	test("rejects a handler response that does not match the response schema", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.response", [
			{
				method: "GET",
				path: "/status",
				access: "user",
				response: Type.Object({ ok: Type.Boolean() }),
				handler: () => ({ body: { ok: "yes" } }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.response", "GET", "/status");

		await expect(registry.dispatch(resolved, pluginRequest())).rejects.toMatchObject({
			category: "validation",
			code: "plugin.route_response_schema",
		});
	});

	test("rejects a non-object request against an external-$ref params schema through the interpreted fallback", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.extref", [
			{
				method: "GET",
				path: "/items/:id",
				access: "user",
				params: Type.Object({ id: Type.String(), value: Type.Unsafe<string>(Type.Ref("ExternalThing")) }),
				handler: () => ({ body: {} }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.extref", "GET", "/items/f1");

		await expect(
			registry.dispatch(
				resolved,
				// Runtime guard: params arrive as strings on the wire, but JS callers can still pass anything.
				pluginRequest({ params: JSON.parse('"hi"') }),
			),
		).rejects.toMatchObject({
			category: "validation",
			code: "plugin.route_request_invalid",
			params: { part: "params" },
		});
	});

	test("returns a numeric response body for a RegExp response field unchanged", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.regexp", [
			{
				method: "GET",
				path: "/code",
				access: "user",
				response: Type.Object({ code: Type.RegExp("[0-9]+") }),
				handler: () => ({ body: { code: 123 } }),
			},
		]);

		const resolved = mustResolve(registry, "org.example.regexp", "GET", "/code");

		await expect(registry.dispatch(resolved, pluginRequest())).resolves.toEqual({ body: { code: 123 } });
	});
});

describe("plugin ROUTES public and stream dispatch", () => {
	test("accepts public routes and hands their handlers an anonymous identity", async () => {
		const registry = new PluginRouteRegistry();
		let seen: { isPublic?: boolean | undefined; userId: string; role: string } | undefined;
		registry.register("org.example.public", [
			{
				method: "POST",
				path: "/hook",
				access: "public",
				handler: (request) => {
					seen = { isPublic: request.isPublic, userId: request.user.id, role: request.user.role };

					return { body: {} };
				},
			},
		]);

		const resolved = registry.resolve("org.example.public", "POST", "/hook");
		if (!resolved) throw new Error("Public route was not resolved");
		expect(resolved.route.access).toBe("public");
		await registry.dispatch(resolved, {
			params: {},
			query: {},
			headers: {},
			body: undefined,
			isPublic: false,
			user: { id: "session-user", role: "admin" },
		});

		expect(seen).toEqual({ isPublic: true, userId: "", role: "public" });
	});

	test("forwards a stream instead of validating it against the body schema", async () => {
		const registry = new PluginRouteRegistry();
		registry.register("org.example.stream", [
			{
				method: "GET",
				path: "/events",
				access: "user",
				response: Type.String(),
				handler: () =>
					sse(
						(async function* () {
							yield await Promise.resolve({ token: "first" });
						})(),
					),
			},
		]);

		const resolved = registry.resolve("org.example.stream", "GET", "/events");
		if (!resolved) throw new Error("Stream route was not resolved");
		const response = await registry.dispatch(resolved, {
			params: {},
			query: {},
			headers: {},
			body: undefined,
			isPublic: false,
			user: { id: "user-1", role: "user" },
		});
		if (!(response.stream instanceof ReadableStream)) throw new Error("The handler did not return a readable stream");
		const reader = response.stream.getReader();
		const chunk = await reader.read();

		expect(response.status).toBe(200);
		expect(new TextDecoder().decode(chunk.value)).toBe('data: {"token":"first"}\n\n');
	});
});

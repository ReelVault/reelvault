import { describe, expect, test } from "bun:test";
import { type PluginHttpRoute, sse } from "@reelvault/sdk/plugin";
import { Type } from "@sinclair/typebox";
import { PluginRouteRegistry } from "./plugin.routes";

const objectSchema = Type.Record(Type.String(), Type.Unknown());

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
		const first: PluginHttpRoute = { method: "GET", path: "/first", body: objectSchema, handler: () => ({ body: {} }) };
		const second: PluginHttpRoute = { method: "GET", path: "/second", body: objectSchema, handler: () => ({ body: {} }) };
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

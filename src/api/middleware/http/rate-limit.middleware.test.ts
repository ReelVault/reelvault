import { beforeEach, expect, setSystemTime, test } from "bun:test";

import { Elysia, t } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { CLIENT_IP_HEADER } from "@/utils/http/client-ip.utils";

import { clearRateLimitBuckets, isExemptFromGlobalLimit, rateLimitMiddleware } from "./rate-limit.middleware";

// Budgets are process-wide: every file in one run shares them, so each test starts with an empty limiter.
beforeEach(() => {
	clearRateLimitBuckets();
});

test("rate limit middleware limits a route within a fixed window", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "rate-limit-test", max: 2, windowMs: 60_000 } });

	const first = await app.handle(new Request("http://localhost/limited"));
	const second = await app.handle(new Request("http://localhost/limited"));
	const third = await app.handle(new Request("http://localhost/limited"));

	expect(first.status).toBe(200);
	expect(second.status).toBe(200);
	expect(third.status).toBe(429);
});

test("the route multiplier scales non-auth buckets but leaves the login bucket fixed", async () => {
	systemSettingsStore.setRuntimeValue("network.rateLimit.routeMultiplier", 10);
	try {
		const app = new Elysia()
			.use(domainErrorsMiddleware)
			.use(rateLimitMiddleware)
			.get("/fixed", () => "ok", { rateLimit: { name: "auth-login", max: 2, windowMs: 60_000 } })
			.get("/scaled", () => "ok", { rateLimit: { name: "scaled-route", max: 2, windowMs: 60_000 } });

		const fixedHeaders = { [CLIENT_IP_HEADER]: "203.0.113.60" };
		expect((await app.handle(new Request("http://localhost/fixed", { headers: fixedHeaders }))).status).toBe(200);
		expect((await app.handle(new Request("http://localhost/fixed", { headers: fixedHeaders }))).status).toBe(200);
		expect((await app.handle(new Request("http://localhost/fixed", { headers: fixedHeaders }))).status).toBe(429);

		const scaledHeaders = { [CLIENT_IP_HEADER]: "203.0.113.61" };
		for (let index = 0; index < 3; index += 1) {
			expect((await app.handle(new Request("http://localhost/scaled", { headers: scaledHeaders }))).status).toBe(200);
		}
	} finally {
		systemSettingsStore.clearRuntimeValues();
	}
});

test("per-route rate limit is keyed by identity — different users get separate buckets", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.derive(({ request }) => {
			const userId = request.headers.get("x-user-id");

			return { user: userId ? { id: userId, role: "user" } : null };
		})
		.get("/limited", () => "ok", { rateLimit: { name: "per-user-test", max: 2, windowMs: 60_000 } });

	const headersA = { "x-user-id": "user-a" };
	const headersB = { "x-user-id": "user-b" };

	const a1 = await app.handle(new Request("http://localhost/limited", { headers: headersA }));
	const a2 = await app.handle(new Request("http://localhost/limited", { headers: headersA }));
	const a3 = await app.handle(new Request("http://localhost/limited", { headers: headersA }));

	expect(a1.status).toBe(200);
	expect(a2.status).toBe(200);
	expect(a3.status).toBe(429);

	const b1 = await app.handle(new Request("http://localhost/limited", { headers: headersB }));
	expect(b1.status).toBe(200);
});

test("per-route rate limit falls back to anonymous when no user", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "anon-test", max: 1, windowMs: 60_000 } });

	const first = await app.handle(new Request("http://localhost/limited"));
	const second = await app.handle(new Request("http://localhost/limited"));

	expect(first.status).toBe(200);
	expect(second.status).toBe(429);
});

test("a forged X-Forwarded-For cannot buy a fresh anonymous bucket", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "xff-test", max: 1, windowMs: 60_000 } });

	const first = await app.handle(new Request("http://localhost/limited", { headers: { "x-forwarded-for": "1.1.1.1" } }));
	const second = await app.handle(new Request("http://localhost/limited", { headers: { "x-forwarded-for": "2.2.2.2" } }));

	expect(first.status).toBe(200);
	expect(second.status).toBe(429);
});

test("addresses of one IPv6 /64 share a bucket while another /64 gets its own", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "ipv6-prefix-test", max: 1, windowMs: 60_000 } });
	const from = (ip: string) => app.handle(new Request("http://localhost/limited", { headers: { [CLIENT_IP_HEADER]: ip } }));

	expect((await from("2001:db8:1:2::1")).status).toBe(200);
	expect((await from("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).status).toBe(429);
	expect((await from("2001:db8:1:3::1")).status).toBe(200);
});

test("X-RateLimit headers are set on successful responses", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/v1/limited", () => "ok", { rateLimit: { name: "headers-test", max: 10, windowMs: 60_000 } });

	const res = await app.handle(new Request("http://localhost/v1/limited"));

	// The route's own budget is reported (10), not the global one every request also counts against.
	expect(res.headers.get("X-RateLimit-Limit")).toBe("10");
	expect(res.headers.get("X-RateLimit-Remaining")).toBe("9");
	// A fresh window reports its full length in seconds.
	expect(res.headers.get("X-RateLimit-Reset")).toBe("60");
});

test("X-RateLimit headers are set on 429 rate limited responses", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/limited", () => "ok", { rateLimit: { name: "headers-429-test", max: 1, windowMs: 60_000 } });

	// Pinned clock: the reset value is the full window, independent of how long the test takes.
	setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	try {
		await app.handle(new Request("http://localhost/limited"));
		const limitedRes = await app.handle(new Request("http://localhost/limited"));

		expect(limitedRes.status).toBe(429);
		expect(limitedRes.headers.get("X-RateLimit-Limit")).toBe("1");
		expect(limitedRes.headers.get("X-RateLimit-Remaining")).toBe("0");
		expect(limitedRes.headers.get("X-RateLimit-Reset")).toBe("60");
	} finally {
		setSystemTime();
	}
});

test("global-limit exemptions match the pathname, never the query string", () => {
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/health?fresh=true"))).toBe(true);
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/images/poster.jpg"))).toBe(true);
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/playback-sessions/s1/segments/12"))).toBe(true);

	// Crafted query strings must not buy an exemption.
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/media-files?x=/segments/"))).toBe(false);
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/media-files?x=/v1/images/"))).toBe(false);
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/healthcheck"))).toBe(false);
});

test("page loads and SPA assets outside the API bypass the global limit", () => {
	expect(isExemptFromGlobalLimit(new Request("http://x/"))).toBe(true);
	expect(isExemptFromGlobalLimit(new Request("http://x/dashboard"))).toBe(true);
	expect(isExemptFromGlobalLimit(new Request("http://x/assets/app-123.js"))).toBe(true);
	expect(isExemptFromGlobalLimit(new Request("http://x/setup"))).toBe(true);

	// Only read-only document/asset loads — mutations and API calls stay limited.
	expect(isExemptFromGlobalLimit(new Request("http://x/upload", { method: "POST" }))).toBe(false);
	expect(isExemptFromGlobalLimit(new Request("http://x/v1/libraries"))).toBe(false);
});

test("perParam gives each value of a route parameter its own bucket", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/plugins/:pluginId/run", () => "ok", { rateLimit: { name: "per-param-test", max: 1, windowMs: 60_000, perParam: "pluginId" } });

	const chattyFirst = await app.handle(new Request("http://localhost/plugins/chatty/run"));
	const chattySecond = await app.handle(new Request("http://localhost/plugins/chatty/run"));
	const quiet = await app.handle(new Request("http://localhost/plugins/quiet/run"));

	expect(chattyFirst.status).toBe(200);
	expect(chattySecond.status).toBe(429);
	expect(quiet.status).toBe(200);
});

test("perBody keys a route budget by the submitted account beside the caller identity", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.post("/login", () => "ok", {
			body: t.Object({ email: t.String() }),
			rateLimit: { name: "per-body-test", max: 1, windowMs: 60_000, perBody: "email" },
		});
	const attempt = (email: string) =>
		app.handle(
			new Request("http://localhost/login", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ email }),
			}),
		);

	expect((await attempt("First@Example.com")).status).toBe(200);
	expect((await attempt("first@example.com")).status).toBe(429);
	expect((await attempt("second@example.com")).status).toBe(200);
});

test("distinct invalid parameter ids share one bucket", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(rateLimitMiddleware)
		.get("/plugins/:pluginId/run", () => "ok", {
			rateLimit: { name: "per-param-invalid-test", max: 1, windowMs: 60_000, perParam: "pluginId" },
		});

	const first = await app.handle(new Request("http://localhost/plugins/bad!one/run"));
	const second = await app.handle(new Request("http://localhost/plugins/bad!two/run"));

	expect(first.status).toBe(200);
	expect(second.status).toBe(429);
});

test("ten thousand invalid parameter ids leave a live bucket's remaining count untouched", async () => {
	const originalMaxBuckets = serverConfig.api.rateLimit.maxBuckets;
	serverConfig.api.rateLimit.maxBuckets = 10_000;
	try {
		const app = new Elysia()
			.use(domainErrorsMiddleware)
			.use(rateLimitMiddleware)
			.get("/plugins/:pluginId/run", () => "ok", {
				rateLimit: { name: "per-param-crowding-test", max: 20_000, windowMs: 60_000, perParam: "pluginId" },
			});

		const first = await app.handle(new Request("http://localhost/plugins/chatty/run"));
		expect(first.headers.get("X-RateLimit-Remaining")).toBe("19999");

		// Unsafe ids must share one bucket. If each minted its own key, the cap
		// would evict the oldest live bucket long before the loop ends.
		for (let index = 0; index < 10_000; index++) {
			await app.handle(new Request(`http://localhost/plugins/bad!${index}/run`));
		}

		const second = await app.handle(new Request("http://localhost/plugins/chatty/run"));
		expect(second.status).toBe(200);
		expect(second.headers.get("X-RateLimit-Remaining")).toBe("19998");
	} finally {
		serverConfig.api.rateLimit.maxBuckets = originalMaxBuckets;
	}
});

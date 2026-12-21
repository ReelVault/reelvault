import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { env } from "@/config/env.config";
import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { currentLogLevel, setLogLevel } from "@/utils/logging/logger.utils";

import { hostAllowListMiddleware } from "./host-allow-list.middleware";

const app = new Elysia()
	.use(domainErrorsMiddleware)
	.use(hostAllowListMiddleware)
	.get("/probe", () => ({ answered: true }));

const originalPublicUrl = env.APP_PUBLIC_URL;

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	env.APP_PUBLIC_URL = originalPublicUrl;
});

function probe(host: string): Promise<Response> {
	return app.handle(new Request("http://localhost:3030/probe", { headers: { host } }));
}

function refusalLines(chunks: string[]): string[] {
	return chunks
		.join("")
		.split("\n")
		.filter((candidate) => candidate.includes('"msg":"Request host is not allowed"'));
}

describe("host allow-list", () => {
	test("answers every Host when no host names are configured", async () => {
		const response = await probe("evil.example.org:3030");

		expect(response.status).toBe(200);
	});

	test.each(["nas.lan:3030", "NAS.LAN", "localhost:3030", "127.0.0.1:3030", "192.168.1.20:3030", "[::1]:3030", "[fd00::5]:3030"])(
		"answers the listed, loopback and IP-literal host %s",
		async (host) => {
			systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

			const response = await probe(host);

			expect(response.status).toBe(200);
		},
	);

	test("refuses a host name that is not listed, with 421 and the stable code", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

		const response = await probe("evil.example.org:3030");

		expect(response.status).toBe(421);
		expect(await response.json()).toMatchObject({ statusCode: 421, code: "network.host_not_allowed" });
	});

	test("warns once per window for refused hosts and keeps the cast-link path redacted", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);
		const previousLevel = currentLogLevel();
		setLogLevel("info");
		// One window after any refusal an earlier test logged at the real time.
		const windowMs = serverConfig.api.rateLimit.cleanupWindowMs;
		const refusedAt = Date.now() + windowMs;
		setSystemTime(new Date(refusedAt));
		const chunks: string[] = [];
		const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			chunks.push(chunk.toString());

			return true;
		});
		try {
			const response = await app.handle(
				new Request("http://localhost:3030/v1/playback-sessions/session-1/cast/secret-cast-link/playlist", {
					headers: { host: "evil.example.org:3030" },
				}),
			);

			expect(response.status).toBe(421);
			for (let index = 0; index < 999; index++) {
				await probe("evil.example.org:3030");
			}
			expect(refusalLines(chunks)).toHaveLength(1);

			setSystemTime(new Date(refusedAt + windowMs + 1));
			await probe("evil.example.org:3030");
		} finally {
			stdout.mockRestore();
			setLogLevel(previousLevel);
			setSystemTime();
		}

		const lines = refusalLines(chunks);
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
			msg: "Request host is not allowed",
			host: "evil.example.org:3030",
			path: "/v1/playback-sessions/session-1/cast/:link/playlist",
			method: "GET",
			status: 421,
			code: "network.host_not_allowed",
		});
		expect(chunks.join("")).not.toContain("secret-cast-link");
	});

	test("refuses a listed name used as a prefix of a longer host name", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

		const response = await probe("nas.lan.evil.example.org");

		expect(response.status).toBe(421);
	});

	test("answers the host of APP_PUBLIC_URL without listing it", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);
		env.APP_PUBLIC_URL = "https://reelvault.example.org";

		expect((await probe("reelvault.example.org")).status).toBe(200);
		expect((await probe("other.example.org")).status).toBe(421);
	});

	test("answers the host of APP_PUBLIC_URL with a port and in upper case", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);
		env.APP_PUBLIC_URL = "https://reelvault.example.org:8443";

		expect((await probe("REELVAULT.EXAMPLE.ORG:8443")).status).toBe(200);
		expect((await probe("reelvault.example.org.")).status).toBe(421);
	});
});

describe("host allow-list decision matrix", () => {
	// Decision matrix, golden-captured from the previous URL-based check: every row keeps its
	// allow/refuse outcome, except `a@nas.lan` and `nas.lan/evil`, which the URL parser used to
	// read a listed name out of userinfo/path and the scan now refuses, and scheme entries,
	// which read as their URL host, matching the normalized set shared with origin trust.
	test.each<[string, number]>([
		["nas.lan", 200],
		["nas.lan:3030", 200],
		["NAS.LAN", 200],
		["NAS.LAN:3030", 200],
		["nas.lan:", 200],
		["nas.lan:65535", 200],
		["nas.lan:00080", 200],
		["NAS.LAN:65536", 421],
		["nas.lan.", 421],
		["LOCALHOST", 200],
		["127.0.0.1:3030", 200],
		["192.168.1.20:3030", 200],
		["8.8.8.8", 200],
		["[::1]:3000", 200],
		["[::1]", 200],
		["sub.nas.lan", 421],
		["evil.example.org", 421],
		["", 421],
		["a b", 421],
		["a/b", 421],
		["a@b", 421],
		["a@nas.lan", 421],
		["nas.lan/evil", 421],
		["nas.lan#evil", 421],
		["nas.lan?evil", 421],
		[String.raw`nas.lan\evil`, 421],
		["na\ts.lan", 421],
		["na[s].lan", 421],
		["nas.lan]", 421],
		["[nas.lan", 421],
		["nas.lan:#80", 421],
		["nas.lan:abc", 421],
		["nas.lan:99999", 421],
		["::1", 421],
		["[::1", 421],
	])("answers host %s with the captured decision %s when nas.lan is listed", async (host, status) => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["nas.lan"]);

		expect((await probe(host)).status).toBe(status);
	});

	test("refuses every name when the configured names normalize to nothing", async () => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", ["a b"]);

		expect((await probe("evil.example.org")).status).toBe(421);
		expect((await probe("nas.lan")).status).toBe(421);
	});

	test.each<[string, string, number]>([
		["nas.lan:3030", "nas.lan", 200],
		["NAS.LAN", "nas.lan", 200],
		["nas.lan/", "nas.lan", 200],
		["https://nas.lan", "nas.lan", 200],
		["https://nas.lan:8443/", "nas.lan", 200],
		["http://nas.lan/path", "nas.lan", 200],
		["nas.lan.", "nas.lan.", 200],
		["*.lan", "*.lan", 200],
		["*.lan", "nas.lan", 421],
		["*.nas.lan", "x.nas.lan", 421],
	])("answers host for configured entry %s with the captured decision", async (entry, host, status) => {
		systemSettingsStore.setRuntimeValue("network.allowedHosts", [entry]);

		expect((await probe(host)).status).toBe(status);
	});

	test("answers garbage hosts when no host names are configured", async () => {
		expect((await probe("a b")).status).toBe(200);
		expect((await probe("a@b")).status).toBe(200);
		expect((await probe("")).status).toBe(200);
	});
});

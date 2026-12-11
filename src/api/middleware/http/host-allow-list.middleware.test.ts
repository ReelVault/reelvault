import { afterEach, describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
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
});

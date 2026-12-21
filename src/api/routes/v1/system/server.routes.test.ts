import { afterEach, expect, test } from "bun:test";

import { Elysia } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemSettingsStore } from "@/config/system-settings.store";
import { healthService } from "@/services/server/health.service";

import { stubMethod } from "../../../../../tests/helpers/method-stub.helper";
import { serverRoutes } from "./server.routes";

const app = new Elysia().use(domainErrorsMiddleware).use(serverRoutes);

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("capabilities are public and report the live trickplay, downloads and cast settings", async () => {
	const defaults = await app.handle(new Request("http://localhost/server/capabilities"));

	expect(defaults.status).toBe(200);
	// Discovery is off here: this suite never starts the discovery listener.
	expect(await defaults.json()).toEqual({ trickplay: true, downloads: true, cast: false, discovery: false });

	systemSettingsStore.setParsedRuntimeValue("trickplay.enabled", false);
	systemSettingsStore.setParsedRuntimeValue("downloads.enabled", false);
	systemSettingsStore.setParsedRuntimeValue("cast.enabled", true);

	const updated = await app.handle(new Request("http://localhost/server/capabilities"));

	expect(await updated.json()).toEqual({ trickplay: false, downloads: false, cast: true, discovery: false });
});

test("the server core is frozen and capabilities join it only on include", async () => {
	const stub = stubMethod(healthService, "check", () => Promise.resolve({ status: "ok" }));
	try {
		const core = await (await app.handle(new Request("http://localhost/server"))).json();
		const included = await (await app.handle(new Request("http://localhost/server?include=capabilities"))).json();

		expect(Object.keys(core).toSorted()).toEqual(["apiContractVersion", "minWebVersion", "status", "version"]);
		// The current contract is the SDK's 1.7.0 literal, even though the server package is still 1.6.1 pre-release.
		expect(core.apiContractVersion).toBe("1.7.0");
		// Compat serves 1.6 pages, so the server demands nothing newer than the 1.6 contract.
		expect(core.minWebVersion).toBe("1.6.0");
		expect(included.capabilities).toEqual({ trickplay: true, downloads: true, cast: false, discovery: false });
	} finally {
		stub.restore();
	}
});

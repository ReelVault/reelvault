import { afterEach, expect, test } from "bun:test";

import type { PluginServiceDescriptor } from "@reelvault/sdk/plugin";

import { pluginAuthProviderBus, type RegisteredAuthProvider } from "@/system/extensions/plugin.auth-providers";
import { pluginServicesBus } from "@/system/extensions/plugin.services";

import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import type { RuntimeContributions } from "./manifest/plugin-contributions.validator";
import { toLifecycleError, withSharedContributions } from "./plugin-loader.utils";

const PLUGIN_ID = "org.example.contributions";
const EMPTY: RuntimeContributions = { routes: [], events: [], jobs: [], operations: [], providers: [], services: [] };
const stubs: MethodStub[] = [];

function stubBusLists(authProviders: RegisteredAuthProvider[] = [], services: PluginServiceDescriptor[] = []): void {
	stubs.push(stubMethod(pluginAuthProviderBus, "list", () => authProviders));
	stubs.push(stubMethod(pluginServicesBus, "list", () => services));
}

function listCalls(): number[] {
	return stubs.map((stub) => stub.calls.length);
}

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

test("gives an exotic lifecycle throw a stable failure code and keeps its cause", () => {
	const cause = { reason: "plugin rejected" };
	const error = toLifecycleError(cause);

	expect(error).toMatchObject({
		name: "DomainError",
		category: "internal",
		code: "plugin.lifecycle_failed",
		cause,
	});
});

test("keeps a thrown Error unchanged so its own code survives the lifecycle boundary", () => {
	const original = new Error("plugin hook failed");

	expect(toLifecycleError(original)).toBe(original);
});

test("does not list shared contributions for a manifest without contributes", () => {
	stubBusLists();

	expect(withSharedContributions({ id: PLUGIN_ID }, EMPTY)).toEqual(EMPTY);
	expect(listCalls()).toEqual([0, 0]);
});

test("does not list a shared contribution kind the manifest does not declare", () => {
	stubBusLists();

	withSharedContributions({ id: PLUGIN_ID, contributes: { routes: [] } }, EMPTY);
	expect(listCalls()).toEqual([0, 0]);
});

test("merges the declared auth providers and services into the runtime contributions", () => {
	stubBusLists(
		[{ pluginId: PLUGIN_ID, id: "sso", displayName: "SSO", methods: [] }],
		[{ id: "example.catalog", version: "1.0.0", pluginId: PLUGIN_ID }],
	);

	const runtime = withSharedContributions(
		{
			id: PLUGIN_ID,
			contributes: { providers: [{ id: "sso", kind: "auth" }], services: [{ id: "example.catalog", version: "1.0.0" }] },
		},
		EMPTY,
	);

	expect(runtime).toEqual({
		...EMPTY,
		providers: [{ id: "sso", kind: "auth" }],
		services: [{ id: "example.catalog", version: "1.0.0" }],
	});
	expect(listCalls()).toEqual([1, 1]);
});

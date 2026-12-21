import { afterEach, describe, expect, it } from "bun:test";

import { assertActiveStreamAccess } from "@/modules/streaming/sessions/stream-access.guard";
import { pluginAccessBus } from "@/system/extensions/plugin.access";

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
});

/** Lets every profile through the core policy, so only the plugin decides. */
const unrestricted = () => Promise.resolve({ blockPlayback: false, blockDownloads: false, allowedRatings: null, includeUnrated: true });

function guard(resource: "stream" | "download" | "subtitle") {
	return assertActiveStreamAccess({
		userId: "user-1",
		profileId: "profile-1",
		mediaFileId: "file-1",
		resource,
		resolvePolicy: unrestricted,
	});
}

describe("plugin access policies on media access", () => {
	it("asks the plugin for each resource with the action the SDK pairs it with", async () => {
		const seen: Array<{ resource: string; action: string }> = [];
		unsubscribers.push(
			pluginAccessBus.register("access-plugin", {
				id: "recorder",
				beforeAccess: (context) => {
					seen.push({ resource: context.resource, action: context.action });

					return undefined;
				},
			}),
		);

		await guard("stream");
		await guard("download");
		await guard("subtitle");

		expect(seen).toEqual([
			{ resource: "stream", action: "play" },
			{ resource: "download", action: "download" },
			{ resource: "subtitle", action: "read" },
		]);
	});

	it("refuses a download the plugin denies with a catalogued code", async () => {
		unsubscribers.push(
			pluginAccessBus.register("access-plugin", {
				id: "download-quota",
				beforeAccess: (context) =>
					context.resource === "download" && context.action === "download"
						? { allowed: false, code: "downloads.quota_exceeded", message: "Download quota is used up" }
						: undefined,
			}),
		);

		await expect(guard("download")).rejects.toMatchObject({ category: "forbidden", code: "downloads.quota_exceeded" });
	});

	it("reports a plugin-authored denial code as the generic plugin denial", async () => {
		unsubscribers.push(
			pluginAccessBus.register("access-plugin", {
				id: "download-quota",
				beforeAccess: () => ({ allowed: false, code: "download.quota_exhausted", message: "Download quota is used up" }),
			}),
		);

		// A plugin code is not in the server's catalogue: it never becomes the response code.
		await expect(guard("download")).rejects.toMatchObject({ category: "forbidden", code: "stream.plugin_denied" });
	});
});

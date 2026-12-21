import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { pluginAccessBus } from "@/system/extensions/plugin.access";

import { assertActiveStreamAccess, assertActiveStreamAccessMany, resolveSessionAccess } from "./stream-access.guard";

describe("stream access guard", () => {
	const allowed = () => Promise.resolve({ blockPlayback: false, blockDownloads: false, allowedRatings: null, includeUnrated: true });

	test("requires a valid session and active profile before checking the media", async () => {
		const check = async () => null;
		await expect(assertActiveStreamAccess({ mediaFileId: "file", check })).rejects.toMatchObject({
			category: "unauthorized",
			code: "stream.session_expired",
		});
		await expect(assertActiveStreamAccess({ userId: "user", mediaFileId: "file", check })).rejects.toMatchObject({
			code: "auth.profile_required",
			category: "unauthorized",
		});
	});

	test("passes download and subtitle resource kinds to the plugin policy", async () => {
		const resources: string[] = [];
		const check = (input: { resource: string }) => {
			resources.push(input.resource);

			return Promise.resolve(null);
		};

		await assertActiveStreamAccess({
			userId: "user",
			profileId: "profile",
			mediaFileId: "file",
			resource: "download",
			check,
			resolvePolicy: allowed,
		});
		await assertActiveStreamAccess({
			userId: "user",
			profileId: "profile",
			mediaFileId: "file",
			resource: "subtitle",
			check,
			resolvePolicy: allowed,
		});

		expect(resources).toEqual(["download", "subtitle"]);
	});

	test("surfaces a policy denial as forbidden with the policy's catalogued code", async () => {
		// The denial depends on the profile the guard forwards, so this also proves the identity reaches the policy.
		await expect(
			assertActiveStreamAccess({
				userId: "user",
				profileId: "profile",
				mediaFileId: "file",
				resolvePolicy: allowed,
				check: (input) =>
					Promise.resolve(
						input.profileId === "profile" ? { code: "profile.playback_blocked", message: "Not available in your region" } : null,
					),
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "profile.playback_blocked" });
	});

	test("reports a plugin-authored denial code as the generic plugin denial", async () => {
		// Plugin codes are not in the server's catalogue, so they must never become the response code.
		await expect(
			assertActiveStreamAccess({
				userId: "user",
				profileId: "profile",
				mediaFileId: "file",
				resolvePolicy: allowed,
				check: () => Promise.resolve({ code: "stream.region_blocked", message: "Not available in your region" }),
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "stream.plugin_denied" });
	});
});

describe("stream access profile policy", () => {
	const blocked = () => Promise.resolve({ blockPlayback: true, blockDownloads: false, allowedRatings: null, includeUnrated: true });
	const allowed = () => Promise.resolve({ blockPlayback: false, blockDownloads: false, allowedRatings: null, includeUnrated: true });

	test("refuses stream, download and subtitle access when playback is blocked", async () => {
		for (const resource of ["stream", "download", "subtitle"] as const) {
			await expect(
				assertActiveStreamAccess({
					userId: "user",
					profileId: "blocked-profile",
					mediaFileId: "file",
					resource,
					resolvePolicy: blocked,
					// The core check runs first; reaching the plugin would surface this instead.
					check: () => Promise.reject(new Error("plugin policy must not run")),
				}),
			).rejects.toMatchObject({ category: "forbidden", code: "profile.playback_blocked" });
		}
	});

	test("a download block refuses downloads but still lets the profile stream", async () => {
		const noDownloads = () => Promise.resolve({ blockPlayback: false, blockDownloads: true, allowedRatings: null, includeUnrated: true });
		const base = {
			userId: "user",
			profileId: "no-downloads",
			mediaFileId: "file",
			resolvePolicy: noDownloads,
			check: () => Promise.resolve(null),
		};

		await expect(assertActiveStreamAccess({ ...base, resource: "download" })).rejects.toMatchObject({
			category: "forbidden",
			code: "profile.downloads_blocked",
		});
		await expect(assertActiveStreamAccess({ ...base, resource: "stream" })).resolves.toBeUndefined();
	});

	test("allows access when playback is not blocked", async () => {
		await expect(
			assertActiveStreamAccess({
				userId: "user",
				profileId: "open-profile",
				mediaFileId: "file",
				resolvePolicy: allowed,
				check: () => Promise.resolve(null),
			}),
		).resolves.toBeUndefined();
	});

	test("leaves the decision to the plugin policy when playback is not blocked", async () => {
		await expect(
			assertActiveStreamAccess({
				userId: "user",
				profileId: "open-profile",
				mediaFileId: "file",
				resolvePolicy: allowed,
				check: () => Promise.resolve({ code: "stream.region_blocked", message: "Not available in your region" }),
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "stream.plugin_denied" });
	});
});

describe("assertActiveStreamAccessMany plugin policy", () => {
	const allowed = () => Promise.resolve({ blockPlayback: false, blockDownloads: false, allowedRatings: null, includeUnrated: true });
	const PLUGIN_ID = "org.example.stream-access";

	afterEach(() => {
		pluginAccessBus.offPlugin(PLUGIN_ID);
	});

	test("allows every file without running the plugin bus when no policy is registered", async () => {
		// The bus must not run at all: skipping the per-file loop is the invariant.
		const check = spyOn(pluginAccessBus, "check").mockImplementation(() => {
			throw new Error("plugin bus ran without a policy");
		});
		const realHasPolicies = pluginAccessBus.hasPolicies.bind(pluginAccessBus);
		const hasPolicies = spyOn(pluginAccessBus, "hasPolicies").mockImplementation(() => realHasPolicies());
		try {
			await expect(
				assertActiveStreamAccessMany({
					userId: "user",
					profileId: "profile",
					mediaFileIds: ["file-1", "file-2", "file-3"],
					resolvePolicy: allowed,
				}),
			).resolves.toBeUndefined();

			expect(check).not.toHaveBeenCalled();
			// One gate for the whole batch, not one per file: the loop never started.
			expect(hasPolicies).toHaveBeenCalledTimes(1);
		} finally {
			check.mockRestore();
			hasPolicies.mockRestore();
		}
	});

	test("allows a file without running the plugin bus when no policy is registered", async () => {
		// The bus must not run at all: skipping the context build is the invariant.
		const check = spyOn(pluginAccessBus, "check").mockImplementation(() => {
			throw new Error("plugin bus ran without a policy");
		});
		try {
			await expect(
				assertActiveStreamAccess({ userId: "user", profileId: "profile", mediaFileId: "file-1", resolvePolicy: allowed }),
			).resolves.toBeUndefined();

			expect(check).not.toHaveBeenCalled();
		} finally {
			check.mockRestore();
		}
	});

	test("refuses the denied file when a registered policy denies it", async () => {
		const seen: string[] = [];
		pluginAccessBus.register(PLUGIN_ID, {
			id: "region-gate",
			beforeAccess: (context) => {
				seen.push(context.mediaFileId ?? "");
				return context.mediaFileId === "file-2"
					? { allowed: false, code: "stream.region_blocked", message: "Not available in your region" }
					: undefined;
			},
		});

		await expect(
			assertActiveStreamAccessMany({
				userId: "user",
				profileId: "profile",
				mediaFileIds: ["file-1", "file-2", "file-1"],
				resolvePolicy: allowed,
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "stream.plugin_denied" });
		expect(seen).toEqual(["file-1", "file-2"]);
	});

	test("still runs an injected checker for every distinct file when no policy is registered", async () => {
		const seen: string[] = [];

		await expect(
			assertActiveStreamAccessMany({
				userId: "user",
				profileId: "profile",
				mediaFileIds: ["file-1", "file-2", "file-1"],
				resolvePolicy: allowed,
				check: (input) => {
					seen.push(input.mediaFileId);
					return Promise.resolve(
						input.mediaFileId === "file-2" ? { code: "stream.region_blocked", message: "Not available in your region" } : null,
					);
				},
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "stream.plugin_denied" });
		expect(seen).toEqual(["file-1", "file-2"]);
	});

	test("refuses a file when a policy registers while the profile policy resolves", async () => {
		const seen: string[] = [];
		const resolvePolicy = () => {
			pluginAccessBus.register(PLUGIN_ID, {
				id: "late-gate",
				beforeAccess: (context) => {
					seen.push(context.mediaFileId ?? "");
					return context.mediaFileId === "file-2"
						? { allowed: false, code: "stream.region_blocked", message: "Not available in your region" }
						: undefined;
				},
			});
			return allowed();
		};

		await expect(
			assertActiveStreamAccessMany({ userId: "user", profileId: "profile", mediaFileIds: ["file-1", "file-2"], resolvePolicy }),
		).rejects.toMatchObject({ category: "forbidden", code: "stream.plugin_denied" });
		expect(seen).toEqual(["file-1", "file-2"]);
	});

	test("allows an empty file list without asking the checker", async () => {
		await expect(
			assertActiveStreamAccessMany({
				mediaFileIds: [],
				resolvePolicy: allowed,
				check: () => Promise.resolve({ code: "stream.region_blocked", message: "Not available in your region" }),
			}),
		).resolves.toBeUndefined();
	});
});

describe("resolveSessionAccess", () => {
	const live = { mediaFileId: "file", profileId: "profile" };

	test("returns the live session access", () => {
		expect(
			resolveSessionAccess(
				"s1",
				() => live,
				() => undefined,
			),
		).toEqual(live);
	});

	test("treats a non-admin terminated session as not found (it must not look alive)", () => {
		expect(() =>
			resolveSessionAccess(
				"s1",
				() => undefined,
				() => ({ reason: "inactivity-timeout" }),
			),
		).toThrow(expect.objectContaining({ category: "not_found", code: "stream.session_not_found" }));
	});

	test("treats an admin-terminated session as forbidden with a distinct code", () => {
		expect(() =>
			resolveSessionAccess(
				"s1",
				() => undefined,
				() => ({ reason: "admin-stop" }),
			),
		).toThrow(expect.objectContaining({ category: "forbidden", code: "stream.session_terminated" }));
	});
});

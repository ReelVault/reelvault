import { describe, expect, test } from "bun:test";
import { assertActiveStreamAccess, resolveSessionAccess } from "./stream-access.guard";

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

	test("surfaces a policy denial as forbidden with the policy's own code", async () => {
		// The denial depends on the profile the guard forwards, so this also proves the identity reaches the policy.
		await expect(
			assertActiveStreamAccess({
				userId: "user",
				profileId: "profile",
				mediaFileId: "file",
				resolvePolicy: allowed,
				check: (input) =>
					Promise.resolve(
						input.profileId === "profile" ? { code: "stream.region_blocked", message: "Not available in your region" } : null,
					),
			}),
		).rejects.toMatchObject({ category: "forbidden", code: "stream.region_blocked" });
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
		).rejects.toMatchObject({ category: "forbidden", code: "stream.region_blocked" });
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

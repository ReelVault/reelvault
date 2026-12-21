import { describe, expect, test } from "bun:test";

import { sessionsRepository } from "@/repositories/auth/sessions.repository";

import { pushDeviceSeed, pushDeviceSeedForSession } from "../../../tests/helpers/push-devices.fixture";
import { insertPushDevices, insertSessions, insertUsers, selectPushDevices } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pushDevicesRepository } from "./push-devices.repository";

const { client } = useTestDatabase();

/** The sweep runs at NOW. Devices last seen before SEEN_SINCE (90 days earlier) are stale. */
const NOW = new Date("2026-12-04T10:00:00.000Z");
const SEEN_SINCE = new Date("2026-09-05T10:00:00.000Z");
const RECENT = new Date("2026-12-01T10:00:00.000Z");
const OLD = new Date("2026-08-01T10:00:00.000Z");

/** `user-live` has a session that outlasts NOW, `user-expired` one that ended before it, and `user-none` has no session. */
async function seedAccounts(): Promise<void> {
	await insertUsers(client(), [
		{ id: "user-live", name: "Live", email: "live@example.com", emailVerified: true },
		{ id: "user-expired", name: "Expired", email: "expired@example.com", emailVerified: true },
		{ id: "user-none", name: "None", email: "none@example.com", emailVerified: true },
	]);
	await insertSessions(client(), [
		{ id: "session-live", userId: "user-live", token: "token-live", expiresAt: new Date("2026-12-20T10:00:00.000Z") },
		{ id: "session-expired", userId: "user-expired", token: "token-expired", expiresAt: new Date("2026-12-01T10:00:00.000Z") },
	]);
}

describe("push device session binding", () => {
	test("deleting a session cascades to its bound device and leaves a legacy device without a session", async () => {
		await seedAccounts();
		await insertPushDevices(client(), [
			pushDeviceSeedForSession("device-bound", "user-live", "ExponentPushToken[bound]", "session-live"),
			pushDeviceSeed("device-legacy", "user-live", "ExponentPushToken[legacy]"),
		]);

		expect(await sessionsRepository.deleteForUser({ userId: "user-live", sessionId: "session-live" })).toBe(true);

		expect((await selectPushDevices(client())).map((row) => row.id)).toEqual(["device-legacy"]);
	});
});

describe("pushDevicesRepository.deleteStale", () => {
	test("removes a phone not registered since the cutoff even when its account has a live session", async () => {
		await seedAccounts();
		await insertPushDevices(client(), { ...pushDeviceSeed("device-old", "user-live", "ExponentPushToken[device-old]"), lastSeenAt: OLD });

		expect(await pushDevicesRepository.deleteStale({ seenBefore: SEEN_SINCE, now: NOW })).toBe(1);

		expect(await selectPushDevices(client())).toEqual([]);
	});

	test("removes a phone whose account has no live session, even when it registered recently", async () => {
		await seedAccounts();
		await insertPushDevices(client(), [
			{ ...pushDeviceSeed("device-expired", "user-expired", "ExponentPushToken[device-expired]"), lastSeenAt: RECENT },
			{ ...pushDeviceSeed("device-none", "user-none", "ExponentPushToken[device-none]"), lastSeenAt: RECENT },
		]);

		expect(await pushDevicesRepository.deleteStale({ seenBefore: SEEN_SINCE, now: NOW })).toBe(2);

		expect(await selectPushDevices(client())).toEqual([]);
	});

	test("keeps a phone whose account has a live session and that registered after the cutoff", async () => {
		await seedAccounts();
		await insertPushDevices(client(), {
			...pushDeviceSeed("device-live", "user-live", "ExponentPushToken[device-live]"),
			lastSeenAt: RECENT,
		});

		expect(await pushDevicesRepository.deleteStale({ seenBefore: SEEN_SINCE, now: NOW })).toBe(0);

		expect((await selectPushDevices(client())).map((row) => row.id)).toEqual(["device-live"]);
	});
});

/** Seeds one account with devices carrying the given failure counts, in row order. */
async function seedDevices(specs: ReadonlyArray<readonly [string, number]>): Promise<void> {
	await insertUsers(client(), [{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true }]);
	await insertPushDevices(
		client(),
		specs.map(([id, failureCount]) => pushDeviceSeed(id, "user-1", `ExponentPushToken[${id}]`, null, failureCount)),
	);
}

async function failureCountsById(): Promise<Array<readonly [string, number]>> {
	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));

	return rows.map((row) => [row.id, row.failureCount] as const);
}

describe("pushDevicesRepository.clearFailures", () => {
	test("resets the listed devices and leaves every other device unchanged", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 0],
			["device-c", 2],
			["device-d", 2],
		]);

		await pushDevicesRepository.clearFailures(["device-a", "device-b", "device-c"]);

		expect(await failureCountsById()).toEqual([
			["device-a", 0],
			["device-b", 0],
			["device-c", 0],
			["device-d", 2],
		]);
	});

	test("clears a device listed twice and ignores a device that no longer exists", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 2],
		]);

		await pushDevicesRepository.clearFailures(["device-a", "device-a", "device-ghost"]);

		expect(await failureCountsById()).toEqual([
			["device-a", 0],
			["device-b", 2],
		]);
	});

	test("changes nothing for an empty device list", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 2],
		]);

		await pushDevicesRepository.clearFailures([]);

		expect(await failureCountsById()).toEqual([
			["device-a", 3],
			["device-b", 2],
		]);
	});
});

describe("pushDevicesRepository.recordFailures", () => {
	test("adds each device its own failure count and stamps the shared instant", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 0],
			["device-c", 2],
		]);

		const updated = await pushDevicesRepository.recordFailures(
			new Map([
				["device-a", 2],
				["device-b", 1],
				["device-ghost", 1],
			]),
			NOW,
		);

		expect(updated.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual([
			{ id: "device-a", failureCount: 5 },
			{ id: "device-b", failureCount: 1 },
		]);
		const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
		expect(rows.map((row) => [row.id, row.failureCount, row.lastFailureAt ? new Date(row.lastFailureAt).toISOString() : null])).toEqual([
			["device-a", 5, "2026-12-04T10:00:00.000Z"],
			["device-b", 1, "2026-12-04T10:00:00.000Z"],
			["device-c", 2, null],
		]);
	});

	test("changes nothing for an empty failure map", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 2],
		]);

		expect(await pushDevicesRepository.recordFailures(new Map(), NOW)).toEqual([]);

		expect(await failureCountsById()).toEqual([
			["device-a", 3],
			["device-b", 2],
		]);
	});
});

describe("pushDevicesRepository.deleteByIds", () => {
	test("removes the listed devices and leaves every other device registered", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 0],
			["device-c", 2],
		]);

		await pushDevicesRepository.deleteByIds(["device-a", "device-c", "device-a", "device-ghost"]);

		expect(await failureCountsById()).toEqual([["device-b", 0]]);
	});

	test("removes nothing for an empty device list", async () => {
		await seedDevices([
			["device-a", 3],
			["device-b", 2],
		]);

		await pushDevicesRepository.deleteByIds([]);

		expect(await failureCountsById()).toEqual([
			["device-a", 3],
			["device-b", 2],
		]);
	});
});

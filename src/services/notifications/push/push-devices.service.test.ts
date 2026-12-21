import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { seedTwoAccounts } from "../../../../tests/helpers/accounts.fixture";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import { insertPushDevices, insertSessions, selectPushDevices, type TestClient } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { pushDevicesService } from "./push-devices.service";

const { client } = useTestDatabase();

/** Ten devices of one account, the most one account may hold. */
function seedFullAccount(db: TestClient): Promise<void> {
	return insertPushDevices(
		db,
		Array.from({ length: 10 }, (_, index) => pushDeviceSeed(`device-${index}`, "user-1", `ExponentPushToken[seed-${index}]`, "profile-1")),
	);
}

beforeEach(async () => {
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
	await seedTwoAccounts(client());
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	setSystemTime();
});

test("re-registering a token refreshes the time the device was last seen", async () => {
	setSystemTime(new Date("2026-12-04T10:00:00.000Z"));
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]"));

	await pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "android" });

	expect((await selectPushDevices(client())).map((row) => row.lastSeenAt)).toEqual([new Date("2026-12-04T10:00:00.000Z")]);
});

test("binds a registered device to the sign-in session that registered it and moves it on re-registration", async () => {
	const expiresAt = new Date(Date.now() + 60_000);
	await insertSessions(client(), [
		{ id: "session-a", userId: "user-1", token: "token-a", expiresAt },
		{ id: "session-b", userId: "user-1", token: "token-b", expiresAt },
	]);

	await pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "android" }, "session-a");
	expect((await selectPushDevices(client())).map((row) => row.sessionId)).toEqual(["session-a"]);

	await pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "android" }, "session-b");
	expect((await selectPushDevices(client())).map((row) => row.sessionId)).toEqual(["session-b"]);
});

test("registers a new token for the caller and lists the device without its token", async () => {
	const registration = await pushDevicesService.register("user-1", {
		token: "ExponentPushToken[device-a]",
		platform: "android",
		profileId: "profile-1",
	});

	expect(registration).toMatchObject({ created: true, device: { platform: "android", profileId: "profile-1" } });
	const list = await pushDevicesService.list("user-1");
	expect(list.data).toHaveLength(1);
	expect(list.data[0]).toMatchObject({ platform: "android", profileId: "profile-1" });
	expect(list.data[0]).not.toHaveProperty("token");
});

test("registering a token the caller already holds updates that device in place", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));

	const registration = await pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "ios" });

	expect(registration).toMatchObject({ created: false, device: { id: "device-a", platform: "ios" } });
	expect((await selectPushDevices(client())).map((row) => row.id)).toEqual(["device-a"]);
});

test("refuses a token another account holds and leaves both accounts unchanged", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-2", "ExponentPushToken[device-a]"));

	await expect(pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "android" })).rejects.toMatchObject({
		category: "conflict",
		code: "conflict",
	});
	expect((await selectPushDevices(client())).map((row) => row.userId)).toEqual(["user-2"]);
	expect((await pushDevicesService.list("user-2")).data.map((device) => device.id)).toEqual(["device-a"]);
	expect((await pushDevicesService.list("user-1")).data).toEqual([]);
});

test("refuses a registration for a profile the caller does not own", async () => {
	await expect(
		pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "android", profileId: "profile-2" }),
	).rejects.toMatchObject({ category: "forbidden", code: "profile.not_owned" });
	expect(await selectPushDevices(client())).toEqual([]);
});

test("refuses a registration while push notifications are off, which is the default", async () => {
	systemSettingsStore.clearRuntimeValues();

	await expect(pushDevicesService.register("user-1", { token: "ExponentPushToken[device-a]", platform: "android" })).rejects.toMatchObject({
		category: "forbidden",
		code: "notifications.push_disabled",
	});
	expect(await selectPushDevices(client())).toEqual([]);
});

test("refuses an eleventh device for one account and stores nothing", async () => {
	await seedFullAccount(client());

	await expect(
		pushDevicesService.register("user-1", { token: "ExponentPushToken[device-new]", platform: "android" }),
	).rejects.toMatchObject({
		category: "conflict",
		code: "notifications.push_device_limit",
	});
	expect(await selectPushDevices(client())).toHaveLength(10);
});

test("an account at the device limit still re-registers one of its own devices", async () => {
	await seedFullAccount(client());

	const registration = await pushDevicesService.register("user-1", { token: "ExponentPushToken[seed-3]", platform: "android" });

	expect(registration).toMatchObject({ created: false, device: { id: "device-3" } });
	expect(await selectPushDevices(client())).toHaveLength(10);
});

test("refuses to remove another account's device, reporting it as missing", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-2", "ExponentPushToken[device-a]"));

	await expect(pushDevicesService.unregister("user-1", "device-a")).rejects.toMatchObject({
		category: "not_found",
		code: "notifications.device_not_found",
	});
	expect(await selectPushDevices(client())).toHaveLength(1);
});

test("removes one of the caller's devices", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]"));

	expect(await pushDevicesService.unregister("user-1", "device-a")).toEqual({ success: true });
	expect(await selectPushDevices(client())).toEqual([]);
});

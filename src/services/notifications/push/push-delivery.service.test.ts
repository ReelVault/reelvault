// awaits: sequential-file — the devices are written before each delivery reads them
import { afterEach, beforeEach, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { type ExpoPushMessage, type ExpoPushTicket, expoPushTransport } from "@/integrations/expo-push/expo-push.adapter";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import { insertProfiles, insertPushDevices, insertUsers, selectPushDevices, type TestClient } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { deliverPushNotification, type PushNotificationEvent, preloadPushDeliveryTargets } from "./push-delivery.service";

const { client } = useTestDatabase();

const PROFILE_EVENT: PushNotificationEvent = {
	id: "notification-1",
	userId: "user-1",
	profileId: "profile-1",
	type: "new_episode",
	link: "/details/movie-1",
};
const ACCOUNT_EVENT: PushNotificationEvent = { id: "notification-2", userId: "user-1", type: "update_available", link: null };

const OK_TICKET: ExpoPushTicket = { status: "ok", id: "ticket-1" };
const INVALID_CREDENTIALS_TICKET: ExpoPushTicket = {
	status: "error",
	message: "Bad credentials",
	details: { error: "InvalidCredentials" },
};
const DEVICE_NOT_REGISTERED_TICKET: ExpoPushTicket = {
	status: "error",
	message: "The device is gone",
	details: { error: "DeviceNotRegistered" },
};
const MESSAGE_TOO_BIG_TICKET: ExpoPushTicket = { status: "error", message: "Too big", details: { error: "MessageTooBig" } };

const stubs: MethodStub[] = [];

/** Replaces the Expo transport. Records the tokens of every batch and answers with `answer`. */
function stubExpo(answer: (messages: readonly ExpoPushMessage[]) => Promise<ExpoPushTicket[]>): string[][] {
	const batches: string[][] = [];
	stubs.push(
		stubMethod(expoPushTransport, "send", (messages: readonly ExpoPushMessage[]) => {
			batches.push(messages.map((message) => message.to));

			return answer(messages);
		}),
	);

	return batches;
}

/** Answers every message of a batch with the same ticket. */
function answerEvery(ticket: ExpoPushTicket): (messages: readonly ExpoPushMessage[]) => Promise<ExpoPushTicket[]> {
	return (messages) => Promise.resolve(messages.map(() => ticket));
}

async function seedThreeDevices(db: TestClient): Promise<void> {
	await insertPushDevices(db, [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", "profile-2"),
		pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]"),
	]);
}

beforeEach(async () => {
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
	await insertUsers(client(), [
		{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true },
		{ id: "user-2", name: "Other", email: "other@example.com", emailVerified: true },
	]);
	await insertProfiles(client(), [
		{ id: "profile-1", userId: "user-1", name: "Adult" },
		{ id: "profile-2", userId: "user-1", name: "Kids" },
		{ id: "profile-3", userId: "user-2", name: "Other" },
	]);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

test("a profile-scoped notification is sent only to the devices registered for that profile", async () => {
	await seedThreeDevices(client());
	const batches = stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(PROFILE_EVENT);

	expect(batches).toEqual([["ExponentPushToken[device-a]"]]);
});

test("an account-level notification is sent to every device of the account and to no other account", async () => {
	await seedThreeDevices(client());
	await insertPushDevices(client(), pushDeviceSeed("device-d", "user-2", "ExponentPushToken[device-d]", "profile-3"));
	const batches = stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect(batches).toEqual([["ExponentPushToken[device-a]", "ExponentPushToken[device-b]", "ExponentPushToken[device-c]"]]);
});

test("a device Expo reports as not registered is removed", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
	stubExpo(answerEvery({ status: "error", message: "The device is gone", details: { error: "DeviceNotRegistered" } }));

	await deliverPushNotification(PROFILE_EVENT);

	expect(await selectPushDevices(client())).toEqual([]);
});

test("an accepted message resets the failure count of its device", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1", 3));
	stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(PROFILE_EVENT);

	expect((await selectPushDevices(client())).map((row) => row.failureCount)).toEqual([0]);
});

test("an invalid-credentials ticket removes the device on its fifth failure", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
	stubExpo(answerEvery({ status: "error", message: "Bad credentials", details: { error: "InvalidCredentials" } }));

	for (let attempt = 0; attempt < 4; attempt++) await deliverPushNotification(PROFILE_EVENT);
	expect((await selectPushDevices(client())).map((row) => row.failureCount)).toEqual([4]);

	await deliverPushNotification(PROFILE_EVENT);
	expect(await selectPushDevices(client())).toEqual([]);
});

test("any other rejection leaves the device registered with its failure count unchanged", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
	stubExpo(answerEvery({ status: "error", message: "Too big", details: { error: "MessageTooBig" } }));

	await deliverPushNotification(PROFILE_EVENT);

	expect((await selectPushDevices(client())).map((row) => row.failureCount)).toEqual([0]);
});

test("an accepted batch resets the failure count of every device to zero", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 3),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 0),
		pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", null, 2),
	]);
	stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect((await selectPushDevices(client())).map((row) => row.failureCount)).toEqual([0, 0, 0]);
});

test("one credential failure in a batch counts that device and clears the accepted ones", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 3),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 2),
		pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", null, 2),
	]);
	stubExpo(() => Promise.resolve([OK_TICKET, INVALID_CREDENTIALS_TICKET, OK_TICKET]));

	await deliverPushNotification(ACCOUNT_EVENT);

	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
	expect(rows.map((row) => [row.id, row.failureCount])).toEqual([
		["device-a", 0],
		["device-b", 3],
		["device-c", 0],
	]);
});

test("each ticket in a mixed batch applies its own outcome to its device", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 3),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 2),
		pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", null, 4),
		pushDeviceSeed("device-d", "user-1", "ExponentPushToken[device-d]", null, 1),
		pushDeviceSeed("device-e", "user-1", "ExponentPushToken[device-e]", null, 1),
	]);
	stubExpo(() =>
		Promise.resolve([
			OK_TICKET,
			INVALID_CREDENTIALS_TICKET,
			INVALID_CREDENTIALS_TICKET,
			MESSAGE_TOO_BIG_TICKET,
			DEVICE_NOT_REGISTERED_TICKET,
		]),
	);

	await deliverPushNotification(ACCOUNT_EVENT);

	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
	expect(rows.map((row) => [row.id, row.failureCount])).toEqual([
		["device-a", 0],
		["device-b", 3],
		["device-d", 1],
	]);
});

test("a device with no ticket in its batch keeps its failure count", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 2),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 2),
	]);
	stubExpo(() => Promise.resolve([OK_TICKET]));

	await deliverPushNotification(ACCOUNT_EVENT);

	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
	expect(rows.map((row) => [row.id, row.failureCount])).toEqual([
		["device-a", 0],
		["device-b", 2],
	]);
});

test("a device removed while its batch is in flight stays removed and the rest are cleared", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 2),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 2),
		pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", null, 2),
	]);
	stubExpo(async (messages) => {
		await pushDevicesRepository.deleteById("device-b");

		return messages.map(() => OK_TICKET);
	});

	await deliverPushNotification(ACCOUNT_EVENT);

	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
	expect(rows.map((row) => [row.id, row.failureCount])).toEqual([
		["device-a", 0],
		["device-c", 0],
	]);
});

test("a notification with no devices sends no batch", async () => {
	const batches = stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect(batches).toEqual([]);
	expect(await selectPushDevices(client())).toEqual([]);
});

test("nothing is sent while push notifications are off", async () => {
	await seedThreeDevices(client());
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", false);
	const batches = stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect(batches).toEqual([]);
});

test("preloaded targets align with the recipients: profile recipients keep only their profile's devices, account recipients keep every device", async () => {
	await seedThreeDevices(client());

	const targets = await preloadPushDeliveryTargets([
		{ userId: "user-1", profileId: "profile-1" },
		{ userId: "user-1" },
		{ userId: "user-1", profileId: "profile-1" },
		{ userId: "user-2" },
	]);

	expect(targets).toEqual([
		[{ id: "device-a", token: "ExponentPushToken[device-a]" }],
		[
			{ id: "device-a", token: "ExponentPushToken[device-a]" },
			{ id: "device-b", token: "ExponentPushToken[device-b]" },
			{ id: "device-c", token: "ExponentPushToken[device-c]" },
		],
		[{ id: "device-a", token: "ExponentPushToken[device-a]" }],
		[],
	]);
});

test("preloading while push is off yields no targets, so the per-event path stays in charge", async () => {
	await seedThreeDevices(client());
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", false);

	await expect(preloadPushDeliveryTargets([{ userId: "user-1" }])).resolves.toBeUndefined();
});

test("preloading yields no targets when the batch read fails, leaving the per-event path in charge", async () => {
	await seedThreeDevices(client());
	stubs.push(stubMethod(pushDevicesRepository, "listDeliveryTargetsForUsers", () => Promise.reject(new Error("devices unavailable"))));

	await expect(preloadPushDeliveryTargets([{ userId: "user-1" }])).resolves.toBeUndefined();
});

test("a preloaded device deleted while its batch is in flight still receives the batch and stays deleted", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 2),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 2),
	]);
	const batches = stubExpo(async (messages) => {
		await pushDevicesRepository.deleteById("device-a");

		return messages.map(() => OK_TICKET);
	});
	const targets = await preloadPushDeliveryTargets([{ userId: "user-1" }]);

	await deliverPushNotification(ACCOUNT_EVENT, targets?.[0]);

	expect(batches).toEqual([["ExponentPushToken[device-a]", "ExponentPushToken[device-b]"]]);
	expect((await selectPushDevices(client())).map((row) => [row.id, row.failureCount])).toEqual([["device-b", 0]]);
});

test("a failed Expo request leaves every device registered", async () => {
	await seedThreeDevices(client());
	stubExpo(() => Promise.reject(new Error("offline")));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect((await selectPushDevices(client())).map((row) => row.id)).toEqual(["device-a", "device-b", "device-c"]);
});

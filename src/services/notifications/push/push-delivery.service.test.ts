// awaits: sequential-file — the devices are written before each delivery reads them

import { afterEach, beforeEach, expect, test } from "bun:test";
import { sleep } from "bun";
import { systemSettingsStore } from "@/config/system-settings.store";
import { type ExpoPushMessage, type ExpoPushTicket, expoPushTransport } from "@/integrations/expo-push/expo-push.adapter";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import { insertProfiles, insertPushDevices, insertUsers, selectPushDevices, type TestClient } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import {
	createPushDeliveryBatch,
	deliverPushNotification,
	dispatchPushCatching,
	flushPushDeliveryBatch,
	type PushNotificationEvent,
	preloadPushDeliveryTargets,
	queuePushDelivery,
} from "./push-delivery.service";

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

test("every device of a fully rejected batch is counted or removed by its own failure count", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 0),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 4),
		pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", null, 2),
		pushDeviceSeed("device-d", "user-1", "ExponentPushToken[device-d]", null, 5),
	]);
	stubExpo(answerEvery(INVALID_CREDENTIALS_TICKET));

	await deliverPushNotification(ACCOUNT_EVENT);

	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
	expect(rows.map((row) => [row.id, row.failureCount])).toEqual([
		["device-a", 1],
		["device-c", 3],
	]);
});

test("a device named twice in one batch counts both of its credential failures", async () => {
	await insertPushDevices(client(), [
		pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 3),
		pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", null, 0),
	]);
	stubExpo(answerEvery(INVALID_CREDENTIALS_TICKET));
	const targetA = { id: "device-a", token: "ExponentPushToken[device-a]" };

	await deliverPushNotification(ACCOUNT_EVENT, [targetA, targetA, { id: "device-b", token: "ExponentPushToken[device-b]" }]);

	const rows = (await selectPushDevices(client())).toSorted((a, b) => a.id.localeCompare(b.id));
	expect(rows.map((row) => [row.id, row.failureCount])).toEqual([["device-b", 1]]);
});

test("an accepted ticket clears the failure counted earlier in the same batch for the same device", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", null, 2));
	stubExpo(() => Promise.resolve([INVALID_CREDENTIALS_TICKET, OK_TICKET]));
	const target = { id: "device-a", token: "ExponentPushToken[device-a]" };

	await deliverPushNotification(ACCOUNT_EVENT, [target, target]);

	expect((await selectPushDevices(client())).map((row) => [row.id, row.failureCount])).toEqual([["device-a", 0]]);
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

	// Preloaded rows carry their account and profile internally; the alignment asserted here is the delivered id/token pairs.
	expect(targets?.map((list) => list.map(({ id, token }) => ({ id, token })))).toEqual([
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

/** Seeds `count` account devices `device-<first>` … with tokens naming the same number. */
function deviceRange(first: number, count: number): Array<{ id: string; token: string }> {
	return Array.from({ length: count }, (_, index) => {
		const n = first + index;

		return { id: `device-${n}`, token: `ExponentPushToken[device-${n}]` };
	});
}

test("a collected batch packs several events into full batches in queue order", async () => {
	const devices = deviceRange(0, 205);
	await insertPushDevices(
		client(),
		devices.map((device) => pushDeviceSeed(device.id, "user-1", device.token)),
	);
	const batches = stubExpo(answerEvery(OK_TICKET));
	const batch = createPushDeliveryBatch();
	queuePushDelivery(batch, { ...PROFILE_EVENT, id: "notification-a" }, devices.slice(0, 100));
	queuePushDelivery(batch, { ...ACCOUNT_EVENT, id: "notification-b" }, devices.slice(100, 150));
	queuePushDelivery(batch, { ...ACCOUNT_EVENT, id: "notification-c" }, devices.slice(150));
	queuePushDelivery(batch, { ...ACCOUNT_EVENT, id: "notification-empty" }, []);

	await flushPushDeliveryBatch(batch);

	expect(batches.map((messages) => messages.length)).toEqual([100, 100, 5]);
	expect(batches[0]?.[0]).toBe("ExponentPushToken[device-0]");
	expect(batches[0]?.[99]).toBe("ExponentPushToken[device-99]");
	expect(batches[1]?.[0]).toBe("ExponentPushToken[device-100]");
	expect(batches[1]?.[49]).toBe("ExponentPushToken[device-149]");
	expect(batches[1]?.[99]).toBe("ExponentPushToken[device-199]");
	expect(batches[2]?.[0]).toBe("ExponentPushToken[device-200]");
	expect(batches[2]?.[4]).toBe("ExponentPushToken[device-204]");
});

test("tickets after a batch boundary apply to the device at their own position", async () => {
	const devices = deviceRange(0, 105);
	const seeds = devices.map((device) => pushDeviceSeed(device.id, "user-1", device.token));
	seeds[100] = pushDeviceSeed("device-100", "user-1", "ExponentPushToken[device-100]", null, 0);
	seeds[101] = pushDeviceSeed("device-101", "user-1", "ExponentPushToken[device-101]", null, 4);
	seeds[102] = pushDeviceSeed("device-102", "user-1", "ExponentPushToken[device-102]", null, 2);
	seeds[103] = pushDeviceSeed("device-103", "user-1", "ExponentPushToken[device-103]", null, 3);
	seeds[104] = pushDeviceSeed("device-104", "user-1", "ExponentPushToken[device-104]", null, 1);
	await insertPushDevices(client(), seeds);
	const batches = stubExpo((messages) =>
		Promise.resolve(
			messages.map((message) => {
				if (message.to === "ExponentPushToken[device-100]") return DEVICE_NOT_REGISTERED_TICKET;
				if (message.to === "ExponentPushToken[device-101]") return INVALID_CREDENTIALS_TICKET;
				if (message.to === "ExponentPushToken[device-102]") return MESSAGE_TOO_BIG_TICKET;
				if (message.to === "ExponentPushToken[device-104]") return INVALID_CREDENTIALS_TICKET;

				return OK_TICKET;
			}),
		),
	);
	const batch = createPushDeliveryBatch();
	queuePushDelivery(batch, { ...ACCOUNT_EVENT, id: "notification-a" }, devices.slice(0, 100));
	queuePushDelivery(batch, { ...ACCOUNT_EVENT, id: "notification-b" }, devices.slice(100));

	await flushPushDeliveryBatch(batch);

	expect(batches.map((messages) => messages.length)).toEqual([100, 5]);
	const boundaryRows = (await selectPushDevices(client()))
		.filter((row) => ["device-100", "device-101", "device-102", "device-103", "device-104"].includes(row.id))
		.toSorted((a, b) => a.id.localeCompare(b.id));
	expect(boundaryRows.map((row) => [row.id, row.failureCount])).toEqual([
		["device-102", 2],
		["device-103", 0],
		["device-104", 2],
	]);
});

test("a queued event without preloaded targets reaches the same devices as the per-event lookup", async () => {
	await seedThreeDevices(client());
	const batches = stubExpo(answerEvery(OK_TICKET));
	const batch = createPushDeliveryBatch();
	queuePushDelivery(batch, PROFILE_EVENT);

	await flushPushDeliveryBatch(batch);

	expect(batches).toEqual([["ExponentPushToken[device-a]"]]);
});

test("a failed Expo request leaves every device registered", async () => {
	await seedThreeDevices(client());
	stubExpo(() => Promise.reject(new Error("offline")));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect((await selectPushDevices(client())).map((row) => row.id)).toEqual(["device-a", "device-b", "device-c"]);
});

test("a catching dispatch sends nothing while push is off to a registered device", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", false);
	const batches = stubExpo(answerEvery(OK_TICKET));

	dispatchPushCatching(PROFILE_EVENT);
	await sleep(10);

	expect(batches).toEqual([]);
});

test("a catching dispatch with empty preloaded targets sends nothing to a registered device", async () => {
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
	const batches = stubExpo(answerEvery(OK_TICKET));

	dispatchPushCatching(PROFILE_EVENT, []);
	await sleep(10);

	expect(batches).toEqual([]);
});

test("a catching dispatch with preloaded targets sends only to those devices", async () => {
	await seedThreeDevices(client());
	const batches = stubExpo(answerEvery(OK_TICKET));

	dispatchPushCatching(PROFILE_EVENT, [{ id: "device-b", token: "ExponentPushToken[device-b]" }]);
	await waitFor(() => batches.length > 0);

	expect(batches).toEqual([["ExponentPushToken[device-b]"]]);
});

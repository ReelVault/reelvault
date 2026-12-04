// awaits: sequential-file — the devices are written before each delivery reads them
import { afterEach, beforeEach, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { type ExpoPushMessage, type ExpoPushTicket, expoPushTransport } from "@/integrations/expo-push/expo-push.adapter";
import { deliverPushNotification, type PushNotificationEvent } from "@/services/notifications/push-delivery.service";
import { type MethodStub, stubMethod } from "../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../tests/helpers/push-devices.fixture";
import { insertProfiles, insertPushDevices, insertUsers, selectPushDevices, type TestClient } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";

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

test("nothing is sent while push notifications are off", async () => {
	await seedThreeDevices(client());
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", false);
	const batches = stubExpo(answerEvery(OK_TICKET));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect(batches).toEqual([]);
});

test("a failed Expo request leaves every device registered", async () => {
	await seedThreeDevices(client());
	stubExpo(() => Promise.reject(new Error("offline")));

	await deliverPushNotification(ACCOUNT_EVENT);

	expect((await selectPushDevices(client())).map((row) => row.id)).toEqual(["device-a", "device-b", "device-c"]);
});

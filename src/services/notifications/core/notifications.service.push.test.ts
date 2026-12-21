// awaits: sequential-file — the users, profile, device and preferences are written before each notification

import { afterEach, beforeEach, expect, test } from "bun:test";

import { sleep } from "bun";

import { systemSettingsStore } from "@/config/system-settings.store";
import { type ExpoPushMessage, type ExpoPushTicket, expoPushTransport } from "@/integrations/expo-push/expo-push.adapter";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { notificationCoalescer } from "@/services/notifications/coalescer/notification-coalescer.service";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import { insertProfiles, insertPushDevices, insertUsers, selectNotifications } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { notificationsService } from "./notifications.service";

const db = useTestDatabase();
const stubs: MethodStub[] = [];
let sent: ExpoPushMessage[] = [];

const OK_TICKET: ExpoPushTicket = { status: "ok", id: "ticket-1" };

beforeEach(async () => {
	notificationCoalescer.clear();
	sent = [];
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
	stubs.push(
		stubMethod(expoPushTransport, "send", (messages: readonly ExpoPushMessage[]) => {
			sent.push(...messages);

			return Promise.resolve(messages.map((): ExpoPushTicket => OK_TICKET));
		}),
	);
	await insertUsers(db.client(), { id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Default" });
	await insertPushDevices(db.client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

test("a live notification is pushed to the profile's device with generic text, its id, type and link", async () => {
	await notificationsService.create({
		userId: "user-1",
		profileId: "profile-1",
		type: "new_episode",
		title: "Private title",
		message: "Private message",
		link: "/details/show-1",
	});
	await waitFor(() => sent.length > 0);

	const [stored] = await selectNotifications(db.client());
	expect(sent).toMatchObject([
		{
			to: "ExponentPushToken[device-a]",
			title: "ReelVault",
			body: "You have a new notification.",
			data: { notificationId: stored?.id, type: "new_episode", link: "/details/show-1" },
		},
	]);
});

test("a notification of a type the profile mutes is not pushed while another type still is", async () => {
	await profilePreferencesRepository.applyUpdate({ profileId: "profile-1", body: { mutedNotificationTypes: "new_episode" } });

	await notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "new_episode", title: "Muted" });
	await notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "update_available", title: "Open" });
	await waitFor(() => sent.length > 0);
	// A push for the muted type would have been started first; one more macrotask lets it reach the transport if it would.
	await sleep(10);

	expect(sent.map((message) => message.data.type)).toEqual(["update_available"]);
});

test("a failed push request leaves the notification stored", async () => {
	const attempts: number[] = [];
	stubs.push(
		stubMethod(expoPushTransport, "send", () => {
			attempts.push(1);

			return Promise.reject(new Error("offline"));
		}),
	);

	await notificationsService.create({ userId: "user-1", profileId: "profile-1", type: "new_episode", title: "Added" });
	await waitFor(() => attempts.length > 0);

	const stored = await selectNotifications(db.client());
	expect(stored.map((row) => row.type)).toEqual(["new_episode"]);
});

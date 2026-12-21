// awaits: sequential-file — rows are seeded before each drain reads them

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import type { ExpoPushMessage, ExpoPushTicket } from "@/integrations/expo-push/expo-push.adapter";
import { notificationDeliveriesRepository } from "@/repositories/notifications/notification-deliveries.repository";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import type { NotificationEvent } from "@/services/notifications/core/notification-event.utils";
import {
	buildDeliveryRows,
	deliveryBackoffMs,
	type NotificationDeliveryHandlers,
	NotificationDeliveryWorker,
} from "@/services/notifications/delivery/notification-delivery.worker";
import { WEBHOOK_TYPES_KEY, WEBHOOK_URL_KEY, webhookTransport } from "@/services/notifications/delivery/notification-webhook.service";

import { stubExpoTransport } from "../../../../tests/helpers/expo-push.helper";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { pushDeviceSeed } from "../../../../tests/helpers/push-devices.fixture";
import {
	insertNotifications,
	insertProfiles,
	insertPushDevices,
	insertUsers,
	selectNotificationDeliveries,
	selectPushDevices,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";

const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

const T0 = new Date(2026, 0, 1, 12, 0, 0);
const EVENT: NotificationEvent = {
	id: "notification-1",
	userId: "user-1",
	profileId: "profile-1",
	type: "new_episode",
	title: "Episode",
	message: null,
	link: "/details/show-1",
	data: {},
};
const DEVICE = { id: "device-a", token: "ExponentPushToken[device-a]" };
const OK_TICKET: ExpoPushTicket = { status: "ok", id: "ticket-1" };

/** A worker whose delayed-group handlers fail the test if a digest/queue row is ever drained. */
function externalWorker(): NotificationDeliveryWorker {
	return new NotificationDeliveryWorker({
		publishDigestGroup: () => Promise.reject(new Error("digest drained unexpectedly")),
		publishQueuedItems: () => Promise.reject(new Error("queued items drained unexpectedly")),
	});
}

/** Stores one notification with its delivery rows, exactly as the notification service does. */
async function seedNotification(
	event: NotificationEvent,
	decision: { action: "deliver" | "digest" | "queue"; delayMs: number },
	input: { pushTargets?: Array<{ id: string; token: string }>; webhookRouted?: boolean },
): Promise<void> {
	await notificationsRepository.createWithDeliveries(
		{
			id: event.id,
			userId: event.userId,
			profileId: event.profileId ?? null,
			type: event.type,
			title: event.title,
			message: event.message,
			data: event.data,
			link: event.link,
			sourcePluginId: event.sourcePluginId ?? null,
		},
		buildDeliveryRows({ event, decision, pushTargets: input.pushTargets ?? [], webhookRouted: input.webhookRouted ?? false, now: T0 }),
	);
}

function stubExpo(answer: (messages: readonly ExpoPushMessage[]) => Promise<ExpoPushTicket[]>): string[][] {
	return stubExpoTransport(stubs, answer);
}

/** Records every terminal `complete` call while delegating to the real repository, failing the calls `shouldFail` selects. */
function stubTerminalCompletes(shouldFail: (ids: readonly string[]) => boolean): MethodStub {
	const realComplete = notificationDeliveriesRepository.complete;
	const stub = stubMethod(
		notificationDeliveriesRepository,
		"complete",
		(ids: readonly string[], at: Date, lastErrorCode: string | null = null) => {
			if (shouldFail(ids)) return Promise.reject(new Error("terminal update failed"));

			return realComplete(ids, at, lastErrorCode);
		},
	);
	stubs.push(stub);

	return stub;
}

/** Records every due page query while delegating to the real repository. */
function stubListDue(): MethodStub {
	const realListDue = notificationDeliveriesRepository.listDue;
	const stub = stubMethod(notificationDeliveriesRepository, "listDue", (input: Parameters<typeof realListDue>[0]) => realListDue(input));
	stubs.push(stub);

	return stub;
}

async function deliveries() {
	return await selectNotificationDeliveries(client());
}

beforeEach(async () => {
	systemSettingsStore.setParsedRuntimeValue("notifications.pushEnabled", true);
	await insertUsers(client(), [{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true }]);
	await insertProfiles(client(), [{ id: "profile-1", userId: "user-1", name: "Default" }]);
	await insertPushDevices(client(), pushDeviceSeed("device-a", "user-1", "ExponentPushToken[device-a]", "profile-1"));
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

describe("delivery backoff", () => {
	test.each([
		[1, 30_000],
		[2, 60_000],
		[3, 120_000],
		[4, 240_000],
		[5, 480_000],
		[9, 3_600_000],
	])("the wait after %i failed attempts is %i milliseconds, capped at one hour", (attempts, expected) => {
		expect(deliveryBackoffMs(attempts)).toBe(expected);
	});
});

describe("notification delivery worker push drain", () => {
	test("a push that fails transiently is retried after the backoff until Expo accepts it", async () => {
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { pushTargets: [DEVICE] });
		let sends = 0;
		const batches = stubExpo((messages) => {
			sends++;
			if (sends === 1) return Promise.reject(new Error("offline"));

			return Promise.resolve(messages.map(() => OK_TICKET));
		});
		const worker = externalWorker();

		await worker.drainDue(T0);

		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt, row.lastErrorCode])).toEqual([
			["push", "pending", 1, "notifications.push_request_failed"],
		]);
		expect((await deliveries())[0]?.nextAttemptAt.getTime()).toBe(T0.getTime() + 30_000);

		await worker.drainDue(new Date(T0.getTime() + 29_000));
		expect(batches).toHaveLength(1);

		await worker.drainDue(new Date(T0.getTime() + 30_000));

		expect(batches).toEqual([["ExponentPushToken[device-a]"], ["ExponentPushToken[device-a]"]]);
		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt])).toEqual([["push", "delivered", 2]]);
		expect((await selectPushDevices(client())).map((row) => row.failureCount)).toEqual([0]);
	});

	test("a delivered push is not sent again when a later drain runs", async () => {
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { pushTargets: [DEVICE] });
		const batches = stubExpo((messages) => Promise.resolve(messages.map(() => OK_TICKET)));
		const worker = externalWorker();

		await worker.drainDue(T0);
		await worker.drainDue(new Date(T0.getTime() + 3_600_000));

		expect(batches).toEqual([["ExponentPushToken[device-a]"]]);
		expect((await deliveries()).map((row) => [row.status, row.attempt])).toEqual([["delivered", 1]]);
	});
});

describe("notification delivery worker batched terminal updates", () => {
	test("one drained push batch completes each ticket-error group with a single terminal update at the drain instant", async () => {
		await insertPushDevices(client(), [
			pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", "profile-1"),
			pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", "profile-1"),
			pushDeviceSeed("device-d", "user-1", "ExponentPushToken[device-d]", "profile-1"),
		]);
		await seedNotification(
			EVENT,
			{ action: "deliver", delayMs: 0 },
			{
				pushTargets: [
					DEVICE,
					{ id: "device-b", token: "ExponentPushToken[device-b]" },
					{ id: "device-c", token: "ExponentPushToken[device-c]" },
					{ id: "device-d", token: "ExponentPushToken[device-d]" },
				],
			},
		);
		const targetById = new Map((await deliveries()).map((row) => [row.id, row.target]));
		const completeStub = stubTerminalCompletes(() => false);
		stubExpo((messages) =>
			Promise.resolve(
				messages.map((message) => {
					if (message.to.endsWith("[device-c]")) {
						return { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } };
					}
					if (message.to.endsWith("[device-d]")) {
						return { status: "error", message: "bad credentials", details: { error: "InvalidCredentials" } };
					}

					return OK_TICKET;
				}),
			),
		);
		const worker = externalWorker();

		await worker.drainDue(T0);

		const groups = completeStub.calls
			.map(([ids, at, lastErrorCode]) => ({
				code: (lastErrorCode as string | null | undefined) ?? null,
				at: (at as Date).getTime(),
				targets: [...(ids as string[])].map((id) => targetById.get(id)).toSorted((left, right) => (String(left) < String(right) ? -1 : 1)),
			}))
			.toSorted((left, right) => (String(left.targets[0]) < String(right.targets[0]) ? -1 : 1));
		expect(groups).toEqual([
			{ code: null, at: T0.getTime(), targets: ["device-a", "device-b"] },
			{ code: "DeviceNotRegistered", at: T0.getTime(), targets: ["device-c"] },
			{ code: "InvalidCredentials", at: T0.getTime(), targets: ["device-d"] },
		]);
		expect(
			(await deliveries())
				.map((row): [string, string, number, string | null, number] => [
					row.target,
					row.status,
					row.attempt,
					row.lastErrorCode,
					row.updatedAt.getTime(),
				])
				.toSorted((left, right) => (left[0] < right[0] ? -1 : 1)),
		).toEqual([
			["device-a", "delivered", 1, null, T0.getTime()],
			["device-b", "delivered", 1, null, T0.getTime()],
			["device-c", "delivered", 1, "DeviceNotRegistered", T0.getTime()],
			["device-d", "delivered", 1, "InvalidCredentials", T0.getTime()],
		]);
	});
});

describe("notification delivery worker push drain fallback", () => {
	test("a failed grouped push terminal update falls back per row so one bad row stays pending while its group is delivered", async () => {
		await insertPushDevices(client(), [
			pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", "profile-1"),
			pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", "profile-1"),
		]);
		await seedNotification(
			EVENT,
			{ action: "deliver", delayMs: 0 },
			{
				pushTargets: [
					DEVICE,
					{ id: "device-b", token: "ExponentPushToken[device-b]" },
					{ id: "device-c", token: "ExponentPushToken[device-c]" },
				],
			},
		);
		const badId = (await deliveries()).find((row) => row.target === "device-b")?.id;
		stubTerminalCompletes((ids) => ids.length > 1 || (ids.length === 1 && ids[0] === badId));
		stubExpo((messages) => Promise.resolve(messages.map(() => OK_TICKET)));
		const worker = externalWorker();

		await worker.drainDue(T0);

		const rows = await deliveries();
		expect(
			rows
				.map((row): [string, string, number, string | null] => [row.target, row.status, row.attempt, row.lastErrorCode])
				.toSorted((left, right) => (left[0] < right[0] ? -1 : 1)),
		).toEqual([
			["device-a", "delivered", 1, null],
			["device-b", "pending", 1, "notifications.push_delivery_failed"],
			["device-c", "delivered", 1, null],
		]);
		expect(rows.find((row) => row.target === "device-b")?.nextAttemptAt.getTime()).toBe(T0.getTime() + 30_000);
		expect(rows.filter((row) => row.status === "delivered").map((row) => row.updatedAt.getTime())).toEqual([T0.getTime(), T0.getTime()]);
	});

	test("re-queueing the same push delivery keeps a single row", async () => {
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { pushTargets: [DEVICE] });
		const rows = buildDeliveryRows({
			event: EVENT,
			decision: { action: "deliver", delayMs: 0 },
			pushTargets: [DEVICE],
			webhookRouted: false,
			now: T0,
		});

		await notificationDeliveriesRepository.insertBatch(rows);

		expect((await deliveries()).map((row) => [row.notificationId, row.channel, row.target, row.status])).toEqual([
			["notification-1", "push", "device-a", "pending"],
		]);
	});
});

describe("notification delivery worker push drain terminal failures", () => {
	test("two push rows whose terminal completes still fail are both rescheduled after the grouped fallback", async () => {
		await insertPushDevices(client(), [
			pushDeviceSeed("device-b", "user-1", "ExponentPushToken[device-b]", "profile-1"),
			pushDeviceSeed("device-c", "user-1", "ExponentPushToken[device-c]", "profile-1"),
			pushDeviceSeed("device-d", "user-1", "ExponentPushToken[device-d]", "profile-1"),
		]);
		await seedNotification(
			EVENT,
			{ action: "deliver", delayMs: 0 },
			{
				pushTargets: [
					DEVICE,
					{ id: "device-b", token: "ExponentPushToken[device-b]" },
					{ id: "device-c", token: "ExponentPushToken[device-c]" },
					{ id: "device-d", token: "ExponentPushToken[device-d]" },
				],
			},
		);
		const seeded = await deliveries();
		const badIds = new Set(seeded.filter((row) => row.target === "device-b" || row.target === "device-c").map((row) => row.id));
		stubTerminalCompletes((ids) => ids.length > 1 || (ids.length === 1 && badIds.has(ids[0] ?? "")));
		stubExpo((messages) => Promise.resolve(messages.map(() => OK_TICKET)));
		const worker = externalWorker();

		await worker.drainDue(T0);

		expect(
			(await deliveries())
				.map((row): [string, string, number, string | null, number] => [
					row.target,
					row.status,
					row.attempt,
					row.lastErrorCode,
					row.nextAttemptAt.getTime(),
				])
				.toSorted((left, right) => (left[0] < right[0] ? -1 : 1)),
		).toEqual([
			["device-a", "delivered", 1, null, T0.getTime()],
			["device-b", "pending", 1, "notifications.push_delivery_failed", T0.getTime() + 30_000],
			["device-c", "pending", 1, "notifications.push_delivery_failed", T0.getTime() + 30_000],
			["device-d", "delivered", 1, null, T0.getTime()],
		]);
	});
});

describe("notification delivery worker webhook drain", () => {
	test("a webhook that fails transiently is retried after the backoff until the endpoint accepts it", async () => {
		systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
		systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, "new_episode");
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { webhookRouted: true });
		let fetches = 0;
		const bodies: string[] = [];
		stubs.push(
			stubMethod(webhookTransport, "fetch", (_url: string, init: RequestInit) => {
				fetches++;
				bodies.push(typeof init.body === "string" ? init.body : "");

				return Promise.resolve(new Response(fetches === 1 ? "busy" : "ok", { status: fetches === 1 ? 503 : 200 }));
			}),
		);
		const worker = externalWorker();

		await worker.drainDue(T0);

		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt, row.lastErrorCode])).toEqual([
			["webhook", "pending", 1, "notifications.webhook_delivery_failed"],
		]);

		await worker.drainDue(new Date(T0.getTime() + 30_000));

		expect(fetches).toBe(2);
		expect(JSON.parse(bodies[1] ?? "{}")).toMatchObject({ id: "notification-1", type: "new_episode" });
		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt])).toEqual([["webhook", "delivered", 2]]);
	});

	test("a failed grouped webhook terminal update falls back per row and reschedules only the row that still fails", async () => {
		systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
		systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, "new_episode");
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { webhookRouted: true });
		await seedNotification({ ...EVENT, id: "notification-2" }, { action: "deliver", delayMs: 0 }, { webhookRouted: true });
		const badId = (await deliveries()).find((row) => row.notificationId === "notification-2")?.id;
		stubTerminalCompletes((ids) => ids.length > 1 || (ids.length === 1 && ids[0] === badId));
		stubs.push(stubMethod(webhookTransport, "fetch", () => Promise.resolve(new Response("ok", { status: 200 }))));
		const worker = externalWorker();

		await worker.drainDue(T0);

		expect(
			(await deliveries())
				.map((row): [string, string, number, string | null, number] => [
					row.notificationId,
					row.status,
					row.attempt,
					row.lastErrorCode,
					row.nextAttemptAt.getTime(),
				])
				.toSorted((left, right) => (left[0] < right[0] ? -1 : 1)),
		).toEqual([
			["notification-1", "delivered", 1, null, T0.getTime()],
			["notification-2", "pending", 1, "notifications.webhook_delivery_failed", T0.getTime() + 30_000],
		]);
	});
});

describe("notification delivery worker webhook lanes", () => {
	const RECIPIENTS = ["webhook-a", "webhook-b", "webhook-c", "webhook-d"];
	const EVENTS_PER_RECIPIENT = 3;

	/** One pending webhook row per event, target = recipient, arrival order = event index. */
	async function seedWebhookLanes(): Promise<string[]> {
		systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
		systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, "new_episode");
		const ids = RECIPIENTS.flatMap((target) =>
			Array.from({ length: EVENTS_PER_RECIPIENT }, (_, index) => ({ id: `${target}-${index}`, target, index })),
		);
		await insertNotifications(
			client(),
			ids.map(({ id }) => ({
				id,
				userId: "user-1",
				profileId: "profile-1",
				type: "new_episode",
				title: id,
				message: null,
				data: {},
				link: null,
				sourcePluginId: null,
			})),
		);
		await notificationDeliveriesRepository.insertBatch(
			ids.map(({ id, target, index }) => ({
				id: `delivery-${id}`,
				notificationId: id,
				channel: "webhook" as const,
				target,
				payload: null,
				attempt: 0,
				nextAttemptAt: T0,
				status: "pending" as const,
				lastErrorCode: null,
				createdAt: new Date(T0.getTime() + index),
			})),
		);

		return ids.map(({ id }) => id);
	}

	test("webhook deliveries to different recipients overlap while one recipient never has two in flight", async () => {
		await seedWebhookLanes();
		let inFlight = 0;
		let maxInFlight = 0;
		const inFlightByTarget = new Map<string, number>();
		const maxInFlightByTarget = new Map<string, number>();
		const dispatched: string[] = [];
		stubs.push(
			stubMethod(webhookTransport, "fetch", async (_url: string, init: RequestInit) => {
				const id = String((JSON.parse(typeof init.body === "string" ? init.body : "{}") as { id?: string }).id);
				const target = id.slice(0, id.lastIndexOf("-"));
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				const lane = (inFlightByTarget.get(target) ?? 0) + 1;
				inFlightByTarget.set(target, lane);
				maxInFlightByTarget.set(target, Math.max(maxInFlightByTarget.get(target) ?? 0, lane));
				dispatched.push(id);
				await Bun.sleep(5);
				inFlight--;
				inFlightByTarget.set(target, (inFlightByTarget.get(target) ?? 1) - 1);

				return new Response("ok", { status: 200 });
			}),
		);

		await externalWorker().drainDue(T0);

		expect(RECIPIENTS.map((target) => maxInFlightByTarget.get(target))).toEqual(RECIPIENTS.map(() => 1));
		expect(maxInFlight).toBeGreaterThan(1);
		for (const target of RECIPIENTS) {
			expect(dispatched.filter((id) => id.startsWith(`${target}-`))).toEqual(
				Array.from({ length: EVENTS_PER_RECIPIENT }, (_, index) => `${target}-${index}`),
			);
		}
		expect((await deliveries()).map((row) => row.status)).toEqual(Array.from({ length: 12 }, () => "delivered"));
	});

	test("a recipient whose webhook keeps failing is rescheduled without blocking another recipient", async () => {
		await seedWebhookLanes();
		stubs.push(
			stubMethod(webhookTransport, "fetch", (_url: string, init: RequestInit) => {
				const id = String((JSON.parse(typeof init.body === "string" ? init.body : "{}") as { id?: string }).id);
				const rejected = id.startsWith("webhook-a-");

				return Promise.resolve(new Response(rejected ? "busy" : "ok", { status: rejected ? 503 : 200 }));
			}),
		);

		await externalWorker().drainDue(T0);

		const rows = await deliveries();
		expect(rows.filter((row) => row.target === "webhook-a").map((row) => [row.status, row.attempt, row.lastErrorCode])).toEqual(
			Array.from({ length: EVENTS_PER_RECIPIENT }, () => ["pending", 1, "notifications.webhook_delivery_failed"]),
		);
		expect(rows.filter((row) => row.target !== "webhook-a").map((row) => row.status)).toEqual(
			Array.from({ length: (RECIPIENTS.length - 1) * EVENTS_PER_RECIPIENT }, () => "delivered"),
		);
	});
});

describe("notification delivery worker delayed groups", () => {
	test("a digest row queued before a restart is delivered by a fresh worker once its window ends", async () => {
		await seedNotification(EVENT, { action: "digest", delayMs: 60_000 }, {});
		const handled: Array<{ items: number; deliveryIds: number }> = [];
		const handlers: NotificationDeliveryHandlers = {
			publishDigestGroup: async (items, deliveryIds) => {
				handled.push({ items: items.length, deliveryIds: deliveryIds.length });
				await notificationDeliveriesRepository.complete(deliveryIds, new Date(T0.getTime() + 60_000));
			},
			publishQueuedItems: () => Promise.reject(new Error("queued items drained unexpectedly")),
		};
		const beforeRestart = new NotificationDeliveryWorker(handlers);
		await beforeRestart.drainDue(T0);
		expect(handled).toEqual([]);

		const afterRestart = new NotificationDeliveryWorker(handlers);
		await afterRestart.drainDue(new Date(T0.getTime() + 60_000));

		expect(handled).toEqual([{ items: 1, deliveryIds: 1 }]);
		expect((await deliveries()).map((row) => [row.channel, row.status])).toEqual([["digest", "delivered"]]);
	});

	test("one digest window folds at most one thousand items into a single drain group", async () => {
		const events: NotificationEvent[] = Array.from({ length: 1_001 }, (_, index) => ({
			...EVENT,
			id: `notification-${index}`,
			title: `Episode ${index}`,
		}));
		await insertNotifications(
			client(),
			events.map((event) => ({
				id: event.id,
				userId: event.userId,
				profileId: event.profileId ?? null,
				type: event.type,
				title: event.title,
				message: null,
				data: {},
				link: event.link,
				sourcePluginId: null,
			})),
		);
		await notificationDeliveriesRepository.insertBatch(
			events.flatMap((event) =>
				buildDeliveryRows({ event, decision: { action: "digest", delayMs: 60_000 }, pushTargets: [], webhookRouted: false, now: T0 }),
			),
		);
		const handledCounts: number[] = [];
		const worker = new NotificationDeliveryWorker({
			publishDigestGroup: async (_items, deliveryIds) => {
				handledCounts.push(deliveryIds.length);
				await notificationDeliveriesRepository.complete(deliveryIds, new Date(T0.getTime() + 60_000));
			},
			publishQueuedItems: () => Promise.reject(new Error("queued items drained unexpectedly")),
		});

		await worker.drainDue(new Date(T0.getTime() + 60_000));

		expect(handledCounts).toEqual([1_000, 1]);
		expect(new Set((await deliveries()).map((row) => row.status))).toEqual(new Set(["delivered"]));
	});
});

describe("notification delivery worker idle probe", () => {
	/** One pending digest row whose window ends exactly at `at`. */
	async function seedPendingDigest(at: Date): Promise<void> {
		await insertNotifications(client(), [
			{
				id: "notification-1",
				userId: "user-1",
				profileId: "profile-1",
				type: "new_episode",
				title: "Episode",
				message: null,
				data: {},
				link: null,
				sourcePluginId: null,
			},
		]);
		await notificationDeliveriesRepository.insertBatch([
			{
				id: "delivery-1",
				notificationId: "notification-1",
				channel: "digest",
				target: "group-1",
				payload: null,
				attempt: 0,
				nextAttemptAt: at,
				status: "pending",
				lastErrorCode: null,
			},
		]);
	}

	/**
	 * One tick with a future pending row plus delivered and failed rows whose next attempt passed:
	 * the probe must stay closed. Mutations caught: dropping the probe runs the page queries;
	 * dropping `next_attempt_at <= now` opens on the future row; dropping `status = pending`
	 * opens on the terminal rows.
	 */
	test("a tick with no due pending row runs no due page query", async () => {
		await seedNotification(EVENT, { action: "digest", delayMs: 60_000 }, {});
		await notificationDeliveriesRepository.insertBatch([
			{
				notificationId: EVENT.id,
				channel: "webhook",
				target: "done",
				payload: null,
				attempt: 1,
				nextAttemptAt: T0,
				status: "delivered",
				lastErrorCode: null,
			},
			{
				notificationId: EVENT.id,
				channel: "webhook",
				target: "parked",
				payload: null,
				attempt: 5,
				nextAttemptAt: T0,
				status: "failed",
				lastErrorCode: "notifications.webhook_delivery_failed",
			},
		]);
		const listDue = stubListDue();

		await externalWorker().drainDue(T0);

		expect(listDue.calls).toHaveLength(0);
	});

	/** Boundary is inclusive: a row due exactly at the shared `now` is drained. Mutation: `lt` instead of `lte` skips it. */
	test("a pending delivery due exactly at now is drained", async () => {
		await seedPendingDigest(T0);
		const handled: number[] = [];
		const worker = new NotificationDeliveryWorker({
			publishDigestGroup: async (_items, deliveryIds) => {
				handled.push(deliveryIds.length);
				await notificationDeliveriesRepository.complete(deliveryIds, T0);
			},
			publishQueuedItems: () => Promise.reject(new Error("queued items drained unexpectedly")),
		});

		await worker.drainDue(T0);

		expect(handled).toEqual([1]);
		expect((await deliveries()).map((row) => [row.channel, row.status])).toEqual([["digest", "delivered"]]);
	});

	/** A due row of any channel opens the tick for the others. Mutation: a channel-restricted probe never drains the webhook. */
	test("a due webhook opens the tick while a later digest stays pending", async () => {
		systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
		systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, "new_episode");
		await seedNotification(EVENT, { action: "digest", delayMs: 60_000 }, {});
		await seedNotification({ ...EVENT, id: "notification-2" }, { action: "deliver", delayMs: 0 }, { webhookRouted: true });
		const listDue = stubListDue();
		stubs.push(stubMethod(webhookTransport, "fetch", () => Promise.resolve(new Response("ok", { status: 200 }))));

		await externalWorker().drainDue(T0);

		expect(listDue.calls.length).toBeGreaterThan(0);
		expect(
			(await deliveries())
				.map((row): [string, string] => [row.channel, row.status])
				.toSorted((left, right) => (left[0] < right[0] ? -1 : 1)),
		).toEqual([
			["digest", "pending"],
			["webhook", "delivered"],
		]);
	});
});

describe("notification delivery worker permanent failure", () => {
	test("a push that keeps failing parks as failed with its error code and delivers after a replay", async () => {
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { pushTargets: [DEVICE] });
		let failing = true;
		const batches = stubExpo((messages) => {
			if (failing) return Promise.reject(new Error("offline"));

			return Promise.resolve(messages.map(() => OK_TICKET));
		});
		const worker = externalWorker();

		for (const offset of [0, 30_000, 90_000, 210_000, 450_000]) {
			await worker.drainDue(new Date(T0.getTime() + offset));
		}

		expect(batches).toHaveLength(5);
		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt, row.lastErrorCode])).toEqual([
			["push", "failed", 5, "notifications.push_request_failed"],
		]);

		failing = false;
		const replayed = await worker.replayFailed(new Date(T0.getTime() + 450_000));
		await worker.drainDue(new Date(T0.getTime() + 450_000));

		expect(replayed).toBe(1);
		expect(batches).toHaveLength(6);
		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt, row.lastErrorCode])).toEqual([
			["push", "delivered", 1, null],
		]);
	});
});

describe("notification delivery worker shutdown", () => {
	test("a nudge after the worker stops leaves a due push row pending and sends nothing", async () => {
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { pushTargets: [DEVICE] });
		const batches = stubExpo((messages) => Promise.resolve(messages.map(() => OK_TICKET)));
		const worker = externalWorker();

		await worker.stop();
		worker.nudge();
		// Joins a drain a nudge after stop wrongly started, if there is one.
		await worker.stop();

		expect(batches).toEqual([]);
		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt, row.lastErrorCode])).toEqual([
			["push", "pending", 0, null],
		]);
	});

	test("the worker stops only after the drain in flight settles", async () => {
		await seedNotification(EVENT, { action: "digest", delayMs: 60_000 }, {});
		const due = new Date(T0.getTime() + 60_000);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const enteredPromise = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const handled: number[] = [];
		const worker = new NotificationDeliveryWorker({
			publishDigestGroup: async (_items, deliveryIds) => {
				handled.push(deliveryIds.length);
				entered();
				await gate;
				await notificationDeliveriesRepository.complete(deliveryIds, due);
			},
			publishQueuedItems: () => Promise.reject(new Error("queued items drained unexpectedly")),
		});

		const draining = worker.drainDue(due);
		await enteredPromise;
		let stopSettled = false;
		const stopping = worker.stop().then(() => {
			stopSettled = true;
		});
		try {
			// One tick lets a stop that resolves early settle; a stop awaiting the gated drain cannot.
			await Promise.resolve();
			expect(stopSettled).toBe(false);
		} finally {
			release();
		}
		await stopping;
		await draining;

		expect(stopSettled).toBe(true);
		expect(handled).toEqual([1]);
		expect((await deliveries()).map((row) => [row.channel, row.status])).toEqual([["digest", "delivered"]]);
	});

	test("a restarted worker delivers a due push row through its own poller", async () => {
		await seedNotification(EVENT, { action: "deliver", delayMs: 0 }, { pushTargets: [DEVICE] });
		const batches = stubExpo((messages) => Promise.resolve(messages.map(() => OK_TICKET)));
		const worker = externalWorker();

		await worker.stop();
		try {
			worker.start();
			await waitFor(async () => (await deliveries())[0]?.status === "delivered");
		} finally {
			await worker.stop();
		}

		expect(batches).toEqual([["ExponentPushToken[device-a]"]]);
		expect((await deliveries()).map((row) => [row.channel, row.status, row.attempt])).toEqual([["push", "delivered", 1]]);
	});
});

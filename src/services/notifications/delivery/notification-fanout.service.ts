import type { CreateNotification } from "@reelvault/sdk/common";
import type { NotificationCreationCandidate } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import type { NotificationDeliveryInsert } from "@/repositories/notifications/notification-deliveries.repository";
import { notificationsRepository } from "@/repositories/notifications/notifications.repository";
import type { NotificationDraft } from "@/services/notifications/core/notification-create.hooks";
import { buildDeliveryRows } from "@/services/notifications/delivery/notification-delivery.worker";
import { webhookRoutedForType } from "@/services/notifications/delivery/notification-webhook.service";
import { parseMutedNotificationTypes } from "@/services/notifications/preferences/notification-mute.utils";
import { preloadPushDeliveryTargets } from "@/services/notifications/push/push-delivery.service";
import { DomainError } from "@/utils/errors/domain.errors";

import {
	createDeliveryDecisionTemplate,
	decideDeliveryActionFromTemplate,
	type DeliveryDecision,
	readNotificationDeliverySettings,
} from "./notification-delivery.policy";

/** A fan-out recipient with its delivery preferences already loaded. */
export interface FanoutRecipient {
	userId: string;
	profileId?: string | undefined;
	mutedTypes: string[];
	/** The text stored for this recipient, after `beforeNotificationCreate` may have changed it. */
	content: { title: string; message: string | null; data: Record<string, unknown> };
}

/** The service operations a fan-out reuses, injected to keep the notification service small. */
export interface FanoutHooks {
	assertProfileBelongsToUser(userId: string, profileId?: string): Promise<void>;
	/** Runs `beforeNotificationCreate` for one recipient's notification; null when a plugin muted it. */
	beforeCreate(draft: NotificationDraft): Promise<NotificationCreationCandidate | null>;
	pluginNotificationSlots(pluginId: string): Promise<number>;
	emitLive(event: FanoutEvent, mutedTypes: readonly string[]): void;
	nudgeDeliveries(): void;
	invalidateForBatch(recipients: readonly FanoutRecipient[]): void;
}

/** One created notification as seen by plugin listeners, channels and realtime clients. */
export interface FanoutEvent {
	id: string;
	userId: string;
	profileId?: string | undefined;
	type: string;
	title: string;
	message: string | null;
	link: string | null;
	data: Record<string, unknown>;
	sourcePluginId?: string | null | undefined;
}

type NotificationRow = Parameters<typeof notificationsRepository.create>[0];
interface FanoutOptions {
	sourcePluginId?: string | undefined;
	skipOwnershipCheck?: boolean | undefined;
}

interface PreparedFanout {
	rows: NotificationRow[];
	recipients: FanoutRecipient[];
	firstFailure?: Error | undefined;
}

interface InsertedFanout {
	created: Array<{ id: string; recipient: FanoutRecipient; decision: DeliveryDecision }>;
	firstFailure?: Error | undefined;
}

function asError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

/** Consumes one daily slot per stored row; throws the stable quota error when none remain. */
function reservePluginSlot(pluginId: string | undefined, quota: { remaining: number }): void {
	if (!pluginId) return;
	if (quota.remaining <= 0) throw pluginNotificationQuotaError(pluginId);
	quota.remaining--;
}

/**
 * Checks one recipient (ownership, then the create hook for its own notification). Returns the text to store, or null
 * when a plugin muted it for this recipient; a muted notification is not stored or counted against the quota.
 */
async function admitRecipient(
	hooks: FanoutHooks,
	userId: string,
	profileId: string | undefined,
	notification: Omit<CreateNotification, "userId">,
	options: FanoutOptions | undefined,
): Promise<NotificationCreationCandidate | null> {
	if (!options?.skipOwnershipCheck) await hooks.assertProfileBelongsToUser(userId, profileId);

	return await hooks.beforeCreate({
		userId,
		profileId,
		type: notification.type,
		title: notification.title,
		message: notification.message,
		data: notification.data,
	});
}

/** Validates each recipient, runs the create hook for its notification and builds the rows for one batched INSERT. */
async function prepareFanout(
	hooks: FanoutHooks,
	userIds: readonly string[],
	notification: Omit<CreateNotification, "userId">,
	options: FanoutOptions | undefined,
	pluginSlots: number,
): Promise<PreparedFanout> {
	const profileId = notification.profileId ?? undefined;
	// Account-level notifications have no profile to mute them; the single create()
	// path behaves the same way and must not be made stricter here.
	let preferences = new Map<string, string>();
	if (profileId !== undefined) {
		preferences = await notificationsRepository.findMutePreferencesByUserIds(userIds, profileId);
	}
	const rows: NotificationRow[] = [];
	const recipients: FanoutRecipient[] = [];
	let firstFailure: Error | undefined;
	const now = new Date();
	const quota = { remaining: pluginSlots };

	for (const userId of userIds) {
		try {
			const candidate = await admitRecipient(hooks, userId, profileId, notification, options);
			if (candidate === null) continue;
			const content = { title: candidate.title, message: candidate.message ?? null, data: candidate.data ?? {} };
			// The quota is consumed per stored row, exactly as the per-recipient
			// `create()` path did, so one fan-out cannot overshoot the daily cap.
			reservePluginSlot(options?.sourcePluginId, quota);
			rows.push({
				id: Bun.randomUUIDv7(),
				userId,
				profileId: profileId ?? null,
				type: notification.type,
				...content,
				link: notification.link ?? null,
				sourcePluginId: options?.sourcePluginId ?? null,
				createdAt: now,
				updatedAt: now,
			});
			recipients.push({
				userId,
				...(profileId === undefined ? {} : { profileId }),
				mutedTypes: profileId === undefined ? [] : parseMutedNotificationTypes(preferences.get(userId)),
				content,
			});
		} catch (error) {
			firstFailure ??= asError(error);
		}
	}

	return { rows, recipients, ...(firstFailure === undefined ? {} : { firstFailure }) };
}

/** Inserts the batch with its delivery rows, falling back to one row per recipient so a bad row cannot discard the rest. */
async function insertFanout(
	rows: readonly NotificationRow[],
	recipients: readonly FanoutRecipient[],
	decisions: readonly DeliveryDecision[],
	deliveries: readonly NotificationDeliveryInsert[],
): Promise<InsertedFanout> {
	const created: InsertedFanout["created"] = [];
	if (rows.length === 0) return { created };

	const deliveriesByNotification = new Map<string, NotificationDeliveryInsert[]>();
	for (const delivery of deliveries) {
		const owned = deliveriesByNotification.get(delivery.notificationId);
		if (owned) owned.push(delivery);
		else deliveriesByNotification.set(delivery.notificationId, [delivery]);
	}

	let firstFailure: Error | undefined;
	try {
		const ids = await notificationsRepository.createBatchWithDeliveries([...rows], deliveries);
		for (let i = 0; i < ids.length; i++) {
			const id = ids[i];
			const recipient = recipients[i];
			const decision = decisions[i];
			if (id && recipient && decision) created.push({ id, recipient, decision });
		}

		return { created };
	} catch (error) {
		firstFailure = asError(error);
	}

	// A multi-row INSERT is atomic: retry each recipient so one failing insert
	// leaves the others stored, as the per-recipient path does.
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		const recipient = recipients[i];
		const decision = decisions[i];
		if (!(row && recipient && decision)) continue;

		try {
			const id = await notificationsRepository.createWithDeliveries(row, row.id ? (deliveriesByNotification.get(row.id) ?? []) : []);
			created.push({ id, recipient, decision });
		} catch {
			// The batch failure above is the first one; keep its identity for the caller.
		}
	}

	return { created, firstFailure };
}

/** Emits the live events of every immediately delivered stored notification, then nudges the outbox drain. */
function dispatchFanout(
	hooks: FanoutHooks,
	created: InsertedFanout["created"],
	notification: Omit<CreateNotification, "userId">,
	options: FanoutOptions | undefined,
): Error | undefined {
	let firstFailure: Error | undefined;
	for (const { id, recipient, decision } of created) {
		if (decision.action !== "deliver") continue;
		try {
			hooks.emitLive(
				{
					id,
					userId: recipient.userId,
					profileId: recipient.profileId,
					type: notification.type,
					...recipient.content,
					link: notification.link ?? null,
					sourcePluginId: options?.sourcePluginId ?? null,
				},
				recipient.mutedTypes,
			);
		} catch (error) {
			firstFailure ??= asError(error);
		}
	}

	hooks.nudgeDeliveries();

	return firstFailure;
}

/** Collaborators the new-episode fan-out reuses from the notification service. */
export interface RecipientFanoutHooks {
	emitLive(event: FanoutEvent, mutedTypes: readonly string[]): void;
	nudgeDeliveries(): void;
	invalidateFor(userId: string, profileId?: string): void;
}

/** Stores one new-episode notification per recipient and emits the same live events for singles and digests. */
export async function createForRecipientsFanout(
	hooks: RecipientFanoutHooks,
	recipients: Array<{ userId: string; profileId: string }>,
	notification: { type: string; title: string; link: string; data: Record<string, unknown> },
): Promise<void> {
	const now = new Date();
	const items = recipients.map((recipient) => ({
		id: Bun.randomUUIDv7(),
		userId: recipient.userId,
		profileId: recipient.profileId,
		type: notification.type,
		// Text is rendered by the frontend from `type` + `data`; the server
		// persists only a stable key and the interpolation values.
		title: notification.title,
		message: null,
		link: notification.link,
		data: notification.data,
		createdAt: now,
		updatedAt: now,
	}));

	// Muted overrides for every recipient in one chunked query, not one read per recipient.
	// A profile without an override row parses the same as the fixed "" default: no mutes.
	const mutedPreferences = await notificationsRepository.findMutePreferencesByProfileIds(
		recipients.map((recipient) => recipient.profileId),
	);
	const settings = readNotificationDeliverySettings();
	// Push devices for the whole fan-out in one batched query, not one SELECT per recipient.
	const pushTargets = await preloadPushDeliveryTargets(recipients);
	const webhookRouted = webhookRoutedForType(notification.type, null);
	// One template anchored to the same shared `now` the rows above were stamped with.
	const template = createDeliveryDecisionTemplate({ type: notification.type, settings, now });
	const deliveries: NotificationDeliveryInsert[] = [];
	const events: FanoutEvent[] = [];
	const decisions: DeliveryDecision[] = [];
	const mutedByRecipient: string[][] = [];

	for (let i = 0; i < recipients.length; i++) {
		const recipient = recipients[i];
		const item = items[i];
		if (!(recipient && item)) continue;

		const event: FanoutEvent = {
			id: item.id,
			userId: recipient.userId,
			profileId: recipient.profileId,
			type: notification.type,
			title: notification.title,
			message: null,
			link: notification.link,
			data: notification.data,
			sourcePluginId: null,
		};
		const muted = parseMutedNotificationTypes(mutedPreferences.get(recipient.profileId));
		const decision = decideDeliveryActionFromTemplate(template, muted);
		events.push(event);
		decisions.push(decision);
		mutedByRecipient.push(muted);
		deliveries.push(
			...buildDeliveryRows({
				event,
				decision,
				pushTargets: decision.action === "deliver" && !muted.includes(notification.type) ? (pushTargets?.[i] ?? []) : [],
				webhookRouted,
				now,
			}),
		);
	}

	const ids = await notificationsRepository.createBatchWithDeliveries(items, deliveries);
	for (const recipient of recipients) hooks.invalidateFor(recipient.userId, recipient.profileId);

	for (let i = 0; i < ids.length; i++) {
		const event = events[i];
		const decision = decisions[i];
		const muted = mutedByRecipient[i];
		if (!(event && decision && muted) || decision.action !== "deliver") continue;

		hooks.emitLive(event, muted);
	}

	hooks.nudgeDeliveries();
}

/** The stable failure a plugin receives once its daily notification cap is reached. */
export function pluginNotificationQuotaError(pluginId: string): DomainError {
	const maxPerDay = serverConfig.plugins.notifications.maxPerDayPerPlugin;

	return new DomainError("validation", `Plugin '${pluginId}' exceeded the daily notification limit (${maxPerDay})`, {
		code: "plugin.notifications.rate_limited",
	});
}

/**
 * Stores one notification for every user through a single batched INSERT, one preference
 * query and one response-body invalidation per event. A failing recipient does not stop the
 * others; the first failure is rethrown after every user was tried.
 */
export async function createUserNotificationFanout(
	hooks: FanoutHooks,
	userIds: readonly string[],
	notification: Omit<CreateNotification, "userId">,
	options: FanoutOptions | undefined,
): Promise<number> {
	const ids = [...new Set(userIds)];

	let pluginSlots = Number.POSITIVE_INFINITY;
	if (options?.sourcePluginId) pluginSlots = await hooks.pluginNotificationSlots(options.sourcePluginId);

	const prepared = await prepareFanout(hooks, ids, notification, options, pluginSlots);

	// One template for the whole fanout: category, critical/digest flags, settings-disabled membership and the
	// quiet-hours delay are constant here; only the muted-category check varies per recipient. Push devices are
	// loaded for the whole fan-out in one batched query, not one SELECT per recipient.
	const template = createDeliveryDecisionTemplate({
		type: notification.type,
		sourcePluginId: options?.sourcePluginId ?? null,
		settings: readNotificationDeliverySettings(),
		now: new Date(),
	});
	const pushTargets = await preloadPushDeliveryTargets(prepared.recipients);
	const webhookRouted = webhookRoutedForType(notification.type, options?.sourcePluginId ?? null);
	const now = new Date();
	const decisions: DeliveryDecision[] = [];
	const deliveries: NotificationDeliveryInsert[] = [];
	for (let i = 0; i < prepared.recipients.length; i++) {
		const recipient = prepared.recipients[i];
		const row = prepared.rows[i];
		const fallback: DeliveryDecision = { action: "drop", delayMs: 0 };
		const decision = recipient ? decideDeliveryActionFromTemplate(template, recipient.mutedTypes) : fallback;
		decisions.push(decision);
		if (!(recipient && row?.id)) continue;

		deliveries.push(
			...buildDeliveryRows({
				event: {
					id: row.id,
					userId: recipient.userId,
					profileId: recipient.profileId,
					type: notification.type,
					...recipient.content,
					link: notification.link ?? null,
					sourcePluginId: options?.sourcePluginId ?? null,
				},
				decision,
				pushTargets: decision.action === "deliver" && !recipient.mutedTypes.includes(notification.type) ? (pushTargets?.[i] ?? []) : [],
				webhookRouted,
				now,
			}),
		);
	}

	const inserted = await insertFanout(prepared.rows, prepared.recipients, decisions, deliveries);
	hooks.invalidateForBatch(prepared.recipients);
	const dispatchFailure = dispatchFanout(hooks, inserted.created, notification, options);

	const firstFailure = prepared.firstFailure ?? inserted.firstFailure ?? dispatchFailure;
	if (firstFailure) throw firstFailure;

	return inserted.created.length;
}

/** The distinct profiles behind a set of viewer and default-list rows. */
export function collectRecipients(
	items: Array<{ userId: string; profileId: string | null }>,
): Map<string, { userId: string; profileId: string }> {
	const recipients = new Map<string, { userId: string; profileId: string }>();
	for (const item of items) {
		if (item.profileId && item.userId && !recipients.has(item.profileId)) {
			recipients.set(item.profileId, { userId: item.userId, profileId: item.profileId });
		}
	}

	return recipients;
}

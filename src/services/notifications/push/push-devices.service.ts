import type { PushDevice, PushDeviceListResponse, PushDeviceRegistration, RegisterPushDeviceRequest } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { type PushDeviceRow, pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { type DatabaseTransaction, unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { assertUserId, DomainError } from "@/utils/errors/domain.errors";

/** Most phones one account may register. A registration beyond it is refused; no device is evicted to make room. */
export const MAX_PUSH_DEVICES_PER_USER = 10;

function toPushDevice(row: PushDeviceRow): PushDevice {
	return {
		id: row.id,
		platform: row.platform,
		appVersion: row.appVersion,
		deviceName: row.deviceName,
		profileId: row.profileId,
		createdAt: row.createdAt.toISOString(),
		lastSeenAt: row.lastSeenAt.toISOString(),
	};
}

function assertPushEnabled(): void {
	if (systemSettingsStore.get("notifications.pushEnabled")) return;

	throw new DomainError("forbidden", "Push notifications are disabled on this server", { code: "notifications.push_disabled" });
}

async function assertProfileOwned(userId: string, profileId: string): Promise<void> {
	const profile = await profilesRepository.findByUserAndId(userId, profileId);
	if (profile) return;

	throw new DomainError("forbidden", "Push device profile does not belong to the user", {
		code: "profile.not_owned",
		params: { profileId, userId },
	});
}

async function assertRoomForDevice(userId: string, tx: DatabaseTransaction): Promise<void> {
	const count = await pushDevicesRepository.countForUser(userId, tx);
	if (count < MAX_PUSH_DEVICES_PER_USER) return;

	throw new DomainError("conflict", "The account already has the maximum number of push devices", {
		code: "notifications.push_device_limit",
		params: { limit: MAX_PUSH_DEVICES_PER_USER },
	});
}

function requireRow(row: PushDeviceRow | undefined): PushDeviceRow {
	if (row) return row;

	throw new DomainError("internal", "Push device was not stored", { code: "notifications.push_device_save_failed" });
}

/**
 * Registers the phone's token for the account. A token the caller already holds is updated in place (same device id).
 * A token registered by another account is refused: the token alone proves nothing about who owns the phone, so it
 * must not move an account's notification channel to whoever sends it. The device is unregistered on the phone
 * (or swept once its account has no live session) before another account can register it.
 */
export async function registerPushDevice(
	userId: string | undefined,
	body: RegisterPushDeviceRequest,
	sessionId?: string,
): Promise<PushDeviceRegistration> {
	assertUserId(userId);
	assertPushEnabled();
	const profileId = body.profileId ?? null;
	if (profileId) await assertProfileOwned(userId, profileId);

	return await unitOfWorkRepository.run(async (tx) => {
		const now = new Date();
		const values = {
			platform: body.platform,
			appVersion: body.appVersion ?? null,
			deviceName: body.deviceName ?? null,
			profileId,
			sessionId: sessionId ?? null,
			failureCount: 0,
			lastFailureAt: null,
			lastSeenAt: now,
			updatedAt: now,
		};
		const existing = await pushDevicesRepository.findByToken(body.token, tx);
		if (existing?.userId === userId) {
			const row = requireRow(await pushDevicesRepository.update(existing.id, values, tx));

			return { device: toPushDevice(row), created: false };
		}
		// The token belongs to another account: never move it. The caller would otherwise take over that
		// account's notifications on a phone it does not own, and the owner would silently stop receiving them.
		if (existing) {
			throw new DomainError("conflict", "The push token is already registered to another account", {
				code: "conflict",
			});
		}

		await assertRoomForDevice(userId, tx);

		const row = await pushDevicesRepository.insert({ ...values, userId, token: body.token, createdAt: now }, tx);

		return { device: toPushDevice(row), created: true };
	});
}

/** Removes one device of the caller. Another account's device id is reported as missing, so it is never revealed. */
export async function unregisterPushDevice(userId: string | undefined, deviceId: string): Promise<{ success: true }> {
	assertUserId(userId);
	const removed = await pushDevicesRepository.deleteForUser(deviceId, userId);
	if (!removed) {
		throw new DomainError("not_found", "Push device is not registered to this account", {
			code: "notifications.device_not_found",
			params: { deviceId },
		});
	}

	return { success: true };
}

/** The caller's devices. Tokens are never returned. */
export async function listPushDevices(userId: string | undefined): Promise<PushDeviceListResponse> {
	assertUserId(userId);
	const rows = await pushDevicesRepository.listForUser(userId);

	return { data: rows.map((row) => toPushDevice(row)) };
}

export const pushDevicesService = {
	register: registerPushDevice,
	unregister: unregisterPushDevice,
	list: listPushDevices,
};

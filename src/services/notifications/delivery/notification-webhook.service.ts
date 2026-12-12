import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import type { NotificationEvent } from "@/services/notifications/core/notifications.service";
import { categoryForNotification, isCriticalNotification } from "@/services/notifications/preferences/notification-categories.policy";
import { detachCatching } from "@/utils/async/promise.utils";
import { createHmac } from "@/utils/crypto/crypto.utils";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { guardedFetch } from "@/utils/http/url-guard.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { sanitizeLogValue } from "@/utils/logging/sanitize.utils";

const logger = createLogger("NotificationWebhook");
const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_ROUTED_TYPES = 64;

/** Test seam for the one outbound call; production always uses the SSRF guard. */
export const webhookTransport = { fetch: guardedFetch };

export const WEBHOOK_URL_KEY = "notifications.webhookUrl";
export const WEBHOOK_TYPES_KEY = "notifications.webhookTypes";
export const WEBHOOK_SECRET_KEY = "notifications.webhookSecretEncrypted";

export interface WebhookConfigView {
	url: string;
	types: string[];
	hasSecret: boolean;
}

function parseTypes(raw: string): string[] {
	return raw
		.split(",")
		.map((value) => value.trim())
		.filter((value) => value.length > 0)
		.slice(0, MAX_ROUTED_TYPES);
}

/** The secret is never returned; only whether one is configured. */
export function getWebhookConfig(): WebhookConfigView {
	return {
		url: systemSettingsStore.get(WEBHOOK_URL_KEY),
		types: parseTypes(systemSettingsStore.get(WEBHOOK_TYPES_KEY)),
		hasSecret: systemSettingsStore.get(WEBHOOK_SECRET_KEY).length > 0,
	};
}

/** Persists the routing configuration; an empty secret keeps the existing one. */
export async function setWebhookConfig(
	input: {
		url: string;
		types: readonly string[];
		secret?: string | undefined;
	},
	context?: AdminAuditContext,
): Promise<WebhookConfigView> {
	const url = input.url.trim();
	if (url.length > 0) {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch (error) {
			throw new DomainError("validation", "Notification webhook URL is invalid", {
				code: "notifications.webhook_url_invalid",
				cause: error,
			});
		}
		if (parsed.protocol !== "https:") {
			throw new DomainError("validation", "Notification webhook URL must use HTTPS", { code: "notifications.webhook_url_invalid" });
		}
	}

	const types = [...new Set(input.types.map((type) => type.trim()).filter((type) => type.length > 0))].slice(0, MAX_ROUTED_TYPES);
	const updates: Record<string, string> = {
		[WEBHOOK_URL_KEY]: url,
		[WEBHOOK_TYPES_KEY]: types.join(","),
	};
	if (input.secret !== undefined) {
		updates[WEBHOOK_SECRET_KEY] = input.secret.length > 0 ? encryptSecret(input.secret, env.BETTER_AUTH_SECRET) : "";
	}
	await systemSettingsService.updateSettings(updates, context);

	return getWebhookConfig();
}

/**
 * Critical server notices are always routed once a webhook is enabled; a type
 * list only narrows the optional notifications. Payloads carry no `data` blob,
 * so arbitrary notification attributes cannot smuggle values to the endpoint.
 */
export function shouldRouteToWebhook(event: NotificationEvent, types: readonly string[]): boolean {
	if (types.length === 0) return false;
	const category = categoryForNotification(event.type, event.sourcePluginId);
	if (isCriticalNotification(event.type, category)) return true;

	return types.includes(event.type);
}

/** Signed, SSRF-guarded delivery. Failures are logged with sanitized values. */
export async function dispatchWebhook(event: NotificationEvent): Promise<void> {
	const { url, types } = getWebhookConfig();
	if (!shouldRouteToWebhook(event, types)) return;

	const encrypted = systemSettingsStore.get(WEBHOOK_SECRET_KEY);
	const secret = encrypted.length > 0 ? decryptSecret(encrypted, env.BETTER_AUTH_SECRET) : null;
	const body = JSON.stringify({
		id: event.id,
		type: event.type,
		title: event.title,
		message: event.message,
		link: event.link,
		userId: event.userId,
		profileId: event.profileId ?? null,
		sourcePluginId: event.sourcePluginId ?? null,
		sentAt: new Date().toISOString(),
	});
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (secret) {
		const timestamp = String(Date.now());
		const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
		headers["x-reelvault-timestamp"] = timestamp;
		headers["x-reelvault-signature"] = `sha256=${signature}`;
	}

	const response = await webhookTransport.fetch(url, {
		method: "POST",
		headers,
		body,
		// Fresh connection per delivery: a pooled idle socket the peer has just
		// closed fails the reused POST with ECONNRESET, which fetch never retries.
		keepalive: false,
		signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
	});
	if (!response.ok) {
		throw new DomainError("internal", "Notification webhook delivery failed", {
			code: "notifications.webhook_delivery_failed",
			params: { status: response.status },
		});
	}
}

/** Best-effort fire-and-forget wrapper with redacted logging. */
export function dispatchWebhookCatching(event: NotificationEvent): void {
	detachCatching(dispatchWebhook(event), (error) => {
		logger.warn("Notification webhook delivery failed", { error: sanitizeLogValue(error), type: event.type });
	});
}

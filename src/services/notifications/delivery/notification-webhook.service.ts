import { env } from "@/config/env.config";
import { revisionMemo } from "@/config/settings-revision.cache";
import { systemSettingsStore } from "@/config/system-settings.store";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import type { NotificationEvent } from "@/services/notifications/core/notifications.service";
import { categoryForNotification, isCriticalNotification } from "@/services/notifications/preferences/notification-categories.policy";
import { createHmac } from "@/utils/crypto/crypto.utils";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { guardedFetch } from "@/utils/http/url-guard.utils";
import { isRedactedUrlMarker, redactUrlSecret } from "@/utils/logging/sanitize.utils";

const WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_ROUTED_TYPES = 64;
/** Associated data binding the stored webhook secret to its one field. */
const WEBHOOK_SECRET_CONTEXT = "webhook-secret";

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

interface MemoizedWebhookConfig {
	url: string;
	/** Parsed list as stored (duplicates kept) so the config view is unchanged; routing uses `typeSet`. */
	types: string[];
	typeSet: ReadonlySet<string>;
	encryptedSecret: string;
	/** Undefined until a routed dispatch decrypts it for this revision; null when no secret is configured. */
	plaintextSecret: string | null | undefined;
}

/**
 * One entry keyed by the settings revision: any settings write replaces it, so a
 * decrypted secret never outlives the write that replaced it. Building the entry
 * never decrypts — see `plaintextSecretFor`.
 */
const memoizedWebhookConfig = revisionMemo((): MemoizedWebhookConfig => {
	const types = parseTypes(systemSettingsStore.get(WEBHOOK_TYPES_KEY));
	return {
		url: systemSettingsStore.get(WEBHOOK_URL_KEY),
		types,
		typeSet: new Set(types),
		encryptedSecret: systemSettingsStore.get(WEBHOOK_SECRET_KEY),
		plaintextSecret: undefined,
	};
});

/** The URL path and the secret are never returned; only whether a secret is configured. */
export function getWebhookConfig(): WebhookConfigView {
	const config = memoizedWebhookConfig();
	return {
		url: redactUrlSecret(config.url),
		types: [...config.types],
		hasSecret: config.encryptedSecret.length > 0,
	};
}

/** Decrypts once per revision, only for an event already routed to the webhook. */
function plaintextSecretFor(config: MemoizedWebhookConfig): string | null {
	if (config.plaintextSecret !== undefined) return config.plaintextSecret;
	if (config.encryptedSecret.length === 0) {
		config.plaintextSecret = null;
		return null;
	}
	config.plaintextSecret = decryptSecret(config.encryptedSecret, env.BETTER_AUTH_SECRET, { context: WEBHOOK_SECRET_CONTEXT });
	return config.plaintextSecret;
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
	const storedUrl = systemSettingsStore.get(WEBHOOK_URL_KEY);
	const keepStoredUrl = url.length > 0 && isRedactedUrlMarker(url) && url === redactUrlSecret(storedUrl);
	if (url.length > 0 && !keepStoredUrl) {
		if (isRedactedUrlMarker(url)) {
			throw new DomainError("validation", "Notification webhook URL is invalid", {
				code: "notifications.webhook_url_invalid",
				params: { reason: "redacted_marker" },
			});
		}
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
		[WEBHOOK_TYPES_KEY]: types.join(","),
	};
	if (!keepStoredUrl) updates[WEBHOOK_URL_KEY] = url;
	if (input.secret !== undefined) {
		if (input.secret.length > 0) {
			updates[WEBHOOK_SECRET_KEY] = encryptSecret(input.secret, env.BETTER_AUTH_SECRET, { context: WEBHOOK_SECRET_CONTEXT });
		} else {
			updates[WEBHOOK_SECRET_KEY] = "";
		}
	}
	await systemSettingsService.updateSettings(updates, context);

	return getWebhookConfig();
}

function shouldRouteWithSet(event: NotificationEvent, typeSet: ReadonlySet<string>): boolean {
	const category = categoryForNotification(event.type, event.sourcePluginId);
	if (isCriticalNotification(event.type, category)) return true;
	if (typeSet.size === 0) return false;

	return typeSet.has(event.type);
}

/** With no types selected only an explicitly configured webhook URL enables delivery (for critical alerts). */
function hasEmptySelectionWithNoUrl(config: MemoizedWebhookConfig): boolean {
	return config.typeSet.size === 0 && config.url.trim().length === 0;
}

/**
 * Critical server notices are always routed once a webhook is enabled; a type
 * list only narrows the optional notifications. Payloads carry no `data` blob,
 * so arbitrary notification attributes cannot smuggle values to the endpoint.
 */
export function shouldRouteToWebhook(event: NotificationEvent, types: readonly string[] | ReadonlySet<string>): boolean {
	if (types instanceof Set) return shouldRouteWithSet(event, types);
	return shouldRouteWithSet(event, new Set(types));
}

/** Signed, SSRF-guarded delivery. Failures are logged with sanitized values. */
export async function dispatchWebhook(event: NotificationEvent): Promise<void> {
	const config = memoizedWebhookConfig();
	if (hasEmptySelectionWithNoUrl(config) || !shouldRouteWithSet(event, config.typeSet)) return;

	const secret = plaintextSecretFor(config);
	const now = new Date();
	const body = JSON.stringify({
		id: event.id,
		type: event.type,
		title: event.title,
		message: event.message,
		link: event.link,
		userId: event.userId,
		profileId: event.profileId ?? null,
		sourcePluginId: event.sourcePluginId ?? null,
		sentAt: now.toISOString(),
	});
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (secret) {
		// Canonical input `<unix-seconds>.<raw body>`, matching the SDK's
		// `webhookSignatureInput` (`@reelvault/sdk/plugin`): the timestamp is
		// signed together with the body. That helper is not in the released SDK
		// yet — import it once the next SDK release is bumped here. The header
		// names stay `x-reelvault-*`; the SDK verifier accepts them through its
		// `timestampHeader`/`signatureHeader` options.
		const timestamp = String(Math.floor(now.getTime() / 1000));
		const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
		headers["x-reelvault-timestamp"] = timestamp;
		headers["x-reelvault-signature"] = `sha256=${signature}`;
	}

	const response = await webhookTransport.fetch(config.url, {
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

/**
 * Whether a notification of this type reaches the webhook under the current routing configuration, without
 * sending anything. The delivery outbox uses it to decide, in the notification's own transaction, whether a
 * webhook row is queued at all; `dispatchWebhook` re-checks at send time, so a configuration change between
 * enqueue and drain unroutes a queued row instead of sending it.
 */
export function webhookRoutedForType(type: string, sourcePluginId?: string | null): boolean {
	const minimal: NotificationEvent = {
		id: "",
		userId: "",
		type,
		title: "",
		message: null,
		link: null,
		data: {},
		sourcePluginId: sourcePluginId ?? undefined,
	};

	const config = memoizedWebhookConfig();
	if (hasEmptySelectionWithNoUrl(config)) return false;

	return shouldRouteWithSet(minimal, config.typeSet);
}

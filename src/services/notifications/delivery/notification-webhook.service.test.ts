import { afterEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { NotificationEvent } from "@/services/notifications/core/notifications.service";
import { decryptSecret, encryptSecret } from "@/utils/crypto/secret-crypto.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import {
	dispatchWebhook,
	getWebhookConfig,
	setWebhookConfig,
	shouldRouteToWebhook,
	WEBHOOK_SECRET_KEY,
	WEBHOOK_TYPES_KEY,
	WEBHOOK_URL_KEY,
	webhookRoutedForType,
	webhookTransport,
} from "./notification-webhook.service";

const { client } = useTestDatabase();
const stubs: MethodStub[] = [];

const event: NotificationEvent = {
	id: "notification-1",
	userId: "user-1",
	type: "new_episode",
	title: "New episode",
	message: "A new episode is ready",
	link: "/watch/1",
	data: { apiKey: "do-not-send", nested: { token: "secret" } },
};

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

interface CapturedWebhookCall {
	url: string;
	init: RequestInit;
}

function captureWebhookCalls(): CapturedWebhookCall[] {
	const captured: CapturedWebhookCall[] = [];
	stubs.push(
		stubMethod(webhookTransport, "fetch", (url: string, init: RequestInit) => {
			captured.push({ url, init });
			return Promise.resolve(new Response("ok", { status: 200 }));
		}),
	);
	return captured;
}

function configureWebhook(input: { types: string; secret?: string | null | undefined }): void {
	systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
	systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, input.types);
	const secret = input.secret ? encryptSecret(input.secret, env.BETTER_AUTH_SECRET) : "";
	systemSettingsStore.setRuntimeValue(WEBHOOK_SECRET_KEY, secret);
}

function bodyText(init: RequestInit | undefined): string {
	return typeof init?.body === "string" ? init.body : "";
}

/** HMAC-SHA256 over `<unix-seconds timestamp>.<body>` with the given secret, per the signing scheme. */
function signatureMatches(secret: string, init: RequestInit | undefined): boolean {
	if (!init) return false;
	const headers = init.headers as Record<string, string>;
	const body = typeof init.body === "string" ? init.body : "";
	const expected = `sha256=${new Bun.CryptoHasher("sha256", secret).update(`${headers["x-reelvault-timestamp"]}.${body}`).digest("hex")}`;
	return headers["x-reelvault-signature"] === expected;
}

const RealDate = Date;

/** Replaces the clock with one advancing one millisecond per read, so a second read lands on the next millisecond. */
function installAdvancingClock(values: readonly number[]): void {
	let index = 0;
	const next = (): number => values[Math.min(index++, values.length - 1)] ?? 0;
	class AdvancingDate extends RealDate {
		constructor(...args: [] | [number]) {
			super(args[0] ?? next());
		}
		static override now(): number {
			return next();
		}
	}
	Reflect.set(globalThis, "Date", AdvancingDate);
	stubs.push({
		calls: [],
		restore: () => {
			Reflect.set(globalThis, "Date", RealDate);
		},
	});
}

test("routing only delivers listed optional types", () => {
	expect(shouldRouteToWebhook(event, [])).toBe(false);
	expect(shouldRouteToWebhook(event, ["new_episode"])).toBe(true);
	expect(shouldRouteToWebhook(event, ["library_added"])).toBe(false);
});

test("critical server notices are always routed once the webhook is enabled", () => {
	const critical: NotificationEvent = { ...event, type: "backup_stale" };

	expect(shouldRouteToWebhook(critical, ["new_episode"])).toBe(true);
});

test("the signing secret is stored encrypted and never returned by a config read", async () => {
	const view = await setWebhookConfig({
		url: "https://hooks.example.com/notify",
		types: ["new_episode", "backup_stale"],
		secret: "signing-secret",
	});

	expect(view).toEqual({
		url: "https://hooks.example.com/[REDACTED]",
		types: ["new_episode", "backup_stale"],
		hasSecret: true,
	});
	const row = client()
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, WEBHOOK_SECRET_KEY))
		.get();
	expect(row?.value).not.toContain("signing-secret");
	expect(decryptSecret(String(row?.value), env.BETTER_AUTH_SECRET, { context: "webhook-secret" })).toBe("signing-secret");
});

test("writing a redacted webhook URL view back keeps the stored URL for delivery", async () => {
	const realUrl = "https://hooks.example.com/services/T000/B000/secret";
	await setWebhookConfig({ url: realUrl, types: ["new_episode"] });
	const view = getWebhookConfig();
	expect(view.url).toBe("https://hooks.example.com/[REDACTED]");

	await setWebhookConfig({ url: view.url, types: ["new_episode"] });
	const row = client()
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, WEBHOOK_URL_KEY))
		.get();
	const captured = captureWebhookCalls();
	await dispatchWebhook(event);

	expect(row?.value).toBe(realUrl);
	expect(captured[0]?.url).toBe(realUrl);
});

test("refuses a redacted webhook URL marker that does not match the stored URL", async () => {
	const realUrl = "https://hooks.example.com/services/T000/secret";
	await setWebhookConfig({ url: realUrl, types: ["new_episode"] });

	await expect(setWebhookConfig({ url: "https://other.example.com/[REDACTED]", types: ["new_episode"] })).rejects.toMatchObject({
		code: "notifications.webhook_url_invalid",
	});
	const row = client()
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, WEBHOOK_URL_KEY))
		.get();
	expect(row?.value).toBe(realUrl);
});

test("a new real webhook URL replaces the stored value and is redacted in the view", async () => {
	await setWebhookConfig({ url: "https://hooks.example.com/old/secret", types: [] });

	const view = await setWebhookConfig({ url: "https://hooks.example.com/new/secret", types: [] });

	expect(view.url).toBe("https://hooks.example.com/[REDACTED]");
	const row = client()
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, WEBHOOK_URL_KEY))
		.get();
	expect(row?.value).toBe("https://hooks.example.com/new/secret");
});

test("an insecure webhook URL is refused", async () => {
	await expect(setWebhookConfig({ url: "http://hooks.example.com", types: [] })).rejects.toMatchObject({
		code: "notifications.webhook_url_invalid",
	});
});

test("the dispatched payload is signed, HTTPS-guarded and carries no sensitive data blob", async () => {
	stubs.push(
		stubMethod(webhookTransport, "fetch", (url: string, init: RequestInit) => {
			expect(url).toBe("https://hooks.example.com/notify");
			expect(init.method).toBe("POST");
			const signature = (init.headers as Record<string, string>)["x-reelvault-signature"];
			expect(signature?.startsWith("sha256=")).toBe(true);
			const body = typeof init.body === "string" ? init.body : "";
			expect(body).toContain("notification-1");
			expect(body).not.toContain("do-not-send");

			return Promise.resolve(new Response("ok", { status: 200 }));
		}),
	);
	systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
	systemSettingsStore.setRuntimeValue("notifications.webhookTypes", "new_episode");
	systemSettingsStore.setRuntimeValue(WEBHOOK_SECRET_KEY, encryptSecret("signing-secret", env.BETTER_AUTH_SECRET));

	await dispatchWebhook(event);
});

test("a webhook delivery opens a fresh connection instead of reusing a pooled one", async () => {
	let capturedInit: RequestInit | undefined;
	stubs.push(
		stubMethod(webhookTransport, "fetch", (_url: string, init: RequestInit) => {
			capturedInit = init;
			return Promise.resolve(new Response("ok", { status: 200 }));
		}),
	);
	systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "https://hooks.example.com/notify");
	systemSettingsStore.setRuntimeValue("notifications.webhookTypes", "new_episode");

	await dispatchWebhook(event);

	expect(capturedInit?.keepalive).toBe(false);
});

test("a type Set routes listed and critical types and refuses unlisted ones", () => {
	const types = new Set([
		"library_added",
		"download_completed",
		"update_available",
		"notification_digest",
		"new_episode_digest",
		"library_added_digest",
		"playback_started",
		"custom_alpha",
		"custom_beta",
		"custom_gamma",
		"custom_delta",
		"new_episode",
	]);

	expect(shouldRouteToWebhook(event, types)).toBe(true);
	expect(shouldRouteToWebhook({ ...event, type: "download_failed" }, types)).toBe(false);
	expect(shouldRouteToWebhook(event, new Set<string>())).toBe(false);
	expect(shouldRouteToWebhook({ ...event, type: "backup_stale" }, new Set<string>())).toBe(true);
	expect(shouldRouteToWebhook({ ...event, type: "backup_stale" }, new Set(["library_added"]))).toBe(true);
});

test("a dispatch delivers the sixty-fourth listed type and refuses the sixty-fifth", async () => {
	const stored = [...Array.from({ length: 63 }, (_, index) => `t${index}`), "new_episode", "overflow_type"].join(",");
	configureWebhook({ types: stored, secret: null });
	const captured = captureWebhookCalls();

	await dispatchWebhook(event);
	expect(captured).toHaveLength(1);
	expect(captured[0]?.url).toBe("https://hooks.example.com/notify");
	expect(bodyText(captured[0]?.init)).toContain('"type":"new_episode"');
	expect(getWebhookConfig().types).toHaveLength(64);
	expect(getWebhookConfig().types[63]).toBe("new_episode");

	await dispatchWebhook({ ...event, type: "overflow_type" });
	expect(captured).toHaveLength(1);
});

test("a changed signing secret signs the next routed dispatch", async () => {
	configureWebhook({ types: "new_episode", secret: "first-secret" });
	const captured = captureWebhookCalls();

	await dispatchWebhook(event);
	expect(signatureMatches("first-secret", captured[0]?.init)).toBe(true);
	expect(signatureMatches("second-secret", captured[0]?.init)).toBe(false);

	systemSettingsStore.setRuntimeValue(WEBHOOK_SECRET_KEY, encryptSecret("second-secret", env.BETTER_AUTH_SECRET));
	await dispatchWebhook(event);
	expect(captured).toHaveLength(2);
	expect(signatureMatches("second-secret", captured[1]?.init)).toBe(true);
	expect(signatureMatches("first-secret", captured[1]?.init)).toBe(false);
});

test("an unrelated settings write forces a re-read on the next routed dispatch", async () => {
	configureWebhook({ types: "new_episode", secret: "first-secret" });
	const captured = captureWebhookCalls();
	await dispatchWebhook(event);

	const realGet = systemSettingsStore.get.bind(systemSettingsStore);
	const getStub = stubMethod(systemSettingsStore, "get", (key: string) => realGet(key));
	stubs.push(getStub);
	systemSettingsStore.setRuntimeValue("stream.maxSessions", 7);
	await dispatchWebhook(event);

	expect(captured).toHaveLength(2);
	expect(signatureMatches("first-secret", captured[1]?.init)).toBe(true);
	expect(getStub.calls.map((call) => String(call[0])).toSorted()).toEqual([
		"notifications.webhookSecretEncrypted",
		"notifications.webhookTypes",
		"notifications.webhookUrl",
	]);
});

test("an unrouted dispatch leaves a malformed signing secret untouched", async () => {
	configureWebhook({ types: "new_episode", secret: null });
	systemSettingsStore.setRuntimeValue(WEBHOOK_SECRET_KEY, "garbage-not-encrypted");
	const captured = captureWebhookCalls();
	const unrouted: NotificationEvent = { ...event, type: "library_added" };

	await expect(dispatchWebhook(unrouted)).resolves.toBeUndefined();
	expect(captured).toEqual([]);
	expect(getWebhookConfig()).toEqual({
		url: "https://hooks.example.com/[REDACTED]",
		types: ["new_episode"],
		hasSecret: true,
	});
	await expect(dispatchWebhook(event)).rejects.toMatchObject({ category: "internal", code: "secret.unsupported_payload" });
	expect(captured).toEqual([]);
	await expect(dispatchWebhook(unrouted)).resolves.toBeUndefined();
	await expect(dispatchWebhook(event)).rejects.toMatchObject({ category: "internal", code: "secret.unsupported_payload" });
});

test("a malformed stored type list appears parsed in the config view", () => {
	configureWebhook({ types: "  new_episode ,, library_added , ,new_episode,  backup_stale  ,", secret: null });

	expect(getWebhookConfig()).toEqual({
		url: "https://hooks.example.com/[REDACTED]",
		types: ["new_episode", "library_added", "new_episode", "backup_stale"],
		hasSecret: false,
	});
});

test("an unrouted type queues no webhook delivery row", () => {
	configureWebhook({ types: "", secret: null });

	expect(webhookRoutedForType(event.type, null)).toBe(false);
});

test("critical alerts deliver to a configured URL even when no webhook types are selected", async () => {
	configureWebhook({ types: "", secret: null });
	expect(webhookRoutedForType("backup_stale", null)).toBe(true);
	const captured = captureWebhookCalls();

	await dispatchWebhook({ ...event, type: "backup_stale" });

	expect(captured).toHaveLength(1);
	expect(bodyText(captured[0]?.init)).toContain('"type":"backup_stale"');
});

test("critical alerts queue no webhook delivery when no URL is set", () => {
	systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "");
	systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, "");

	expect(webhookRoutedForType("backup_stale", null)).toBe(false);
});

test("a routed dispatch with an empty URL still attempts the delivery to the empty URL", async () => {
	systemSettingsStore.setRuntimeValue(WEBHOOK_URL_KEY, "");
	systemSettingsStore.setRuntimeValue(WEBHOOK_TYPES_KEY, "new_episode");
	const captured = captureWebhookCalls();

	await dispatchWebhook(event);

	expect(captured[0]?.url).toBe("");
	expect(captured[0]?.init.method).toBe("POST");
	expect(bodyText(captured[0]?.init)).toContain('"type":"new_episode"');
});

test("a unicode signing secret signs the routed payload", async () => {
	configureWebhook({ types: "new_episode", secret: "sëcrèt-🔐-秘密-✓" });
	const captured = captureWebhookCalls();

	await dispatchWebhook({ ...event, title: "Épisode 🔐 秘密", message: "メッセージ ✓" });

	expect(captured).toHaveLength(1);
	expect(signatureMatches("sëcrèt-🔐-秘密-✓", captured[0]?.init)).toBe(true);
	expect(bodyText(captured[0]?.init)).toContain("メッセージ ✓");
});

test("the sentAt field and the signature timestamp name the same second when the clock crosses a millisecond between reads", async () => {
	configureWebhook({ types: "new_episode", secret: "signing-secret" });
	const captured = captureWebhookCalls();
	installAdvancingClock([1735689599999, 1735689600000]);

	await dispatchWebhook(event);

	expect(captured).toHaveLength(1);
	const headers = captured[0]?.init.headers as Record<string, string>;
	expect(headers["x-reelvault-timestamp"]).toBe("1735689599");
	expect(bodyText(captured[0]?.init)).toContain('"sentAt":"2024-12-31T23:59:59.999Z"');
	expect(signatureMatches("signing-secret", captured[0]?.init)).toBe(true);
});

test("the sentAt field and the signature timestamp carry the pinned second on a steady clock", async () => {
	configureWebhook({ types: "new_episode", secret: "signing-secret" });
	const captured = captureWebhookCalls();
	installAdvancingClock([1735689600000]);

	await dispatchWebhook(event);

	expect(captured).toHaveLength(1);
	const headers = captured[0]?.init.headers as Record<string, string>;
	expect(headers["x-reelvault-timestamp"]).toBe("1735689600");
	expect(bodyText(captured[0]?.init)).toContain('"sentAt":"2025-01-01T00:00:00.000Z"');
	expect(signatureMatches("signing-secret", captured[0]?.init)).toBe(true);
});

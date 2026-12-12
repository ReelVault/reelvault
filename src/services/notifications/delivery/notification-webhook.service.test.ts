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
	setWebhookConfig,
	shouldRouteToWebhook,
	WEBHOOK_SECRET_KEY,
	WEBHOOK_URL_KEY,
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
		url: "https://hooks.example.com/notify",
		types: ["new_episode", "backup_stale"],
		hasSecret: true,
	});
	const row = client()
		.select({ value: schema.systemSettings.value })
		.from(schema.systemSettings)
		.where(eq(schema.systemSettings.key, WEBHOOK_SECRET_KEY))
		.get();
	expect(row?.value).not.toContain("signing-secret");
	expect(decryptSecret(String(row?.value), env.BETTER_AUTH_SECRET)).toBe("signing-secret");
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

import { afterEach, expect, test } from "bun:test";

import { type RecordedFetch, stubFetch } from "../../../tests/helpers/fetch-stub.helper";
import { type ExpoPushMessage, sendExpoPushBatch } from "./expo-push.adapter";

const realFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = realFetch;
});

const MESSAGE: ExpoPushMessage = {
	to: "ExponentPushToken[device-a]",
	title: "ReelVault",
	body: "You have a new notification.",
	data: { notificationId: "notification-1", type: "new_episode", link: "/details/movie-1" },
	sound: "default",
};

function okTickets(count: number): Response {
	return Response.json({ data: Array.from({ length: count }, () => ({ status: "ok", id: "ticket" })) });
}

test("posts the messages as JSON to Expo's send endpoint and returns each ticket", async () => {
	const calls: RecordedFetch[] = stubFetch(() => Response.json({ data: [{ status: "ok", id: "ticket-1" }] }));

	const tickets = await sendExpoPushBatch([MESSAGE], new AbortController().signal);

	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject({ url: "https://exp.host/--/api/v2/push/send", method: "POST" });
	expect(await new Response(calls[0]?.body).json()).toEqual([
		{
			to: "ExponentPushToken[device-a]",
			title: "ReelVault",
			body: "You have a new notification.",
			data: { notificationId: "notification-1", type: "new_episode", link: "/details/movie-1" },
			sound: "default",
		},
	]);
	expect(tickets).toEqual([{ status: "ok", id: "ticket-1" }]);
});

test("accepts a batch of exactly one hundred messages in one request", async () => {
	const calls = stubFetch(() => okTickets(100));
	const batch = Array.from({ length: 100 }, () => MESSAGE);

	const tickets = await sendExpoPushBatch(batch, new AbortController().signal);

	expect(calls).toHaveLength(1);
	expect(tickets).toHaveLength(100);
});

test("refuses a batch above one hundred messages before any request is sent", async () => {
	const calls = stubFetch(() => okTickets(101));
	const batch = Array.from({ length: 101 }, () => MESSAGE);

	await expect(sendExpoPushBatch(batch, new AbortController().signal)).rejects.toMatchObject({
		category: "validation",
		code: "notifications.push_batch_too_large",
	});
	expect(calls).toHaveLength(0);
});

test("a rejected request is reported as a push request failure", async () => {
	stubFetch(() => new Response("unavailable", { status: 503 }));

	await expect(sendExpoPushBatch([MESSAGE], new AbortController().signal)).rejects.toMatchObject({
		category: "internal",
		code: "notifications.push_request_failed",
	});
});

test("a response that does not match the ticket shape is reported as an invalid response", async () => {
	stubFetch(() => Response.json({ data: "not-a-list" }));

	await expect(sendExpoPushBatch([MESSAGE], new AbortController().signal)).rejects.toMatchObject({
		category: "internal",
		code: "notifications.push_response_invalid",
	});
});

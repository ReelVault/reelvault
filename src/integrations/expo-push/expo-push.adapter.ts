import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { DomainError } from "@/utils/errors/domain.errors";

/** Expo's send endpoint. The push tokens of this server's phones are sent only here. */
export const EXPO_PUSH_ENDPOINT = "https://exp.host/--/api/v2/push/send";

/** Most messages one Expo send request accepts. */
export const EXPO_PUSH_MAX_MESSAGES = 100;

export interface ExpoPushMessage {
	/** An `ExponentPushToken[...]` or `ExpoPushToken[...]` value. */
	to: string;
	title: string;
	body: string;
	data: Record<string, unknown>;
	sound: "default";
}

const ExpoPushTicketSchema = Type.Union([
	Type.Object({ status: Type.Literal("ok"), id: Type.String() }),
	Type.Object({
		status: Type.Literal("error"),
		message: Type.String(),
		details: Type.Optional(Type.Object({ error: Type.Optional(Type.String()) })),
	}),
]);

const ExpoPushResponseSchema = Type.Object({ data: Type.Array(ExpoPushTicketSchema) });

/** Expo answers each message with one ticket, in request order. `details.error` names a failure such as `DeviceNotRegistered`. */
export type ExpoPushTicket = typeof ExpoPushTicketSchema.static;

/**
 * Sends one batch to Expo. A rejected request or an unexpected body throws a DomainError; nothing is retried here,
 * because the caller treats push as best-effort.
 */
export async function sendExpoPushBatch(messages: readonly ExpoPushMessage[], signal: AbortSignal): Promise<ExpoPushTicket[]> {
	if (messages.length > EXPO_PUSH_MAX_MESSAGES) {
		throw new DomainError("validation", "Too many messages for one Expo push request", {
			code: "notifications.push_batch_too_large",
			params: { count: messages.length, max: EXPO_PUSH_MAX_MESSAGES },
		});
	}

	const response = await fetch(EXPO_PUSH_ENDPOINT, {
		method: "POST",
		headers: { accept: "application/json", "content-type": "application/json" },
		body: JSON.stringify(messages),
		signal,
	});
	if (!response.ok) {
		throw new DomainError("internal", "Expo push request was rejected", {
			code: "notifications.push_request_failed",
			params: { status: response.status },
		});
	}

	const body: unknown = await response.json();
	if (!Value.Check(ExpoPushResponseSchema, body)) {
		throw new DomainError("internal", "Expo push response does not match the expected shape", {
			code: "notifications.push_response_invalid",
		});
	}

	return body.data;
}

/** The one outbound call of push delivery. Tests replace `send`; production always uses the real endpoint. */
export const expoPushTransport = { send: sendExpoPushBatch };

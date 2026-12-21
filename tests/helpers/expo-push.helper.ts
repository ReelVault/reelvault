import { type ExpoPushMessage, type ExpoPushTicket, expoPushTransport } from "@/integrations/expo-push/expo-push.adapter";

import { type MethodStub, stubMethod } from "./method-stub.helper";

/**
 * Replaces the Expo transport, recording the tokens of every batch and answering with `answer`. The stub is
 * pushed onto `stubs` so the caller's afterEach restores it with the rest.
 */
export function stubExpoTransport(
	stubs: MethodStub[],
	answer: (messages: readonly ExpoPushMessage[]) => Promise<ExpoPushTicket[]>,
): string[][] {
	const batches: string[][] = [];
	stubs.push(
		stubMethod(expoPushTransport, "send", (messages: readonly ExpoPushMessage[]) => {
			batches.push(messages.map((message) => message.to));

			return answer(messages);
		}),
	);

	return batches;
}

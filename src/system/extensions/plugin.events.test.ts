import { afterEach, describe, expect, it } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import {
	currentPluginRequestContext,
	type PluginRequestContext,
	runWithPluginRequestContext,
} from "@/plugins/lifecycle/host/plugin-request-context.store";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { PluginEventBus } from "./plugin.events";

const ROUTE_A_CONTEXT: PluginRequestContext = {
	pluginId: "org.reelvault.route-a",
	user: { id: "user-1", role: "user" },
	profileId: "profile-1",
	isPublic: false,
};

const flushPublish = () =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, 0);
	});

describe("plugin event bus", () => {
	it("isolates a failing handler, freezes the delivered payload, and stops delivering after unsubscribe", async () => {
		const bus = new PluginEventBus();
		const received: Array<{ mediaFileId: string; payloadVersion: number; correlationId: string; eventId: string; occurredAt: string }> = [];

		const unsubscribeFirst = bus.on("first", "media.file.ready", (payload) => {
			received.push(payload);
		});
		bus.on("broken", "media.file.ready", () => {
			throw new Error("handler failure");
		});

		await expect(
			bus.emit("media.file.ready", {
				libraryId: "library",
				mediaFileId: "file",
				metadataId: "metadata",
				correlationId: "scan-1",
			}),
		).resolves.toBeUndefined();
		expect(received).toEqual([
			expect.objectContaining({
				mediaFileId: "file",
				payloadVersion: 1,
				correlationId: "scan-1",
				eventId: expect.any(String),
				occurredAt: expect.any(String),
			}),
		]);
		expect(Object.isFrozen(received[0])).toBeTrue();

		unsubscribeFirst();
		await bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "next", metadataId: "metadata" });
		expect(received).toHaveLength(1);
	});

	it("invokes handlers in registration order and times out a hung handler without blocking the rest", async () => {
		const bus = new PluginEventBus(5);
		const started: string[] = [];
		bus.on("first", "media.file.ready", () => {
			started.push("first");
		});
		bus.on("second", "media.file.ready", () => {
			started.push("second");
		});
		bus.on(
			"hung",
			"media.file.ready",
			() =>
				new Promise<never>(() => {
					// Never settles — the handler is expected to time out.
				}),
		);
		bus.on("third", "media.file.ready", () => {
			started.push("third");
		});

		await bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });

		expect(started).toEqual(["first", "second", "third"]);
	});

	it("lists the event names a plugin subscribed to, deduplicated and sorted, without exposing handlers", () => {
		const bus = new PluginEventBus();
		const stopFirst = bus.on("subscriber", "plugin.disabled", () => undefined);
		bus.on("subscriber", "media.file.ready", () => undefined);
		bus.on("subscriber", "plugin.disabled", () => undefined);
		bus.on("other", "plugin.enabled", () => undefined);

		expect(bus.listEventNames("subscriber")).toEqual(["media.file.ready", "plugin.disabled"]);
		expect(bus.listEventNames("other")).toEqual(["plugin.enabled"]);
		expect(bus.listEventNames("absent")).toEqual([]);

		// One handler leaving does not remove the plugin while another subscription remains.
		stopFirst();
		expect(bus.listEventNames("subscriber")).toEqual(["media.file.ready", "plugin.disabled"]);
	});

	it("reports a subscriber only for the event it subscribed to until it unsubscribes", () => {
		const bus = new PluginEventBus();

		expect(bus.hasSubscribers("media.file.ready")).toBeFalse();
		const stop = bus.on("sole", "media.file.ready", () => undefined);
		expect(bus.hasSubscribers("media.file.ready")).toBeTrue();
		expect(bus.hasSubscribers("notification.created")).toBeFalse();

		stop();
		expect(bus.hasSubscribers("media.file.ready")).toBeFalse();
	});
});

describe("plugin event bus sole subscriber", () => {
	it("delivers the frozen payload to the sole subscriber", async () => {
		const bus = new PluginEventBus();
		const received: Array<{ mediaFileId: string; payloadVersion: number; correlationId: string }> = [];

		bus.on("sole", "media.file.ready", (payload) => {
			received.push(payload);
		});

		await expect(
			bus.emit("media.file.ready", {
				libraryId: "library",
				mediaFileId: "file",
				metadataId: "metadata",
				correlationId: "scan-1",
			}),
		).resolves.toBeUndefined();
		expect(received[0]?.mediaFileId).toBe("file");
		expect(received[0]?.payloadVersion).toBe(1);
		expect(received[0]?.correlationId).toBe("scan-1");
		expect(Object.isFrozen(received[0])).toBeTrue();
	});

	it("resolves the emission when the sole subscriber throws", async () => {
		const bus = new PluginEventBus();
		bus.on("sole", "media.file.ready", () => {
			throw new Error("handler failure");
		});

		await expect(
			bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" }),
		).resolves.toBeUndefined();
	});

	it("resolves the emission when the sole subscriber rejects", async () => {
		const bus = new PluginEventBus();
		bus.on("sole", "media.file.ready", () => Promise.reject(new Error("async handler failure")));

		await expect(
			bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" }),
		).resolves.toBeUndefined();
	});

	it("resolves the emission when the sole subscriber never returns", async () => {
		const bus = new PluginEventBus(5);
		const started: string[] = [];
		bus.on("sole", "media.file.ready", () => {
			started.push("started");
			return new Promise<never>(() => {
				// Never settles — the handler is expected to time out.
			});
		});

		await expect(
			bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" }),
		).resolves.toBeUndefined();
		expect(started).toEqual(["started"]);
	});

	it("starts both subscribers before either finishes when the first subscriber waits", async () => {
		const bus = new PluginEventBus();
		const started: string[] = [];
		const finished: string[] = [];
		let releaseFirst: () => void = () => undefined;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = () => resolve();
		});
		bus.on("first", "media.file.ready", async () => {
			started.push("first");
			await firstGate;
			finished.push("first");
		});
		bus.on("second", "media.file.ready", () => {
			started.push("second");
			finished.push("second");
		});

		const emitting = bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });

		expect(started).toEqual(["first", "second"]);
		expect(finished).toEqual(["second"]);
		releaseFirst();
		await expect(emitting).resolves.toBeUndefined();
		expect(finished).toEqual(["second", "first"]);
	});

	it("keeps other plugins' handlers after one plugin unsubscribes", async () => {
		const bus = new PluginEventBus();
		const received: string[] = [];
		const stop = bus.on("first", "media.file.ready", () => {
			received.push("first");
		});
		bus.on("second", "media.file.ready", () => {
			received.push("second");
		});

		stop();
		await bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });

		expect(received).toEqual(["second"]);
	});
});

describe("plugin event bus publish without subscribers", () => {
	it("publishes nothing and logs nothing when no plugin subscribes to the event", async () => {
		const bus = new PluginEventBus();
		const logged: unknown[][] = [];
		const error = stubMethod(bus.logger, "error", (...args: never[]) => {
			logged.push(args);

			return undefined;
		});
		try {
			// A subscription on a different event does not make this event subscribed.
			const received: string[] = [];
			bus.on("other-event", "plugin.enabled", () => {
				received.push("enabled");
			});

			bus.publish("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
			await flushPublish();

			expect(received).toEqual([]);
			expect(logged).toEqual([]);
		} finally {
			error.restore();
		}
	});

	it("delivers nothing and logs nothing after the only subscriber unsubscribes", async () => {
		const bus = new PluginEventBus();
		const logged: unknown[][] = [];
		const error = stubMethod(bus.logger, "error", (...args: never[]) => {
			logged.push(args);

			return undefined;
		});
		try {
			const received: string[] = [];
			const stop = bus.on("sole", "media.file.ready", () => {
				received.push("received");
			});
			stop();

			bus.publish("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
			await flushPublish();

			expect(received).toEqual([]);
			expect(logged).toEqual([]);
		} finally {
			error.restore();
		}
	});
});

describe("plugin event bus publish with a subscriber", () => {
	it("delivers the frozen payload to a subscriber through publish", async () => {
		const bus = new PluginEventBus();
		const received: Array<{ mediaFileId: string; payloadVersion: number; correlationId: string }> = [];
		bus.on("sole", "media.file.ready", (payload) => {
			received.push(payload);
		});

		bus.publish("media.file.ready", {
			libraryId: "library",
			mediaFileId: "file",
			metadataId: "metadata",
			correlationId: "scan-1",
		});
		await flushPublish();

		expect(received[0]?.mediaFileId).toBe("file");
		expect(received[0]?.payloadVersion).toBe(1);
		expect(received[0]?.correlationId).toBe("scan-1");
		expect(Object.isFrozen(received[0])).toBeTrue();
	});

	it("logs a throwing subscriber's failure through publish without surfacing it to the caller", async () => {
		const bus = new PluginEventBus();
		const failure = new Error("handler failure");
		const logged: unknown[][] = [];
		const error = stubMethod(bus.logger, "error", (...args: never[]) => {
			logged.push(args);

			return undefined;
		});
		try {
			bus.on("sole", "media.file.ready", () => {
				throw failure;
			});

			bus.publish("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
			await flushPublish();

			expect(logged).toEqual([["Plugin event handler failed: media.file.ready", failure]]);
		} finally {
			error.restore();
		}
	});

	it("delivers a publish to every subscriber while logging the one that throws", async () => {
		const bus = new PluginEventBus();
		const failure = new Error("broken handler");
		const logged: unknown[][] = [];
		const error = stubMethod(bus.logger, "error", (...args: never[]) => {
			logged.push(args);

			return undefined;
		});
		try {
			const received: string[] = [];
			bus.on("first", "media.file.ready", () => {
				received.push("first");
			});
			bus.on("broken", "media.file.ready", () => {
				throw failure;
			});
			bus.on("third", "media.file.ready", () => {
				received.push("third");
			});

			bus.publish("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
			await flushPublish();

			expect(received).toEqual(["first", "third"]);
			expect(logged).toEqual([["Plugin event handler failed: media.file.ready", failure]]);
		} finally {
			error.restore();
		}
	});

	it("delivers a publish to an async subscriber", async () => {
		const bus = new PluginEventBus();
		const received: string[] = [];
		let releaseGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = () => resolve();
		});
		bus.on("sole", "media.file.ready", async (payload) => {
			await gate;
			received.push(payload.mediaFileId);
		});

		bus.publish("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
		releaseGate();
		await flushPublish();

		expect(received).toEqual(["file"]);
	});
});

describe("plugin event bus request context", () => {
	it("does not expose the publishing route's plugin request context to handlers", async () => {
		const bus = new PluginEventBus();
		const contextsSeen: Array<string | undefined> = [];

		bus.on("route-a", "media.file.ready", async () => {
			contextsSeen.push(currentPluginRequestContext()?.pluginId);
			await flushPublish();
			contextsSeen.push(currentPluginRequestContext()?.pluginId);
		});
		bus.on("route-b", "media.file.ready", () => {
			contextsSeen.push(currentPluginRequestContext()?.pluginId);
		});

		const contextAfterEmit = await runWithPluginRequestContext(ROUTE_A_CONTEXT, async () => {
			await bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });

			return currentPluginRequestContext()?.pluginId;
		});

		expect(contextsSeen).toEqual([undefined, undefined, undefined]);
		expect(contextAfterEmit).toBe("org.reelvault.route-a");
	});

	it("does not keep the publishing route's plugin request context in a detached handler after the route ended", async () => {
		const bus = new PluginEventBus();
		const contextsSeen: Array<string | undefined> = [];
		let releaseGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = () => resolve();
		});
		bus.on("sole", "media.file.ready", async () => {
			await gate;
			contextsSeen.push(currentPluginRequestContext()?.pluginId);
		});

		runWithPluginRequestContext(ROUTE_A_CONTEXT, () => {
			bus.publish("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
		});
		releaseGate();
		await flushPublish();

		expect(contextsSeen).toEqual([undefined]);
	});
});

describe("plugin event bus handler budget", () => {
	const activeStubs: Array<{ restore(): void }> = [];
	afterEach(() => {
		for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
	});

	it("bounds in-flight handler bodies across concurrent dispatches to the shared budget", async () => {
		const bus = new PluginEventBus();
		const budget = 4;
		activeStubs.push(stubMethod(systemResourcesService, "getIoConcurrency", () => budget));
		let active = 0;
		let maxActive = 0;
		let releaseGate: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			releaseGate = () => resolve();
		});
		const holdGate = async (): Promise<void> => {
			active++;
			maxActive = Math.max(maxActive, active);
			await gate;
			active--;
		};
		for (let index = 0; index < 8; index++) {
			bus.on(`plugin-${index}`, "media.file.ready", holdGate);
		}

		const emissions = Array.from({ length: 8 }, () =>
			bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" }),
		);
		try {
			// Eight dispatches × four pooled handlers would be 32 bodies in flight
			// without the shared budget; with it the count never passes the budget.
			expect(maxActive).toBe(budget);
		} finally {
			releaseGate();
			await Promise.all(emissions);
		}
	});

	it("runs a nested emission a handler waits on once the handler timeout frees its slot", async () => {
		// Budget 1: the outer handler holds the only slot while it awaits the
		// nested emission. The handler timeout is what releases the slot, so
		// this pins that liveness -- without it the bus would deadlock and the
		// test would hang. The invariant remains: a handler never awaits an emit.
		const bus = new PluginEventBus(25);
		activeStubs.push(stubMethod(systemResourcesService, "getIoConcurrency", () => 1));
		const seen: string[] = [];
		bus.on("outer", "media.file.ready", async () => {
			seen.push("outer");
			await bus.emit("plugin.enabled", { pluginId: "nested" });
			seen.push("outer after");
		});
		bus.on("inner", "plugin.enabled", () => {
			seen.push("inner");
		});

		await expect(
			bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" }),
		).resolves.toBeUndefined();
		await flushPublish();

		expect(seen).toEqual(["outer", "inner", "outer after"]);
	});

	it("runs every synchronous handler before the emission yields instead of pooling them", async () => {
		const bus = new PluginEventBus();
		const started: number[] = [];
		for (let index = 0; index < 100; index++) {
			bus.on(`plugin-${index}`, "media.file.ready", () => {
				started.push(index);
			});
		}

		const emission = bus.emit("media.file.ready", { libraryId: "library", mediaFileId: "file", metadataId: "metadata" });
		expect(started).toHaveLength(100);
		await emission;
	});
});

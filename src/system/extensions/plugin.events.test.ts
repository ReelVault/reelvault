import { describe, expect, it } from "bun:test";
import { PluginEventBus } from "./plugin.events";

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

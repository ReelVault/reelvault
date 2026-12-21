import { type DiscoverSnapshotWorkerRequest, type DiscoverSnapshotWorkerResponse, readDiscoverSnapshot } from "./discover-snapshot.utils";

/**
 * The snapshot read is one long synchronous pass (JSON parse, schema check,
 * badge mapping, re-serialize, checksum), so it runs here instead of on the
 * main thread. The reply is the validated view itself, not its JSON: the
 * parent would otherwise re-parse exactly what this thread just parsed.
 */
globalThis.addEventListener("message", (event: MessageEvent<DiscoverSnapshotWorkerRequest>) => {
	const { id, raw, profileId } = event.data;
	const response: DiscoverSnapshotWorkerResponse = { id, read: readDiscoverSnapshot(raw, profileId) };
	Reflect.apply(globalThis.postMessage, globalThis, [response]);
});

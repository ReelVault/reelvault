/**
 * Core-internal notification after a committed catalog write. It carries no
 * payload: subscribers own their caches and decide what to drop. The catalog
 * layer must not import admin services (they read catalog repositories), so the
 * composition root registers the listeners at boot instead.
 */
export type CatalogWriteListener = () => void;

const listeners = new Set<CatalogWriteListener>();

/** Returns an unsubscribe function, so a listener can be removed in tests or at shutdown. */
export function registerCatalogWriteInvalidation(listener: CatalogWriteListener): () => void {
	listeners.add(listener);

	return () => listeners.delete(listener);
}

/** Called by the catalog write path after its transaction commits. */
export function notifyCatalogWrite(): void {
	for (const listener of listeners) listener();
}

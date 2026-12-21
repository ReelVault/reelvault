/**
 * A lazy, process-wide load: the first call starts it and every caller shares
 * the promise. A rejection is not cached - the next call retries instead of
 * replaying the failure for the lifetime of the process.
 */
export function createRetryableLoader<T>(load: () => Promise<T>): () => Promise<T> {
	let pending: Promise<T> | undefined;

	const start = async (): Promise<T> => {
		try {
			return await load();
		} catch (error) {
			pending = undefined;
			throw error;
		}
	};

	return () => {
		pending ??= start();

		return pending;
	};
}

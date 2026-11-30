/** The worker's reply: compressed bytes, or a message describing a compression failure. */
export interface LogBundleWorkerResponse {
	data?: Uint8Array | undefined;
	error?: string | undefined;
}

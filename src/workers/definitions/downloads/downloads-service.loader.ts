// Loaded on the first download job or sweep and shared after that, so repeated
// jobs and sweeps do not re-issue the import. Lazy so worker registration does
// not pull in the downloads graph.
let downloadsServiceModule: Promise<typeof import("@/modules/downloads/downloads.service")> | undefined;

export function loadDownloadsService(): Promise<typeof import("@/modules/downloads/downloads.service")> {
	downloadsServiceModule ??= import("@/modules/downloads/downloads.service");

	return downloadsServiceModule;
}

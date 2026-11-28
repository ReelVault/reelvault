/** Raw material gathered for one support bundle. Values are serialized and redacted by the builder. */
export interface DiagnosticsInput {
	generatedAt: string;
	system: unknown;
	ffmpeg: unknown;
	activity: unknown;
	logLines: readonly string[];
	errorEntries: readonly unknown[];
}

/** File-level metadata shipped inside the bundle as `manifest.json`. */
export interface DiagnosticsManifest {
	bundleVersion: number;
	generatedAt: string;
	redaction: string;
	counts: {
		entries: number;
		logLines: number;
		errorEntries: number;
		uncompressedBytes: number;
	};
	files: Array<{ name: string; bytes: number }>;
}

export interface DiagnosticsBundle {
	data: Uint8Array<ArrayBuffer>;
	filename: string;
	manifest: DiagnosticsManifest;
}

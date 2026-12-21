import { expect, test } from "bun:test";

import { redactPath, redactText, redactValue } from "./redaction.utils";

test("redacts bearer headers and secret assignments in a log line", () => {
	expect(redactText("authorization: Bearer abc.def.ghi SETUP_TOKEN=s3cr3t")).toBe(
		"authorization=<redacted> <redacted> SETUP_TOKEN=<redacted>",
	);
});

test("replaces a signed token and user home paths with placeholders", () => {
	expect(redactText("token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.SflKxwRJSM")).toBe("token <redacted>");
	expect(redactText("wrote /home/alice/data/reelvault.log")).toBe("wrote <path>");
	expect(redactText(String.raw`C:\Users\alice\server.log`)).toBe("<path>");
});

test("keeps only the file name when redacting a filesystem path", () => {
	expect(redactPath("/home/alice/bin/ffmpeg")).toBe("ffmpeg");
	expect(redactPath(String.raw`C:\Users\alice\ffmpeg.exe`)).toBe("ffmpeg.exe");
});

test("redacts a storage root and blocked file path to their leaves", () => {
	expect(redactValue({ root: "/home/alice/bad-mount", path: "/home/alice/bad-mount/a.mkv", failures: 6 })).toEqual({
		root: "bad-mount",
		path: "a.mkv",
		failures: 6,
	});
});

test("redacts structured values by key before they reach the serializer", () => {
	expect(
		redactValue({
			GITHUB_TOKEN: "ghp_123",
			nested: { cookie: "session=abc" },
			binaryPath: "/home/alice/bin/ffmpeg",
			safe: "ok",
		}),
	).toEqual({
		GITHUB_TOKEN: "<redacted>",
		nested: { cookie: "<redacted>" },
		binaryPath: "ffmpeg",
		safe: "ok",
	});
});

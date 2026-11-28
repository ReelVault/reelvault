import { describe, expect, it } from "bun:test";
import { detectSubtitleText, detectUploadedSubtitleFormat } from "./subtitle-upload.utils";

describe("detectUploadedSubtitleFormat", () => {
	it("accepts SRT with a timing line", () => {
		expect(detectUploadedSubtitleFormat("movie.srt", "1\n00:00:01,000 --> 00:00:02,000\nHello\n")).toBe("srt");
	});

	it("accepts WebVTT with the WEBVTT header", () => {
		expect(detectUploadedSubtitleFormat("movie.vtt", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n")).toBe("vtt");
		expect(detectUploadedSubtitleFormat("movie.vtt", "\uFEFFWEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n")).toBe("vtt");
	});

	it("accepts ASS with an [Events] section", () => {
		expect(detectUploadedSubtitleFormat("movie.ass", "[Script Info]\nTitle: x\n[Events]\nFormat: Layer\n")).toBe("ass");
	});

	it("refuses a renamed file whose text is not the format its extension claims", () => {
		expect(detectUploadedSubtitleFormat("movie.srt", "WEBVTT\n")).toBeNull();
		expect(detectUploadedSubtitleFormat("movie.vtt", "1\n00:00:01,000 --> 00:00:02,000\n")).toBeNull();
	});

	it("refuses other extensions, including SSA and files without one", () => {
		expect(detectUploadedSubtitleFormat("movie.ssa", "[Events]\n")).toBeNull();
		expect(detectUploadedSubtitleFormat("movie", "WEBVTT")).toBeNull();
	});
});

describe("detectSubtitleText", () => {
	it("recognises each subtitle format from its bytes alone", () => {
		expect(detectSubtitleText("1\n00:00:01,000 --> 00:00:02,000\nHello\n")).toBe("srt");
		expect(detectSubtitleText("\uFEFFWEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n")).toBe("vtt");
		expect(detectSubtitleText("[Script Info]\nTitle: x\n[Events]\nFormat: Layer\n")).toBe("ass");
	});

	it("refuses an HTML document even when it contains a cue timing line", () => {
		const html = "<!doctype html><html><body>1\n00:00:01,000 --> 00:00:02,000\nnot a subtitle</body></html>";

		expect(detectSubtitleText(html)).toBeNull();
		expect(detectSubtitleText("<div>1\n00:00:01,000 --> 00:00:02,000\nnot a subtitle</div>")).toBeNull();
		expect(detectSubtitleText('<?xml version="1.0"?><html>not a subtitle</html>')).toBeNull();
	});
});

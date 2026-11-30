import { describe, expect, it } from "bun:test";
import { detectSubtitleText, detectUploadedSubtitleFormat } from "./subtitle-upload.utils";

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);

		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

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

describe("subtitle byte detection property", () => {
	const FORMATS = ["vtt", "srt", "ass"] as const;
	const BOMS = ["", "\uFEFF"] as const;
	const NEWLINES = ["\n", "\r\n"] as const;

	function buildText(format: (typeof FORMATS)[number], bom: string, newline: string, cueCount: number): string {
		const cues = Array.from({ length: cueCount }, (_, index) => {
			const number = index + 1;
			if (format === "vtt") {
				return `${number}${newline}00:00:0${number}.000 --> 00:00:0${number + 1}.000${newline}Cue ${number}${newline}`;
			}
			if (format === "srt") {
				return `${number}${newline}00:00:0${number},000 --> 00:00:0${number + 1},000${newline}Cue ${number}${newline}`;
			}

			return `Dialogue: 0,0:00:0${number}.00,0:00:0${number + 1}.00,Default,,0,0,0,,Cue ${number}${newline}`;
		});
		let header = "";
		if (format === "vtt") header = `WEBVTT${newline}${newline}`;
		if (format === "ass") header = `[Script Info]${newline}[Events]${newline}`;

		return `${bom}${header}${cues.join("")}`;
	}

	function buildCases(): Array<{ format: (typeof FORMATS)[number]; bom: string; newline: string; cueCount: number }> {
		const random = seededRandom(0x53554254);
		const cases: Array<{ format: (typeof FORMATS)[number]; bom: string; newline: string; cueCount: number }> = [];
		for (const format of FORMATS) {
			for (const bom of BOMS) {
				for (const newline of NEWLINES) {
					for (const cueCount of [1, 2, 3]) cases.push({ format, bom, newline, cueCount });
				}
			}
		}
		while (cases.length < 100) {
			const format = FORMATS[Math.floor(random() * FORMATS.length)] ?? "vtt";
			const bom = BOMS[Math.floor(random() * BOMS.length)] ?? "";
			const newline = NEWLINES[Math.floor(random() * NEWLINES.length)] ?? "\n";
			const cueCount = 1 + Math.floor(random() * 3);
			cases.push({ format, bom, newline, cueCount });
		}

		return cases;
	}

	it("detects the generated format with either BOM and either newline style", () => {
		for (const { format, bom, newline, cueCount } of buildCases()) {
			const text = buildText(format, bom, newline, cueCount);

			expect(detectSubtitleText(text)).toBe(format);
			expect(detectUploadedSubtitleFormat(`movie.${format}`, text)).toBe(format);
		}
	});

	it("refuses HTML, SVG and PNG bytes that are not subtitle tracks", () => {
		expect(detectSubtitleText("<html><body>00:00:01,000 --> 00:00:02,000</body></html>")).toBeNull();
		expect(detectSubtitleText('<svg xmlns="http://www.w3.org/2000/svg"><text>WEBVTT</text></svg>')).toBeNull();
		expect(detectSubtitleText("\u0089PNG\r\n\u001a\n\u0000\u0000\u0000\rIHDRWEBVTT")).toBeNull();
	});
});

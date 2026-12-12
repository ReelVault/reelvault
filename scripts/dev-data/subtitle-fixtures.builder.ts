/**
 * Subtitle text for the media fixtures: one cue list per flavour, rendered as
 * SubRip, WebVTT and ASS, plus the legacy text encodings external subtitles
 * ship in (UTF-8 BOM, UTF-16, Windows-1250).
 */

export type SubtitleSource = "en" | "pl" | "forced" | "sdh" | "ass";

interface Cue {
	start: number;
	end: number;
	lines: string[];
}

/** Windows-1250 bytes of the Polish letters; everything else here is ASCII. */
const WINDOWS_1250_POLISH: Readonly<Record<string, number>> = {
	ą: 0xb9,
	ć: 0xe6,
	ę: 0xea,
	ł: 0xb3,
	ń: 0xf1,
	ó: 0xf3,
	ś: 0x9c,
	ź: 0x9f,
	ż: 0xbf,
	Ą: 0xa5,
	Ć: 0xc6,
	Ę: 0xca,
	Ł: 0xa3,
	Ń: 0xd1,
	Ó: 0xd3,
	Ś: 0x8c,
	Ź: 0x8f,
	Ż: 0xaf,
};

const two = (value: number): string => String(value).padStart(2, "0");

function timestamp(seconds: number, separator: "," | ".", digits: 2 | 3): string {
	const totalMs = Math.round(seconds * 1000);
	const hours = Math.floor(totalMs / 3_600_000);
	const minutes = Math.floor((totalMs % 3_600_000) / 60_000);
	const secs = Math.floor((totalMs % 60_000) / 1000);
	const fraction = digits === 3 ? totalMs % 1000 : Math.floor((totalMs % 1000) / 10);
	return `${digits === 2 ? hours : two(hours)}:${two(minutes)}:${two(secs)}${separator}${String(fraction).padStart(digits, "0")}`;
}

/** Evenly spaced cues, plus an overlap, a two-line cue and one that ends right at the 60 s mark. */
function regularCues(label: (index: number) => string): Cue[] {
	const cues: Cue[] = [];
	for (let index = 0; index < 12; index += 1) {
		const start = 2 + index * 4.5;
		cues.push({ start, end: start + 3, lines: [label(index + 1)] });
	}
	cues.push({ start: 20, end: 24, lines: ["Overlaps the cue above"] });
	cues.push({ start: 40, end: 43, lines: ["Line one of two", "Line two of two"] });
	cues.push({ start: 57, end: 59.9, lines: ["Last cue, ends at 00:59.9"] });

	return cues.toSorted((a, b) => a.start - b.start);
}

function cuesFor(source: SubtitleSource): Cue[] {
	switch (source) {
		case "pl":
			return regularCues((n) => `Polskie napisy ${n}: zażółć gęślą jaźń, ŁÓDŹ`);
		case "forced":
			return [
				{ start: 6, end: 9, lines: ["[Speaking a foreign language]"] },
				{ start: 25, end: 28, lines: ["Only foreign-language parts are forced"] },
				{ start: 50, end: 53, lines: ["[Foreign language again]"] },
			];
		case "sdh":
			return regularCues((n) => (n % 2 === 0 ? `[music playing] SDH caption ${n}` : `♪ SDH caption ${n} ♪`));
		case "ass":
		case "en":
			return regularCues((n) => `English subtitle ${n}: <i>italic</i> and <b>bold</b>`);
	}
}

function srtBody(cues: readonly Cue[]): string {
	return cues
		.map((cue, index) => `${index + 1}\n${timestamp(cue.start, ",", 3)} --> ${timestamp(cue.end, ",", 3)}\n${cue.lines.join("\n")}\n`)
		.join("\n");
}

function vttBody(cues: readonly Cue[]): string {
	const body = cues.map((cue) => `${timestamp(cue.start, ".", 3)} --> ${timestamp(cue.end, ".", 3)}\n${cue.lines.join("\n")}\n`).join("\n");

	return `WEBVTT\n\n${body}`;
}

/** A styled ASS script: a default style, a top-aligned one with an outline, and inline overrides. */
function assBody(cues: readonly Cue[]): string {
	const header = [
		"[Script Info]",
		"ScriptType: v4.00+",
		"PlayResX: 1280",
		"PlayResY: 720",
		"",
		"[V4+ Styles]",
		"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
		"Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,1,2,40,40,40,1",
		"Style: Top,Arial,40,&H0000FFFF,&H000000FF,&H00000000,&H64000000,1,0,0,0,100,100,0,0,1,3,0,8,40,40,40,1",
		"",
		"[Events]",
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
	];
	const events = cues.map((cue, index) => {
		const style = index % 3 === 0 ? "Top" : "Default";
		const text = cue.lines.map((line) =>
			line.replaceAll(/<i>(.*?)<\/i>/g, String.raw`{\i1}$1{\i0}`).replaceAll(/<b>(.*?)<\/b>/g, String.raw`{\b1}$1{\b0}`),
		);

		return `Dialogue: 0,${timestamp(cue.start, ".", 2)},${timestamp(cue.end, ".", 2)},${style},,0,0,0,,${text.join(String.raw`\N`)}`;
	});

	return `${[...header, ...events].join("\n")}\n`;
}

export function buildSrt(source: SubtitleSource): string {
	return srtBody(cuesFor(source));
}

export function buildVtt(source: SubtitleSource): string {
	return vttBody(cuesFor(source));
}

export function buildAss(source: SubtitleSource): string {
	return assBody(cuesFor(source));
}

export function encodeUtf8Bom(text: string): Uint8Array {
	return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]);
}

export function encodeUtf16Le(text: string): Uint8Array {
	return Buffer.from(`﻿${text}`, "utf16le");
}

/** Throws on a character outside ASCII and the Polish letters, so a new cue text cannot silently corrupt the fixture. */
export function encodeWindows1250(text: string): Uint8Array {
	const bytes: number[] = [];
	for (const char of text) {
		const mapped = WINDOWS_1250_POLISH[char];
		const code = char.codePointAt(0) ?? 0;
		if (mapped !== undefined) bytes.push(mapped);
		else if (code < 0x80) bytes.push(code);
		else throw new Error(`Character ${JSON.stringify(char)} has no Windows-1250 mapping in the fixture table`);
	}

	return Uint8Array.from(bytes);
}

/** Chapter list in ffmpeg's ffmetadata format: five chapters across the 60 s fixture. */
export function buildChapterMetadata(): string {
	const titles = ["Opening", "Chapter Two", "Middle", "Chapter Four", "Ending"];
	const chapters = titles.map(
		(title, index) => `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${index * 12_000}\nEND=${(index + 1) * 12_000 - 1}\ntitle=${title}\n`,
	);

	return `;FFMETADATA1\n${chapters.join("")}`;
}

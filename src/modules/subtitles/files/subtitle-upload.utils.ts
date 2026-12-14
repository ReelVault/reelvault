export type UploadedSubtitleFormat = "srt" | "vtt" | "ass";

const SRT_TIMING = /\d{1,2}:\d{2}:\d{2}[,.]\d{3} --> \d{1,2}:\d{2}:\d{2}[,.]\d{3}/;
const UTF8_BOM = /^\uFEFF/;
const MARKUP_DOCUMENT = /^\s*</;
const WEBVTT_HEADER = /^WEBVTT(?:\s|$)/;

/**
 * Recognises a text subtitle from its bytes alone, independently of its file name or MIME header. A document that
 * merely contains timing text (an HTML page, for example) is not a subtitle track.
 */
export function detectSubtitleText(text: string): UploadedSubtitleFormat | null {
	if (MARKUP_DOCUMENT.test(text) || text.includes("\0")) return null;

	// A UTF-8 BOM is common in WebVTT files and is not whitespace for trimStart.
	const header = text.replace(UTF8_BOM, "").trimStart();
	if (WEBVTT_HEADER.test(header)) return "vtt";
	// SRT timing comes before the ASS marker: an SRT whose dialogue quotes
	// "[Events]" is still SRT, and a real ASS track never carries an SRT
	// timing arrow.
	if (SRT_TIMING.test(text)) return "srt";

	return text.includes("[Events]") ? "ass" : null;
}

/**
 * Recognises an uploaded text subtitle by its extension and checks that the text really is that format, so a renamed
 * file is refused instead of being stored as a track the player cannot read.
 */
export function detectUploadedSubtitleFormat(fileName: string, text: string): UploadedSubtitleFormat | null {
	const format = detectSubtitleText(text);
	if (!format) return null;

	return fileName.split(".").pop()?.toLowerCase() === format ? format : null;
}

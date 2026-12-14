const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;
const UTF16LE_BOM = [0xff, 0xfe] as const;
const UTF16BE_BOM = [0xfe, 0xff] as const;
const UTF16_SAMPLE_BYTES = 4 * 1024;
/** A UTF-16 subtitle is mostly ASCII; its high byte is zero on every other byte. */
const UTF16_NUL_RATIO = 0.2;
/** Head pairs inspected for a plain-ASCII start; a format's first bytes (cue index, WEBVTT header, timing) are ASCII in every subtitle format. */
const UTF16_HEAD_PAIRS = 16;

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
	if (bytes.length < prefix.length) return false;

	return prefix.every((byte, index) => bytes[index] === byte);
}

/** Whether the first pairs all carry a zero high byte: plain-ASCII text in the given byte order. */
function hasAsciiHead(bytes: Uint8Array, length: number, highByteAtOddIndex: boolean): boolean {
	const pairs = Math.min(UTF16_HEAD_PAIRS, length / 2);
	if (pairs < 4) return false;

	for (let pair = 0; pair < pairs; pair++) {
		const highIndex = pair * 2 + (highByteAtOddIndex ? 1 : 0);
		if (bytes[highIndex] !== 0) return false;
	}

	return true;
}

/** BOM-less UTF-16 has no marker; the NUL pattern of the first chunk identifies the byte order. */
function detectBomlessUtf16(bytes: Uint8Array): "utf-16le" | "utf-16be" | null {
	const length = Math.min(bytes.length, UTF16_SAMPLE_BYTES) & ~1;
	if (length < 4) return null;

	let evenNuls = 0;
	let oddNuls = 0;
	for (let index = 0; index < length; index += 2) {
		if (bytes[index] === 0) evenNuls++;
		if (bytes[index + 1] === 0) oddNuls++;
	}
	const pairs = length / 2;
	if (oddNuls / pairs >= UTF16_NUL_RATIO && evenNuls / pairs < UTF16_NUL_RATIO) return "utf-16le";
	if (evenNuls / pairs >= UTF16_NUL_RATIO && oddNuls / pairs < UTF16_NUL_RATIO) return "utf-16be";

	// CJK dialogue breaks the ratio: its high bytes are the syllable ranges,
	// never zero. The head still identifies the order, because the format
	// structure every subtitle opens with is ASCII.
	const headLe = hasAsciiHead(bytes, length, true);
	const headBe = hasAsciiHead(bytes, length, false);
	if (headLe && !headBe) return "utf-16le";
	if (headBe && !headLe) return "utf-16be";

	return null;
}

/**
 * Decodes a subtitle file to text. BOMs and BOM-less UTF-16 are recognised
 * before UTF-8; a legacy single-byte file that is not valid UTF-8 is read as
 * Windows-1252, the encoding subtitle sites use for Western languages.
 */
export function decodeSubtitleBytes(bytes: Uint8Array): string {
	if (startsWith(bytes, UTF16LE_BOM)) return new TextDecoder("utf-16le").decode(bytes);
	if (startsWith(bytes, UTF16BE_BOM)) return new TextDecoder("utf-16be").decode(bytes);
	if (startsWith(bytes, UTF8_BOM)) return new TextDecoder("utf-8").decode(bytes);

	const bomlessUtf16 = detectBomlessUtf16(bytes);
	if (bomlessUtf16) return new TextDecoder(bomlessUtf16).decode(bytes);

	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return new TextDecoder("windows-1252").decode(bytes);
	}
}

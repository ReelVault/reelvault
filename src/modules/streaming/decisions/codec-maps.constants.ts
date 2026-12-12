export const VIDEO_CODEC_MAP: Record<string, string> = {
	h264: "h264",
	avc: "h264",
	avc1: "h264",
	h265: "h265",
	hevc: "h265",
	hvc1: "h265",
	hev1: "h265",
	av1: "av1",
	av01: "av1",
	vp9: "vp9",
	vp09: "vp9",
	vp8: "vp8",
	vp08: "vp8",
	mpeg2video: "mpeg2",
	mpeg4: "mpeg4",
	xvid: "mpeg4",
	divx: "mpeg4",
	wmv3: "wmv",
};

export const AUDIO_CODEC_MAP: Record<string, string> = {
	aac: "aac",
	mp3: "mp3",
	mp2: "mp2",
	opus: "opus",
	vorbis: "vorbis",
	ac3: "ac3",
	"ac-3": "ac3",
	eac3: "eac3",
	"e-ac-3": "eac3",
	"ec-3": "eac3",
	"mp4a.40.2": "aac",
	"mp4a.40.5": "aac",
	"mp4a.40.29": "aac",
	"mp4a.6b": "mp3",
	truehd: "truehd",
	dts: "dts",
	dca: "dts",
	dtshd: "dts",
	flac: "flac",
	pcm_s16le: "pcm",
	pcm_s24le: "pcm",
	pcm_s32le: "pcm",
	alac: "alac",
};

export function normalizeCodec(codec: string | null, map: Record<string, string>): string | null {
	if (!codec) return null;

	const lower = codec.toLowerCase();

	return map[lower] ?? lower;
}

const TEN_BIT_SUFFIX = "-10bit";

/**
 * The canonical name of a codec a client reports, so it compares equal to a file codec
 * normalized with the same map: `hevc`, `hvc1` and `hvc1.1.6.L93.B0` all become `h265`,
 * `e-ac-3`/`ec-3` become `eac3`, `avc1.640028` becomes `h264`. A `-10bit` marker is kept.
 * A name the map does not know is kept as the client wrote it (lowercased).
 */
export function normalizeClientCodec(codec: string, map: Record<string, string>): string {
	const lower = codec.trim().toLowerCase();
	const tenBit = lower.endsWith(TEN_BIT_SUFFIX);
	const name = tenBit ? lower.slice(0, -TEN_BIT_SUFFIX.length) : lower;
	const family = name.split(".")[0] ?? name;
	const canonical = map[name] ?? (name === family ? undefined : map[family]) ?? name;

	return tenBit ? `${canonical}${TEN_BIT_SUFFIX}` : canonical;
}

export function normalizeClientCodecs(codecs: readonly string[], map: Record<string, string>): string[] {
	return [...new Set(codecs.map((codec) => normalizeClientCodec(codec, map)))].toSorted();
}

/**
 * HDR transfer characteristics a client may declare for passthrough.
 * Anything else in the reported list is dropped by the capability parser.
 */
export const HDR_TRANSFER_ALLOWLIST: ReadonlySet<string> = new Set(["smpte2084", "arib-std-b67"]);

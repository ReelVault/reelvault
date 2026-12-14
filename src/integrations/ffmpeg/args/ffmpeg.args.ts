/**
 * The FFmpeg arguments every command starts with.
 *
 * `-hide_banner` drops the build banner, `-loglevel` sets how much FFmpeg
 * prints, `-stats` keeps the progress line the transcoding monitor parses and
 * `-nostdin` stops a long-lived child from consuming stdin (and reacting to it
 * as interactive commands). Splitting them keeps the two policies apart: a
 * short-lived diagnostic runs quiet, a transcode keeps the stats line, and a
 * copy-only remux has no encoder to report on.
 */

/** Quiet mode: no banner, errors only. Used by short-lived diagnostics and extractions. */
export const FFMPEG_QUIET_ARGS: readonly string[] = ["-hide_banner", "-loglevel", "error"];

/** Streaming mode without encode progress: used when every stream is copied. */
export const FFMPEG_NO_STATS_ARGS: readonly string[] = ["-hide_banner", "-nostdin", "-loglevel", "warning"];

/** Streaming mode: keep the stats line the progress monitor parses. */
export const FFMPEG_GLOBAL_ARGS: readonly string[] = [...FFMPEG_NO_STATS_ARGS, "-stats"];

/**
 * Input option pair placed immediately before a file `-i`: core commands only
 * ever open local library/temp files (plus `crypto` for encrypted streams), so
 * a URL smuggled in as a path is refused by ffmpeg itself. `-protocol_whitelist`
 * is a per-input option — it guards the next `-i` only.
 */
export const FFMPEG_FILE_INPUT_ARGS: readonly string[] = ["-protocol_whitelist", "file,crypto"];

/** Same pair for synthetic lavfi inputs (test encodes, placeholder frames): nothing else may open. */
export const FFMPEG_LAVFI_INPUT_ARGS: readonly string[] = ["-protocol_whitelist", "lavfi"];

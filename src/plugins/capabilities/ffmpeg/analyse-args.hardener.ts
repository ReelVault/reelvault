import { resolve } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { hardwareDecodeArgs } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/ffmpeg.capabilities";
import { DomainError } from "@/utils/domain.errors";
import { isSubpath } from "@/utils/path.utils";

/** Flags that read a caller-supplied local file outside the media input. */
const BANNED_ANALYSE_FLAGS = new Set([
	"-attach",
	"-dump_attachment",
	"-filter_script",
	"-filter_complex_script",
	// These write a file named by their value, so they can reach a path outside the output root.
	"-passlogfile",
	"-sdp_file",
	"-vstats_file",
]);
/** ffmpeg options that take no value: the token after one of them is a file, not an argument. */
const BOOLEAN_OPTIONS = new Set([
	"-accurate_seek",
	"-an",
	"-autorotate",
	"-benchmark",
	"-bitexact",
	"-copyts",
	"-debug_ts",
	"-dn",
	"-fix_sub_duration",
	"-hide_banner",
	"-ignore_unknown",
	"-n",
	"-noaccurate_seek",
	"-noautorotate",
	"-nostats",
	"-nostdin",
	"-re",
	"-report",
	"-shortest",
	"-sn",
	"-stats",
	"-stdin",
	"-vn",
	"-xerror",
	"-y",
]);
/** Filter constructs that open arbitrary files (`movie=`/`amovie=`/`subtitles=`/`textfile=`). */
const BANNED_FILTER_TOKENS_RE = /movie=|amovie=|subtitles=|ass=|textfile=/i;
/** Demuxers that read a list of files (arbitrary local file read via a crafted list). */
const BANNED_INPUT_FORMATS = new Set(["data", "concat"]);

/** Prefers captured stderr; falls back to the exit code when stderr is empty or missing. */
export function processFailureDetail(stderr: string | null, exitCode: number | null, label: string): string {
	if (stderr !== null && stderr !== "") return stderr;

	return `${label} exited with code ${exitCode ?? "unknown"}`;
}

/**
 * The output files of an ffmpeg argv: every positional token that is not the value of an option. `-` is the
 * pipe and is not a file. An option that takes a value consumes the token after it, except the boolean ones.
 */
function outputArguments(args: string[]): string[] {
	const outputs: string[] = [];
	// ffmpeg writes to the last token. An option missing from the table above would swallow the output as its value,
	// so the final token is always counted, whatever precedes it.
	const last = args.at(-1);
	if (last !== undefined && last !== "-" && !last.startsWith("-")) outputs.push(last);
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined || arg === "-") continue;

		if (arg.startsWith("-")) {
			if (!BOOLEAN_OPTIONS.has(arg)) index += 1;

			continue;
		}

		outputs.push(arg);
	}

	return outputs;
}

/** Rejects the banned flags, input formats and filter tokens. */
function assertAnalyseArgsAllowed(args: string[]): void {
	if (args.includes("-protocol_whitelist")) {
		throw new DomainError("validation", "runAnalyse manages -protocol_whitelist itself", { code: "plugin.ffmpeg.security_violation" });
	}

	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === undefined) continue;

		if (BANNED_ANALYSE_FLAGS.has(arg)) {
			throw new DomainError("validation", `runAnalyse does not allow ${arg}`, { code: "plugin.ffmpeg.security_violation" });
		}

		if (arg === "-f" && BANNED_INPUT_FORMATS.has(args[index + 1] ?? "")) {
			throw new DomainError("validation", `runAnalyse does not allow the '${args[index + 1] ?? "unknown"}' input format`, {
				code: "plugin.ffmpeg.security_violation",
			});
		}

		if (BANNED_FILTER_TOKENS_RE.test(arg)) {
			throw new DomainError("validation", "runAnalyse does not allow filters that open files", {
				code: "plugin.ffmpeg.security_violation",
			});
		}
	}
}

/**
 * Hardens plugin-supplied analysis argv: rejects banned flags/filters/formats,
 * restricts every input to a local-file protocol whitelist (blocks http/rtsp/…
 * SSRF), optionally adds hardware decode args, and requires the final output to
 * stay inside server-managed directories.
 */
export function hardenAnalyseArgs(args: string[], hardwareDecode: boolean): string[] {
	assertAnalyseArgsAllowed(args);

	const hwArgs = hardwareDecode ? hardwareDecodeArgs(getEffectiveHwaccel()) : [];
	const hardened: string[] = [];
	for (const arg of args) {
		if (arg === "-i") {
			// Per-input options: restrict every input to local files (blocks http/rtsp/… SSRF),
			// optionally decode with the server-configured hardware accelerator.
			hardened.push("-protocol_whitelist", "file,crypto");
			hardened.push(...hwArgs);
		}

		hardened.push(arg);
	}

	const allowedRoots = [serverConfig.paths.transcodes, serverConfig.paths.subtitles].map((root) => resolve(root));
	for (const outputArg of outputArguments(args)) {
		const outputPath = resolve(outputArg);
		if (!allowedRoots.some((root) => isSubpath(outputPath, root))) {
			throw new DomainError("validation", "runAnalyse output must stay inside server-managed temporary directories", {
				code: "plugin.ffmpeg.security_violation",
			});
		}
	}

	return hardened;
}

import { MIB } from "@/utils/bytes/bytes.utils";

export const DIAGNOSTICS_BUNDLE_VERSION = 1;
export const DIAGNOSTICS_FILENAME_PREFIX = "reelvault-diagnostics";

/** Both caps are per bundle, so a long-lived server cannot turn a support download into an OOM vector. */
export const DIAGNOSTICS_LOG_LINES = 200;
export const DIAGNOSTICS_ERROR_ENTRIES = 50;
export const DIAGNOSTICS_MAX_LINE_CHARS = 2_000;
export const DIAGNOSTICS_MAX_VALUE_CHARS = 1_000;
export const DIAGNOSTICS_MAX_UNCOMPRESSED_BYTES = 2 * MIB;
export const DIAGNOSTICS_MAX_ZIP_BYTES = MIB;

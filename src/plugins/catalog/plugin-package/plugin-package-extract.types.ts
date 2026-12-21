import type { ErrorCode } from "@reelvault/sdk/common";

import type { DomainErrorCategory, DomainErrorParams } from "@/utils/errors/domain.errors";

/** One extraction request handed to the worker thread. */
export interface PluginPackageExtractRequest {
	archivePath: string;
	workRoot: string;
	maxUncompressedBytes: number;
}

/** Every message the parent can hand to the worker thread. */
export type PluginPackageExtractMessage = PluginPackageExtractRequest | { abort: true };

/** Success or a serialized domain error, so the parent can recreate the same code/category. */
export type PluginPackageExtractResponse =
	| { ok: true }
	| {
			ok: false;
			category: DomainErrorCategory;
			code: ErrorCode;
			message: string;
			params?: DomainErrorParams | undefined;
	  };

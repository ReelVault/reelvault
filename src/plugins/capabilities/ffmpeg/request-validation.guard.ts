import {
	type ExtractedFrame,
	type FrameExtractionRequest,
	type FrameImageFormat,
	type SpriteExtractionRequest,
	validateFrameExtractionRequest,
	validateSpriteExtractionRequest,
} from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";

export function assertFrameExtractionRequest(request: FrameExtractionRequest): void {
	const message = validateFrameExtractionRequest(request);
	if (message) throw new DomainError("validation", message, { code: "plugin.ffmpeg.invalid_request" });
}

export function assertSpriteExtractionRequest(request: SpriteExtractionRequest): void {
	const message = validateSpriteExtractionRequest(request);
	if (message) throw new DomainError("validation", message, { code: "plugin.ffmpeg.invalid_request" });
}

export function contentTypeFor(format: FrameImageFormat): ExtractedFrame["contentType"] {
	return format === "webp" ? "image/webp" : "image/jpeg";
}

import type { CreateSubtitleRequest, Subtitle, SubtitleType } from "@reelvault/sdk/common";

import { isBitmapSubtitleFormat } from "@/modules/subtitles/content/subtitle-formats.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { serializeDate } from "@/utils/time/time.utils";

export function resolveSubtitleType(body: Pick<Partial<CreateSubtitleRequest>, "sourcePath" | "streamIndex" | "type">): SubtitleType {
	const hasSourcePath = body.sourcePath !== undefined;
	const hasStreamIndex = body.streamIndex !== undefined;
	if (hasSourcePath === hasStreamIndex)
		throw new DomainError("validation", "Subtitle must have exactly one of sourcePath or streamIndex", { code: "subtitle.source_invalid" });

	const inferredType: SubtitleType = hasSourcePath ? "external" : "embedded";
	if (body.type && body.type !== inferredType)
		throw new DomainError("validation", `Subtitle type ${body.type} does not match its source`, { code: "subtitle.type_mismatch" });

	return body.type ?? inferredType;
}

/** Embedded image-based tracks (PGS, VobSub) cannot be served as text, so clients must not offer them. */
export function isTextExtractable(subtitle: { type: string; format: string }): boolean {
	return subtitle.type !== "embedded" || !isBitmapSubtitleFormat(subtitle.format);
}

/** The published subtitle contract plus the server-only probed flags. */
export type PublicSubtitle = Subtitle & {
	machineTranslated: boolean;
	foreignPartsOnly: boolean;
	fps: number | null;
};

export function toPublicSubtitle(subtitle: {
	id: string;
	mediaFileId: string;
	language: string;
	label: string | null;
	format: string;
	type: string;
	streamIndex: number | null;
	isDefault: boolean;
	isForced: boolean;
	isHearingImpaired: boolean;
	machineTranslated?: boolean | undefined;
	foreignPartsOnly?: boolean | undefined;
	fps?: number | null | undefined;
	createdAt: Date | string;
	updatedAt: Date | string;
}): PublicSubtitle {
	return {
		id: subtitle.id,
		mediaFileId: subtitle.mediaFileId,
		// The content route serves the file to an allowed profile; clients link to it instead of building the path.
		contentUrl: `/v1/subtitles/${subtitle.id}/content`,
		language: subtitle.language,
		label: subtitle.label,
		format: subtitle.format,
		type: subtitle.type === "embedded" ? "embedded" : "external",
		streamIndex: subtitle.streamIndex,
		extractable: isTextExtractable(subtitle),
		isDefault: subtitle.isDefault,
		isForced: subtitle.isForced,
		isHearingImpaired: subtitle.isHearingImpaired,
		machineTranslated: subtitle.machineTranslated ?? false,
		foreignPartsOnly: subtitle.foreignPartsOnly ?? false,
		fps: subtitle.fps ?? null,
		createdAt: serializeDate(subtitle.createdAt),
		updatedAt: serializeDate(subtitle.updatedAt),
	};
}

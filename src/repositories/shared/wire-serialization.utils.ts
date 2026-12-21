import type { MediaFile } from "@reelvault/sdk/common";

import type { schema } from "@/integrations/drizzle-orm/database.schema";

/** The image columns every wire projection of an image reads. */
export const IMAGE_WIRE_FIELDS =
	"id,stableKey,localPath,contentType,width,height,fileSize,optimizationVersion,createdAt,updatedAt" as const;

/** The placeholder a projected-away timestamp gets; built once, the value never changes. */
const EPOCH_ISO = new Date(0).toISOString();

/** A stored timestamp fills the SDK DTO as an ISO string; projected rows that dropped the column keep the epoch placeholder the field mask then drops. */
export function toIsoTimestamp(value: unknown): string {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "string") return value;

	return EPOCH_ISO;
}

/** Serializes a full row's timestamps for the SDK DTO. */
export function serializeFullRowDates<T extends { createdAt: Date; updatedAt: Date }>(
	row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string } {
	return { ...row, createdAt: toIsoTimestamp(row.createdAt), updatedAt: toIsoTimestamp(row.updatedAt) };
}

/** Serializes whichever of the row's timestamps the projection kept; absent keys stay absent. */
export function serializeRowDates<T extends { createdAt?: unknown; updatedAt?: unknown }>(
	row: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string } {
	const { createdAt, updatedAt, ...rest } = row;

	const result: Omit<T, "createdAt" | "updatedAt"> & { createdAt?: string; updatedAt?: string } = { ...rest };

	if (createdAt instanceof Date) result.createdAt = createdAt.toISOString();
	else if (typeof createdAt === "string") result.createdAt = createdAt;
	if (updatedAt instanceof Date) result.updatedAt = updatedAt.toISOString();
	else if (typeof updatedAt === "string") result.updatedAt = updatedAt;

	return result;
}

/** The stored media-file row fills the SDK media-file DTO: timestamps serialize to ISO. */
export function toWireMediaFile(file: typeof schema.mediaFiles.$inferSelect): MediaFile {
	return serializeFullRowDates(file);
}

/** The stored image row fills the SDK image DTO: timestamps serialize to ISO. */
export function toWireImage<T extends { createdAt: unknown; updatedAt: unknown }>(
	image: T,
): Omit<T, "createdAt" | "updatedAt"> & { createdAt: string; updatedAt: string } {
	return { ...image, createdAt: toIsoTimestamp(image.createdAt), updatedAt: toIsoTimestamp(image.updatedAt) };
}

import {
	type AdminUpdateAnnouncement,
	type Announcement,
	type AnnouncementLevel,
	AnnouncementLevelSchema,
	AnnouncementSchema,
} from "@reelvault/sdk/common";
import { FormatRegistry } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { systemSettingsStore } from "@/config/system-settings.store";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { systemSettingsService } from "./system-settings.service";

// The SDK wire-timestamp format, registered for raw `Value.Check` calls outside Elysia.
const WIRE_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
FormatRegistry.Set("date-time", (value: string) => WIRE_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)));

const SETTING_KEY = "system.announcement";
const ANNOUNCEMENT_ID = "announcement";
/** Mirrors the SDK create schema's link bound, checked here so every bad link gets the same code. */
const MAX_LINK_LENGTH = 2048;

function hasControlCharacter(value: string): boolean {
	for (const character of value) {
		const codePoint = character.codePointAt(0) ?? 0;
		if (codePoint <= 0x1f || codePoint === 0x7f) return true;
	}

	return false;
}

/** The level arrives as a plain string so the service can report an invalid one with a stable code. */
type AnnouncementInput = Omit<AdminUpdateAnnouncement, "level"> & { level?: string | undefined };

const logger = createLogger("AnnouncementService");

function readStored(): Announcement | null {
	const raw = systemSettingsStore.get(SETTING_KEY);
	if (!raw) return null;

	const parsed = safeParseJson(raw);
	if (!Value.Check(AnnouncementSchema, parsed)) return null;

	// A generic settings write can put any string in the row; never publish an unsafe link.
	try {
		assertValidLink(parsed.link);
	} catch {
		return null;
	}

	return parsed;
}

function invalidLink(): DomainError {
	return new DomainError("validation", "Announcement link must be an http or https URL or a root-relative path", {
		code: "announcement.invalid_link",
	});
}

function assertValidLink(link: string | null | undefined): void {
	if (link === undefined || link === null) return;

	if (link.length === 0 || link.length > MAX_LINK_LENGTH || link.trim().length === 0 || link.includes("\\") || hasControlCharacter(link)) {
		throw invalidLink();
	}

	if (link.startsWith("/")) {
		// A second slash makes it protocol-relative, which a client would resolve off-site.
		if (link.startsWith("//")) throw invalidLink();

		return;
	}

	let url: URL;
	try {
		url = new URL(link);
	} catch {
		throw invalidLink();
	}

	if (url.protocol !== "http:" && url.protocol !== "https:") throw invalidLink();
}

function parseLevel(level: string | undefined): AnnouncementLevel | undefined {
	if (level === undefined) return undefined;
	if (Value.Check(AnnouncementLevelSchema, level)) return level;

	throw new DomainError("validation", "Invalid announcement level", { code: "announcement.invalid_level", params: { level } });
}

/** Creates or patches the singleton; a null link clears it, an omitted one keeps it. */
async function save(input: AnnouncementInput, context?: AdminAuditContext): Promise<Announcement> {
	await systemSettingsService.init();
	const before = readStored();
	assertValidLink(input.link);
	const level = parseLevel(input.level);

	const link = input.link === undefined ? before?.link : (input.link ?? undefined);
	const next: Announcement = {
		id: before?.id ?? ANNOUNCEMENT_ID,
		title: input.title ?? before?.title ?? "",
		message: input.message ?? before?.message ?? "",
		...(link === undefined ? {} : { link }),
		level: level ?? before?.level ?? "info",
		active: input.active ?? before?.active ?? false,
		updatedAt: new Date().toISOString(),
	};
	const serialized = JSON.stringify(next);

	await systemSettingsRepository.setMany([{ key: SETTING_KEY, value: serialized, lastModifiedBy: context?.actorUserId ?? null }]);
	systemSettingsStore.setRuntimeValue(SETTING_KEY, serialized);
	invalidateResponseBodies();
	recordAuditSafe(
		{
			action: before ? "update" : "create",
			resourceType: "announcement",
			resourceId: next.id,
			before,
			after: next,
			context,
		},
		logger,
	);

	return next;
}

async function remove(context?: AdminAuditContext): Promise<void> {
	await systemSettingsService.init();
	const before = readStored();

	await systemSettingsRepository.deleteMany([SETTING_KEY]);
	systemSettingsStore.deleteRuntimeValues([SETTING_KEY]);
	invalidateResponseBodies();
	recordAuditSafe(
		{
			action: "delete",
			resourceType: "announcement",
			resourceId: before?.id ?? ANNOUNCEMENT_ID,
			before,
			after: null,
			context,
		},
		logger,
	);
}

async function get(): Promise<Announcement | null> {
	await systemSettingsService.init();

	return readStored();
}

/** What a client should render: a stored but inactive banner is absent. */
async function getActive(): Promise<Announcement | null> {
	const announcement = await get();

	return announcement?.active === true ? announcement : null;
}

export const announcementService = { get, getActive, save, remove };

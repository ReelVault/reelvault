import { dirname } from "node:path";

import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateResponseBodiesForPathPrefixes } from "@/utils/cache/response-body.cache";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile, fileExists, getBunFile, writeFileAtomic } from "@/utils/filesystem/file.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { librariesLog } from "./libraries.logger";
import { LIBRARY_WRITE_PATH_PREFIXES } from "./libraries.utils";
import {
	describeLibraryIcon,
	isUploadedIcon,
	LIBRARY_ICON_EXTENSIONS,
	type LibraryIconExtension,
	libraryIconFormat,
	libraryIconPath,
} from "./library-icon.utils";

/** Cached library reads must see the new icon value after the write commits. */
function invalidateLibraryReads(): void {
	invalidateResponseBodiesForPathPrefixes(LIBRARY_WRITE_PATH_PREFIXES);
}

/** Removes the uploaded icon files of a library in every format. A missing file is not an error. */
export async function deleteLibraryIconFiles(libraryId: string): Promise<void> {
	for (const extension of LIBRARY_ICON_EXTENSIONS) {
		await deleteFile(libraryIconPath(libraryId, extension));
	}
}

/** Stores the uploaded icon as the library's one icon file and sets `icon` to `upload:<time>`. */
export async function uploadLibraryIcon(libraryId: string, file: File, context?: AdminAuditContext): Promise<{ icon: string }> {
	return await runSafely(librariesLog, "uploadLibraryIcon", async () => {
		const before = await librariesRepository.findByIdForRead(libraryId, { fields: "id,icon" });
		assertFound(before, "Library", libraryId);

		const source = Buffer.from(await file.arrayBuffer());
		const format = await describeLibraryIcon(source);
		const path = libraryIconPath(libraryId, format.extension);

		// awaits: sequential — the icon directory exists before the file is written into it
		await createDirectory(dirname(path));
		await writeFileAtomic(path, source, { durable: true });
		// The previous upload may be another format; keep exactly one file per library.
		await removeOtherFormats(libraryId, format.extension);

		const icon = `upload:${new Date().toISOString()}`;
		try {
			await librariesRepository.update({ primaryId: libraryId, values: { icon } });
		} catch (error) {
			await deleteFile(path);
			throw error;
		}

		recordAuditSafe(
			{
				action: "update",
				resourceType: "library_icon",
				resourceId: libraryId,
				before: { icon: before.icon },
				after: { icon, contentType: format.contentType, size: source.byteLength },
				context,
			},
			librariesLog.logger,
		);

		invalidateLibraryReads();

		return { icon };
	});
}

async function removeOtherFormats(libraryId: string, keep: LibraryIconExtension): Promise<void> {
	for (const extension of LIBRARY_ICON_EXTENSIONS) {
		if (extension !== keep) await deleteFile(libraryIconPath(libraryId, extension));
	}
}

/** Drops the uploaded icon: deletes its file and sets `icon` to null (the type's default icon). */
export async function removeLibraryIcon(libraryId: string, context?: AdminAuditContext): Promise<{ success: true }> {
	return await runSafely(librariesLog, "removeLibraryIcon", async () => {
		const before = await librariesRepository.findByIdForRead(libraryId, { fields: "id,icon" });
		assertFound(before, "Library", libraryId);

		// awaits: sequential — the stored icon is cleared before its files go, so no reader is pointed at a missing file
		await librariesRepository.update({ primaryId: libraryId, values: { icon: null } });
		await deleteLibraryIconFiles(libraryId);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "library_icon",
				resourceId: libraryId,
				before: { icon: before.icon },
				after: { icon: null },
				context,
			},
			librariesLog.logger,
		);

		invalidateLibraryReads();

		return { success: true as const };
	});
}

/** The stored icon file of a library, with its content type. 404 when the library has no uploaded icon. */
export async function getLibraryIcon(libraryId: string) {
	return await runSafely(
		librariesLog,
		"getLibraryIcon",
		async () => {
			const library = await librariesRepository.findByIdForRead(libraryId, { fields: "id,icon" });
			assertFound(library, "Library", libraryId);

			if (isUploadedIcon(library.icon)) {
				for (const extension of LIBRARY_ICON_EXTENSIONS) {
					const path = libraryIconPath(libraryId, extension);
					if (await fileExists(path)) {
						const format = libraryIconFormat(extension);

						return { file: getBunFile(path), contentType: format.contentType };
					}
				}
			}

			throw new DomainError("not_found", `Library '${libraryId}' has no uploaded icon`, { code: "library.icon_not_found" });
		},
		{ expectedErrorCodes: ["library.icon_not_found"] },
	);
}

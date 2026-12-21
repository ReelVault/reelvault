import { createHash } from "node:crypto";

import type { ErrorCode, MaintenanceAction, MaintenancePreviewResponse } from "@reelvault/sdk/common";

import { MemoryCache } from "@/utils/cache/memory.cache";
import { DomainError } from "@/utils/errors/domain.errors";

interface ConfirmationEntry {
	readonly action: MaintenanceAction;
	readonly actorUserId: string;
	readonly fingerprint: string;
	readonly operationId: string;
	readonly expiresAt: number;
}

const TTL_MS: Record<MaintenanceAction, number> = {
	"settings-import": 5 * 60_000,
	"settings-reset": 5 * 60_000,
	"database-restore": 2 * 60_000,
	"update-install": 2 * 60_000,
	"update-install-all": 2 * 60_000,
	"update-rollback": 2 * 60_000,
};

/** In-memory by design: a restart invalidates every pending destructive action. */
const confirmations = new MemoryCache<ConfirmationEntry>({
	ttlMs: -1,
	maxSize: 64,
	name: "maintenanceConfirmations",
	expiresAt: (entry) => entry.expiresAt,
});

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

function confirmationError(code: ErrorCode): DomainError {
	return new DomainError("conflict", "Destructive action must be confirmed again", { code });
}

export interface IssueConfirmationInput<TPlan> {
	readonly action: MaintenanceAction;
	readonly actorUserId: string;
	readonly fingerprint: string;
	readonly plan: TPlan;
	readonly operationId?: string;
}

export interface IssuedConfirmation<TPlan> {
	readonly plan: TPlan;
	readonly confirmToken: string;
	readonly expiresAt: string;
	readonly operationId: string;
}

export function issueConfirmation(input: IssueConfirmationInput<MaintenancePreviewResponse["plan"]>): MaintenancePreviewResponse;
export function issueConfirmation<TPlan>(input: IssueConfirmationInput<TPlan>): IssuedConfirmation<TPlan>;
export function issueConfirmation(input: IssueConfirmationInput<unknown>): IssuedConfirmation<unknown> {
	const token = `rv1.${input.action}.${crypto.randomUUID()}`;
	const operationId = input.operationId ?? crypto.randomUUID();
	const expiresAt = Date.now() + TTL_MS[input.action];
	confirmations.set(hashToken(token), {
		action: input.action,
		actorUserId: input.actorUserId,
		fingerprint: input.fingerprint,
		operationId,
		expiresAt,
	});

	return { plan: input.plan, confirmToken: token, expiresAt: new Date(expiresAt).toISOString(), operationId };
}

export interface VerifyConfirmationInput {
	readonly token: string | undefined;
	readonly action: MaintenanceAction;
	readonly actorUserId: string;
	readonly fingerprint: string;
}

function findConfirmation(input: VerifyConfirmationInput): { key: string; entry: ConfirmationEntry } {
	if (!input.token) throw confirmationError("maintenance.confirmation_required");
	const key = hashToken(input.token);
	const entry = confirmations.get(key);
	if (!entry) throw confirmationError("maintenance.invalid_token");
	if (entry.expiresAt <= Date.now()) {
		confirmations.delete(key);
		throw confirmationError("maintenance.token_expired");
	}
	if (entry.actorUserId !== input.actorUserId) throw confirmationError("maintenance.token_wrong_actor");
	if (entry.action !== input.action || entry.fingerprint !== input.fingerprint) {
		throw confirmationError("maintenance.token_state_changed");
	}

	return { key, entry };
}

/** Read-only check used before any planning/side effect; the token is still valid afterwards. */
export function verifyConfirmation(input: VerifyConfirmationInput): { operationId: string } {
	const { entry } = findConfirmation(input);

	return { operationId: entry.operationId };
}

/** Single-use consumption after validation and immediately before the first write/spawn; refuses a stale or spent token. */
export function consumeConfirmation(input: VerifyConfirmationInput): string {
	const { key, entry } = findConfirmation(input);
	confirmations.delete(key);

	return entry.operationId;
}

/** Test seam: pending confirmations must never leak between cases. */
export function clearConfirmations(): void {
	for (const key of confirmations.keys()) confirmations.delete(key);
}

import { PLUGIN_AUTH_PROVIDER_MAX_FIELD_LENGTH } from "@reelvault/sdk/common";
import {
	type PluginAuthBeginInput,
	type PluginAuthBeginResult,
	type PluginAuthClaims,
	type PluginAuthCompleteInput,
	type PluginAuthCompleteResult,
	type PluginAuthInput,
	type PluginAuthMethod,
	type PluginAuthProvider,
	type PluginAuthResult,
	validatePluginAuthProviderRegistration,
} from "@reelvault/sdk/plugin";

import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { raceWithAbort, withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";

const MAX_URL_LENGTH = 2048;
const MAX_RAW_CLAIM_KEYS = 16;
const MAX_RAW_CLAIMS_LENGTH = 2048;
const MAX_GROUPS = 32;
const MAX_GROUP_LENGTH = 128;
/** Advisory provider TTLs are clamped; the host never waits longer than its own ceiling. */
const MAX_INTERACTIVE_TTL_SECONDS = 300;

export interface RegisteredAuthProvider {
	pluginId: string;
	id: string;
	displayName: string;
	/** Public flow descriptors. No plugin config, credentials or secrets are exposed. */
	methods: readonly PluginAuthMethod[];
}

interface Registration {
	pluginId: string;
	provider: PluginAuthProvider;
	methods: readonly PluginAuthMethod[];
}

function boundedText(value: unknown): string | undefined {
	if (!isNonEmptyString(value) || value.trim().length > PLUGIN_AUTH_PROVIDER_MAX_FIELD_LENGTH) return undefined;

	return value.trim();
}

function absoluteHttpsUrl(value: unknown): string | undefined {
	if (!isNonEmptyString(value) || value.length > MAX_URL_LENGTH) return undefined;

	const url = value.trim();
	try {
		return new URL(url).protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

/** Provider-supplied seconds are advisory: invalid values are dropped, large ones clamped. */
function boundedTtl(value: unknown): number | undefined {
	if (value === undefined) return undefined;
	if (!isFiniteNumber(value) || value <= 0) return undefined;

	return Math.min(Math.floor(value), MAX_INTERACTIVE_TTL_SECONDS);
}

/**
 * The live external authentication slots contributed by plugins. Registration is
 * gated by the `authProvider` capability in the host factory — a high-trust,
 * admin-consented grant — and the bus owns the global id namespace, the public
 * flow descriptors and every time-boxed call into plugin code. Only enabled,
 * loaded plugins keep an entry here, so a disabled plugin can never authenticate.
 */
class PluginAuthProviderBus {
	readonly serviceName = "PluginAuthProviderBus";
	readonly logger = createLogger("PluginAuthProviderBus");

	private readonly providers = new Map<string, Registration>();

	register(pluginId: string, provider: PluginAuthProvider): () => void {
		const validation = validatePluginAuthProviderRegistration(provider);
		if (!validation.ok) {
			throw new DomainError("validation", validation.refusal.message, { code: validation.refusal.code });
		}
		const { provider: checked, methods } = validation;
		if (this.providers.has(checked.id)) {
			throw new DomainError("conflict", `Plugin auth provider ${checked.id} is already registered`, {
				code: "plugin.auth_provider_duplicate",
				params: { provider: checked.id },
			});
		}

		this.providers.set(checked.id, { pluginId, provider: checked, methods });

		return () => this.unregister(pluginId, checked.id);
	}

	unregister(pluginId: string, providerId: string): void {
		if (this.providers.get(providerId)?.pluginId !== pluginId) return;

		this.providers.delete(providerId);
	}

	offPlugin(pluginId: string): void {
		for (const [providerId, registration] of this.providers) {
			if (registration.pluginId === pluginId) this.providers.delete(providerId);
		}
	}

	get(providerId: string): RegisteredAuthProvider | undefined {
		const registration = this.providers.get(providerId);
		if (!registration) return undefined;

		return {
			pluginId: registration.pluginId,
			id: providerId,
			displayName: registration.provider.displayName,
			methods: registration.methods,
		};
	}

	list(): RegisteredAuthProvider[] {
		return [...this.providers]
			.map(([id, registration]) => ({
				pluginId: registration.pluginId,
				id,
				displayName: registration.provider.displayName,
				methods: registration.methods,
			}))
			.toSorted((a, b) => a.id.localeCompare(b.id));
	}

	/**
	 * Calls plugin code under a hard deadline. Errors, timeouts and malformed
	 * results all fail closed as "no result" — never as a distinguishable provider
	 * failure — and nothing from the input is logged.
	 */
	private async invoke(
		registration: Registration,
		operation: string,
		run: (provider: PluginAuthProvider) => unknown,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<unknown> {
		return await raceWithAbort(
			withTimeout(
				// A provider is not the caller's plugin route: it runs without that
				// route's request context, like event and hook handlers.
				Promise.resolve().then(() => runWithoutPluginRequestContext(() => run(registration.provider))),
				timeoutMs,
				`Plugin auth ${operation} ${registration.provider.id}`,
			).catch(() => {
				this.logger.warn("Plugin auth call failed or timed out", {
					pluginId: registration.pluginId,
					providerId: registration.provider.id,
					operation,
				});

				return null;
			}),
			signal,
			"Plugin authentication aborted",
		);
	}

	async authenticate(
		providerId: string,
		input: PluginAuthInput,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<PluginAuthResult | null> {
		const registration = this.providers.get(providerId);
		if (!registration || typeof registration.provider.authenticate !== "function") return null;

		const safeInput = Object.freeze({ username: input.username, password: input.password });
		const result = await this.invoke(
			registration,
			"authenticate",
			(provider) => provider.authenticate?.(safeInput) ?? null,
			timeoutMs,
			signal,
		);

		return this.checkedIdentity(result, registration.pluginId, providerId);
	}

	/** Starts a redirect/device flow. The host-generated state is echoed back by redirect providers. */
	async begin(
		providerId: string,
		input: PluginAuthBeginInput,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<PluginAuthBeginResult | null> {
		const registration = this.providers.get(providerId);
		if (!registration || typeof registration.provider.begin !== "function") return null;

		const safeInput = Object.freeze({ ...input });
		const result = await this.invoke(registration, "begin", (provider) => provider.begin?.(safeInput) ?? null, timeoutMs, signal);

		return this.checkedBeginResult(result, safeInput, registration.pluginId, providerId);
	}

	/** Proves an external identity; unknown fields (tokens included) are discarded by validation. */
	async complete(
		providerId: string,
		input: PluginAuthCompleteInput,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<PluginAuthCompleteResult | null> {
		const registration = this.providers.get(providerId);
		if (!registration || typeof registration.provider.complete !== "function") return null;

		const safeInput = Object.freeze({ ...input });
		const result = await this.invoke(registration, "complete", (provider) => provider.complete?.(safeInput) ?? null, timeoutMs, signal);

		return this.checkedCompleteResult(result, registration.pluginId, providerId);
	}

	/** Maps a proved identity to host-approved claims. Never called with raw secrets. */
	async mapClaims(providerId: string, identity: PluginAuthCompleteResult, timeoutMs: number): Promise<PluginAuthClaims | undefined> {
		const registration = this.providers.get(providerId);
		if (!registration || typeof registration.provider.mapClaims !== "function") return undefined;

		const result = await this.invoke(registration, "mapClaims", (provider) => provider.mapClaims?.(identity) ?? null, timeoutMs);

		return this.checkedClaims(result, registration.pluginId, providerId);
	}

	/** Accepts only the SDK identity shape; an oversized or malformed result is a non-match. */
	private checkedIdentity(value: unknown, pluginId: string, providerId: string): PluginAuthResult | null {
		if (value === null || value === undefined) return null;
		if (!isRecord(value)) {
			this.logger.warn("Plugin auth provider returned an invalid result", { pluginId, providerId });

			return null;
		}

		const externalId = boundedText(value.externalId);
		if (!externalId) {
			this.logger.warn("Plugin auth provider returned an invalid result", { pluginId, providerId });

			return null;
		}

		const email = boundedText(value.email);
		const username = boundedText(value.username);
		const displayName = boundedText(value.displayName);

		return {
			externalId,
			...(email ? { email } : {}),
			// Only an explicit true survives: a missing or non-boolean flag is an unverified address.
			...(email && value.emailVerified === true ? { emailVerified: true } : {}),
			...(username ? { username } : {}),
			...(displayName ? { displayName } : {}),
		};
	}

	private checkedBeginResult(
		value: unknown,
		input: PluginAuthBeginInput,
		pluginId: string,
		providerId: string,
	): PluginAuthBeginResult | null {
		if (!isRecord(value)) {
			this.logger.warn("Plugin auth provider returned an invalid challenge", { pluginId, providerId });

			return null;
		}

		if (value.type === "redirect") {
			const state = boundedText(value.state);
			const url = absoluteHttpsUrl(value.url);
			// The state is host-generated; a provider that changes it cannot bind
			// the challenge to the stored single-use attempt.
			if (!state || state !== input.state || !url) {
				this.logger.warn("Plugin auth provider returned an invalid challenge", { pluginId, providerId });

				return null;
			}
			const expiresIn = boundedTtl(value.expiresIn);

			return Object.freeze({ type: "redirect", url, state, ...(expiresIn === undefined ? {} : { expiresIn }) });
		}

		if (value.type === "device") {
			const deviceCode = boundedText(value.deviceCode);
			const verificationUrl = absoluteHttpsUrl(value.verificationUrl);
			const expiresIn = boundedTtl(value.expiresIn);
			if (!(deviceCode && verificationUrl) || expiresIn === undefined) {
				this.logger.warn("Plugin auth provider returned an invalid challenge", { pluginId, providerId });

				return null;
			}
			const userCode = boundedText(value.userCode);
			const interval = boundedTtl(value.interval);

			return Object.freeze({
				type: "device",
				deviceCode,
				verificationUrl,
				expiresIn,
				...(userCode ? { userCode } : {}),
				...(interval === undefined ? {} : { interval }),
			});
		}

		this.logger.warn("Plugin auth provider returned an invalid challenge", { pluginId, providerId });

		return null;
	}

	private checkedCompleteResult(value: unknown, pluginId: string, providerId: string): PluginAuthCompleteResult | null {
		const identity = this.checkedIdentity(value, pluginId, providerId);
		if (!(identity && isRecord(value))) return null;

		const claims = this.checkedRawClaims(value.claims);

		return Object.freeze({ ...identity, ...(claims ? { claims } : {}) });
	}

	/** Claims stay one level deep and primitive; they are handed to `mapClaims` only and are never logged. */
	private checkedRawClaims(value: unknown): Readonly<Record<string, unknown>> | undefined {
		if (value === undefined || value === null) return undefined;
		if (!isRecord(value)) return undefined;

		const entries = Object.entries(value);
		if (entries.length === 0 || entries.length > MAX_RAW_CLAIM_KEYS) return undefined;

		const out: Record<string, unknown> = {};
		let size = 0;
		for (const [key, item] of entries) {
			if (!key || key.length > 64) return undefined;
			if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") return undefined;
			if (typeof item === "string" && item.length > PLUGIN_AUTH_PROVIDER_MAX_FIELD_LENGTH) return undefined;

			size += key.length + String(item).length;
			if (size > MAX_RAW_CLAIMS_LENGTH) return undefined;
			out[key] = item;
		}

		return Object.freeze(out);
	}

	/** Only the SDK claim keys are read. Unknown keys and malformed values are dropped. */
	private checkedClaims(value: unknown, pluginId: string, providerId: string): PluginAuthClaims | undefined {
		if (value === undefined || value === null) return undefined;
		if (!isRecord(value)) {
			this.logger.warn("Plugin auth provider returned invalid claims", { pluginId, providerId });

			return undefined;
		}

		const role = value.role === "user" || value.role === "admin" ? value.role : undefined;
		const displayName = boundedText(value.displayName);
		const email = boundedText(value.email);
		const groups = this.checkedGroups(value.groups);

		const claims: PluginAuthClaims = {
			...(role ? { role } : {}),
			...(displayName ? { displayName } : {}),
			...(email ? { email } : {}),
			...(groups ? { groups } : {}),
		};

		return Object.freeze(claims);
	}

	private checkedGroups(value: unknown): string[] | undefined {
		if (value === undefined || value === null) return undefined;
		if (!Array.isArray(value)) return undefined;

		const groups: string[] = [];
		const seen = new Set<string>();
		for (const item of value) {
			if (!isNonEmptyString(item) || item.trim().length > MAX_GROUP_LENGTH) return undefined;
			const group = item.trim();
			if (seen.has(group)) continue;
			seen.add(group);
			groups.push(group);
			if (groups.length > MAX_GROUPS) return undefined;
		}

		return groups;
	}
}

export const pluginAuthProviderBus = new PluginAuthProviderBus();

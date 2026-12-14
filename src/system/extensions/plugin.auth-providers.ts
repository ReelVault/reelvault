import type {
	PluginAuthBeginInput,
	PluginAuthBeginResult,
	PluginAuthClaims,
	PluginAuthCompleteInput,
	PluginAuthCompleteResult,
	PluginAuthInput,
	PluginAuthMethod,
	PluginAuthProvider,
	PluginAuthResult,
} from "@reelvault/sdk/plugin";
import { runWithoutPluginRequestContext } from "@/plugins/lifecycle/host/plugin-request-context.store";
import { raceWithAbort, withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isFiniteNumber, isNonEmptyString, isRecord } from "@/utils/types/type.utils";

/** Ids are used in URLs and as mapping namespaces, so they stay URL-safe and bounded. */
const AUTH_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const METHOD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_DISPLAY_NAME_LENGTH = 200;
const MAX_FIELD_LENGTH = 512;
const MAX_URL_LENGTH = 2048;
const MAX_METHODS = 8;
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

interface CheckedProvider {
	provider: PluginAuthProvider;
	methods: readonly PluginAuthMethod[];
}

function invalid(code: string, message: string): DomainError {
	return new DomainError("validation", message, { code });
}

function boundedText(value: unknown): string | undefined {
	if (!isNonEmptyString(value) || value.trim().length > MAX_FIELD_LENGTH) return undefined;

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
 * Derives flow descriptors for providers that do not implement `getMethods`.
 * The derived ids are stable so older plugins keep a usable discovery response.
 */
function checkedMethods(provider: PluginAuthProvider, hasPassword: boolean, hasInteractive: boolean): readonly PluginAuthMethod[] {
	let candidates: unknown;
	if (provider.getMethods) {
		try {
			candidates = provider.getMethods();
		} catch {
			throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider methods could not be read");
		}
	} else {
		const derived: PluginAuthMethod[] = [];
		if (hasPassword) derived.push({ id: "password", displayName: "Password", type: "password" });
		if (hasInteractive) derived.push({ id: "external", displayName: provider.displayName.trim(), type: "redirect" });
		candidates = derived;
	}

	if (!Array.isArray(candidates) || candidates.length === 0 || candidates.length > MAX_METHODS) {
		throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider methods are invalid");
	}

	const seen = new Set<string>();
	const methods = candidates.map((raw: unknown): PluginAuthMethod => {
		if (!isRecord(raw)) throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider method is invalid");

		const id = boundedText(raw.id);
		const displayName = boundedText(raw.displayName);
		if (!id || id.length > 64 || !METHOD_ID_PATTERN.test(id) || !displayName || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
			throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider method is invalid");
		}
		if (raw.type !== "password" && raw.type !== "redirect" && raw.type !== "device") {
			throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider method type is invalid");
		}
		// A method that advertises a flow the provider cannot serve would fail at
		// login time; refuse the registration instead (fail closed at the boundary).
		if (raw.type === "password" ? !hasPassword : !hasInteractive) {
			throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider method has no matching flow");
		}
		if (seen.has(id)) throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider method id is duplicated");
		seen.add(id);

		return Object.freeze({ id, displayName, type: raw.type });
	});

	return Object.freeze(methods);
}

function checkedProvider(provider: PluginAuthProvider): CheckedProvider {
	if (!isRecord(provider) || typeof provider.id !== "string" || !AUTH_PROVIDER_ID_PATTERN.test(provider.id)) {
		throw invalid("plugin.auth_provider_id_invalid", "Plugin auth provider id is invalid");
	}

	if (!isNonEmptyString(provider.displayName) || provider.displayName.trim().length > MAX_DISPLAY_NAME_LENGTH) {
		throw invalid("plugin.auth_provider_name_invalid", "Plugin auth provider display name is invalid");
	}

	if (provider.getMethods !== undefined && typeof provider.getMethods !== "function") {
		throw invalid("plugin.auth_provider_methods_invalid", "Plugin auth provider getMethods is invalid");
	}
	if (provider.mapClaims !== undefined && typeof provider.mapClaims !== "function") {
		throw invalid("plugin.auth_provider_claims_invalid", "Plugin auth provider mapClaims is invalid");
	}

	const hasPassword = typeof provider.authenticate === "function";
	const hasBegin = typeof provider.begin === "function";
	const hasComplete = typeof provider.complete === "function";
	if (hasBegin !== hasComplete) {
		throw invalid("plugin.auth_provider_flow_invalid", "Plugin auth provider begin/complete must be implemented together");
	}

	// Keeps the historical code for a provider with no usable flow at all.
	if (!(hasPassword || hasBegin || hasComplete)) {
		throw invalid("plugin.auth_provider_authenticate_invalid", "Plugin auth provider authenticate is missing");
	}

	const methods = checkedMethods(provider, hasPassword, hasBegin && hasComplete);
	const frozen = Object.freeze({ ...provider, id: provider.id.trim(), displayName: provider.displayName.trim() });

	return { provider: frozen, methods };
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
		const { provider: checked, methods } = checkedProvider(provider);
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
			if (typeof item === "string" && item.length > MAX_FIELD_LENGTH) return undefined;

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

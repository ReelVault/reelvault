import type { PluginAuthInput, PluginAuthProvider, PluginAuthResult } from "@reelvault/sdk/plugin";
import { DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { raceWithAbort, withTimeout } from "@/utils/promise.utils";
import { isNonEmptyString, isRecord } from "@/utils/type.utils";

/** Ids are used in URLs and as mapping namespaces, so they stay URL-safe and bounded. */
const AUTH_PROVIDER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_DISPLAY_NAME_LENGTH = 200;
const MAX_FIELD_LENGTH = 512;

export interface RegisteredAuthProvider {
	pluginId: string;
	id: string;
	displayName: string;
}

interface Registration {
	pluginId: string;
	provider: PluginAuthProvider;
}

function checkedProvider(provider: PluginAuthProvider): PluginAuthProvider {
	if (!isRecord(provider) || typeof provider.id !== "string" || !AUTH_PROVIDER_ID_PATTERN.test(provider.id)) {
		throw new DomainError("validation", "Plugin auth provider id is invalid", { code: "plugin.auth_provider_id_invalid" });
	}

	if (!isNonEmptyString(provider.displayName) || provider.displayName.trim().length > MAX_DISPLAY_NAME_LENGTH) {
		throw new DomainError("validation", "Plugin auth provider display name is invalid", { code: "plugin.auth_provider_name_invalid" });
	}

	if (typeof provider.authenticate !== "function") {
		throw new DomainError("validation", "Plugin auth provider authenticate is missing", {
			code: "plugin.auth_provider_authenticate_invalid",
		});
	}

	return Object.freeze({ ...provider, id: provider.id.trim(), displayName: provider.displayName.trim() });
}

function boundedText(value: unknown): string | undefined {
	if (!isNonEmptyString(value) || value.trim().length > MAX_FIELD_LENGTH) return undefined;

	return value.trim();
}

/**
 * The live external authentication slots contributed by plugins. Registration is
 * gated by the `authProvider` capability in the host factory; the bus owns the
 * global id namespace and the time-boxed call into plugin code. Only enabled,
 * loaded plugins keep an entry here, so a disabled plugin can never authenticate.
 */
class PluginAuthProviderBus {
	readonly serviceName = "PluginAuthProviderBus";
	readonly logger = createLogger("PluginAuthProviderBus");

	private readonly providers = new Map<string, Registration>();

	register(pluginId: string, provider: PluginAuthProvider): () => void {
		const checked = checkedProvider(provider);
		if (this.providers.has(checked.id)) {
			throw new DomainError("conflict", `Plugin auth provider ${checked.id} is already registered`, {
				code: "plugin.auth_provider_duplicate",
				params: { provider: checked.id },
			});
		}

		this.providers.set(checked.id, { pluginId, provider: checked });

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

		return { pluginId: registration.pluginId, id: providerId, displayName: registration.provider.displayName };
	}

	list(): RegisteredAuthProvider[] {
		return [...this.providers]
			.map(([id, registration]) => ({ pluginId: registration.pluginId, id, displayName: registration.provider.displayName }))
			.toSorted((a, b) => a.id.localeCompare(b.id));
	}

	/**
	 * Calls the provider under a hard deadline. Plugin errors, timeouts and malformed
	 * results all fail closed as "no match" — never as a distinguishable provider
	 * failure — and nothing from the input is logged.
	 */
	async authenticate(
		providerId: string,
		input: PluginAuthInput,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<PluginAuthResult | null> {
		const registration = this.providers.get(providerId);
		if (!registration) return null;

		const safeInput = Object.freeze({ username: input.username, password: input.password });
		const call = async (): Promise<unknown> => await registration.provider.authenticate(safeInput);
		const result = await raceWithAbort(
			withTimeout(Promise.resolve().then(call), timeoutMs, `Plugin auth provider ${providerId}`).catch(() => {
				this.logger.warn("Plugin auth provider failed or timed out", {
					pluginId: registration.pluginId,
					providerId,
				});

				return null;
			}),
			signal,
			"Plugin authentication aborted",
		);

		return this.checkedResult(result, registration.pluginId, providerId);
	}

	/** Accepts only the SDK result shape; an oversized or malformed result is a non-match. */
	private checkedResult(value: unknown, pluginId: string, providerId: string): PluginAuthResult | null {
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
			...(username ? { username } : {}),
			...(displayName ? { displayName } : {}),
		};
	}
}

export const pluginAuthProviderBus = new PluginAuthProviderBus();

import type { ProfilePreferences, UpdateProfilePreferences } from "@reelvault/sdk/common";
import { and, eq, inArray } from "drizzle-orm";

import {
	DEFAULT_EPISODE_ORDER_MODE,
	DEFAULT_NEXT_UP_RULES,
	DEFAULT_SPECIALS_POLICY,
	type EpisodeOrdering,
	isSpecialsPolicy,
	isSubtitleDelayMs,
	type NextUpRules,
	normalizeEpisodeOrdering,
	normalizeNextUpRules,
	type SpecialsPolicy,
} from "@/config/playback-rules.config";
import { profileDefaultPreferences } from "@/config/profile-default-preferences.config";
import {
	isProfilePreferenceKey,
	NULLABLE_PREFERENCE_KEYS,
	parseProfilePreference,
	type ProfilePreferenceKey,
	serializeProfilePreference,
} from "@/config/profile-preferences.definitions";
import { MINUTE } from "@/config/server/server.constants";
import { createValueCodecs } from "@/config/value-codecs.utils";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { excludedColumn } from "@/integrations/drizzle-orm/query/database-helper.utils";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { splitCommaList, unique } from "@/utils/array/array.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNotNullish, isRecord } from "@/utils/types/type.utils";

const preferences = defineTableAccess("profilePreferenceOverrides", { primaryKeyColumn: "profileId" });

/** Pinned continue-watching titles live in the preference overrides as JSON, outside the published preference contract. */
export const CONTINUE_WATCHING_PINS_KEY = "continueWatchingPins";
export const continueWatchingPinsCodec = createValueCodecs().stringArray();

/** Per-series specials policies, episode orders and Next Up rules live beside the pins, outside the published preference contract. */
const SERIES_SPECIALS_POLICIES_KEY = "seriesSpecialsPolicies";
const SERIES_EPISODE_ORDERS_KEY = "seriesEpisodeOrders";
const NEXT_UP_RULES_KEY = "nextUpRules";
const MEDIA_SUBTITLE_DELAYS_KEY = "mediaFileSubtitleDelays";
const SERIES_SUBTITLE_DELAYS_KEY = "seriesSubtitleDelays";

const OVERRIDES_CACHE_TTL_MS = 5 * MINUTE;
const OVERRIDES_CACHE_MAX_ENTRIES = 500;

export type ProfilePreferenceOverrideRows = Record<string, string>;

/** Subtitle shifts saved outside the published preference contract, in milliseconds. */
export interface SubtitleDelayOverrides {
	files: Record<string, number>;
	series: Record<string, number>;
}

function parseSubtitleDelays(raw: string | undefined): Record<string, number> {
	const parsed = safeParseJson(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

	const delays: Record<string, number> = {};
	for (const [id, value] of Object.entries(parsed)) {
		if (id.length > 0 && isSubtitleDelayMs(value)) delays[id] = value;
	}
	return delays;
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> {
	const parsed = safeParseJson(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

	const result: Record<string, unknown> = {};
	for (const [field, value] of Object.entries(parsed)) result[field] = value;

	return result;
}

function parseSeriesSpecialsPolicies(raw: string | undefined): Record<string, SpecialsPolicy> {
	const policies: Record<string, SpecialsPolicy> = {};
	for (const [metadataId, policy] of Object.entries(parseJsonObject(raw))) {
		if (isSpecialsPolicy(policy)) policies[metadataId] = policy;
	}

	return policies;
}

function parseSeriesEpisodeOrders(raw: string | undefined): Record<string, EpisodeOrdering> {
	const orders: Record<string, EpisodeOrdering> = {};
	for (const [metadataId, value] of Object.entries(parseJsonObject(raw))) {
		if (isRecord(value)) orders[metadataId] = normalizeEpisodeOrdering(value);
	}

	return orders;
}

function parseNextUpRules(raw: string | undefined): NextUpRules {
	return normalizeNextUpRules(parseJsonObject(raw));
}

export interface SmartPlayPreferences {
	policies: Record<string, SpecialsPolicy>;
	rules: NextUpRules;
	episodeOrders: Record<string, EpisodeOrdering>;
}

type PreferenceFieldValue = string | boolean | number | null | undefined;

function normalizePreferenceValue(key: ProfilePreferenceKey, value: PreferenceFieldValue): PreferenceFieldValue {
	if (value === undefined) return undefined;

	if (NULLABLE_PREFERENCE_KEYS.has(key) && typeof value === "string" && value.trim() === "") return null;

	return value;
}

/** The stored overrides parsed through their per-field codecs; invalid values drop out. */
function parsePreferenceOverrides(overrides: ProfilePreferenceOverrideRows): Record<string, unknown> {
	const parsed: Record<string, unknown> = {};
	for (const [key, raw] of Object.entries(overrides)) {
		if (!isProfilePreferenceKey(key)) continue;

		const value = parseProfilePreference(key, raw);
		if (value !== null) parsed[key] = value;
	}

	return parsed;
}

/** Layers parsed stored overrides on top of the admin-configured defaults. */
function mergePreferenceOverrides(profileId: string, parsed: Record<string, unknown>): ProfilePreferences {
	// Override rows are parsed through the per-field codecs, so the spread is
	// guaranteed to satisfy every contract field.
	const merged: ProfilePreferences = { profileId, ...profileDefaultPreferences(), ...parsed };

	return merged;
}

/**
 * Parsed derivations of one cached override-row set, keyed by the rows object
 * itself: the MemoryCache returns the same object until a write replaces it,
 * and a replaced object misses and recomputes. Derivations are frozen because
 * getters hand the shared object to every caller.
 */
const derivedByRows = new WeakMap<ProfilePreferenceOverrideRows, Map<string, unknown>>();

function freezeDerived<T extends object>(value: T): T {
	Object.freeze(value);

	return value;
}

function memoDerived(
	rows: ProfilePreferenceOverrideRows,
	key: "effectiveParsed",
	compute: () => Record<string, unknown>,
): Record<string, unknown>;
function memoDerived(rows: ProfilePreferenceOverrideRows, key: "pins", compute: () => string[]): string[];
function memoDerived(rows: ProfilePreferenceOverrideRows, key: "mutedNotificationTypes", compute: () => string[]): string[];
function memoDerived(
	rows: ProfilePreferenceOverrideRows,
	key: "policies",
	compute: () => Record<string, SpecialsPolicy>,
): Record<string, SpecialsPolicy>;
function memoDerived(
	rows: ProfilePreferenceOverrideRows,
	key: "episodeOrders",
	compute: () => Record<string, EpisodeOrdering>,
): Record<string, EpisodeOrdering>;
function memoDerived(rows: ProfilePreferenceOverrideRows, key: "rules", compute: () => NextUpRules): NextUpRules;
function memoDerived(
	rows: ProfilePreferenceOverrideRows,
	key: "subtitleFiles",
	compute: () => Record<string, number>,
): Record<string, number>;
function memoDerived(
	rows: ProfilePreferenceOverrideRows,
	key: "subtitleSeries",
	compute: () => Record<string, number>,
): Record<string, number>;
function memoDerived(rows: ProfilePreferenceOverrideRows, key: string, compute: () => unknown): unknown {
	let derived = derivedByRows.get(rows);
	if (!derived) {
		derived = new Map();
		derivedByRows.set(rows, derived);
	}
	const cached = derived.get(key);
	if (isNotNullish(cached)) return cached;

	const value = compute();
	derived.set(key, value);

	return value;
}

function freezeEpisodeOrders(orders: Record<string, EpisodeOrdering>): Record<string, EpisodeOrdering> {
	for (const ordering of Object.values(orders)) {
		Object.freeze(ordering.episodeIds);
		Object.freeze(ordering);
	}

	return freezeDerived(orders);
}

function freezeRules(rules: NextUpRules): NextUpRules {
	freezeDerived(rules.rejectedSeriesIds);
	freezeDerived(rules.rewatchSeriesIds);

	return freezeDerived(rules);
}

export class ProfilePreferencesRepository {
	readonly table = schema.profilePreferenceOverrides;
	private readonly database: Pick<DatabaseFactory, "getClient">;
	private readonly cache = new MemoryCache<ProfilePreferenceOverrideRows>({
		ttlMs: OVERRIDES_CACHE_TTL_MS,
		maxSize: OVERRIDES_CACHE_MAX_ENTRIES,
		name: "profile-preferences",
	});

	constructor(database: Pick<DatabaseFactory, "getClient"> = databaseFactory) {
		this.database = database;
	}

	/** Drops every cached override set. A test that starts a fresh database calls it, because the cache outlives the database. */
	invalidateAll(): void {
		this.cache.clear();
	}

	/** Drops one profile's cached override set. A caller that wrote through its own transaction calls it after that transaction commits. */
	invalidateProfile(profileId: string): void {
		this.cache.delete(profileId);
	}

	async listByProfileId({
		profileId,
		tx,
	}: {
		profileId: string;
		tx?: DatabaseTransaction | undefined;
	}): Promise<ProfilePreferenceOverrideRows> {
		// A transaction reads its own uncommitted rows, so it must not join or
		// populate the cross-request cache. Outside a transaction, getOrSet
		// coalesces concurrent cold-cache readers onto one SELECT.
		if (tx) return await this.loadOverrides(profileId, tx);

		return await this.cache.getOrSet(profileId, () => this.loadOverrides(profileId));
	}

	private async loadOverrides(profileId: string, tx?: DatabaseTransaction): Promise<ProfilePreferenceOverrideRows> {
		const rows = await this.database
			.getClient({ tx })
			.select({ key: this.table.key, value: this.table.value })
			.from(this.table)
			.where(eq(this.table.profileId, profileId));

		const overrides: ProfilePreferenceOverrideRows = {};
		for (const row of rows) overrides[row.key] = row.value;

		return overrides;
	}

	/** Effective preferences: admin defaults layered with this profile's stored overrides. */
	async getEffective({ profileId, tx }: { profileId: string; tx?: DatabaseTransaction | undefined }): Promise<ProfilePreferences> {
		const overrides = await this.listByProfileId({ profileId, tx });

		const parsed = memoDerived(overrides, "effectiveParsed", () => freezeDerived(parsePreferenceOverrides(overrides)));

		return mergePreferenceOverrides(profileId, parsed);
	}

	/**
	 * Muted notification types of this profile, derived from the cached override rows
	 * alone: the stored value goes through its string codec (a blank value reads as
	 * the "" default), then splits on commas with blanks and repeats dropped, exactly
	 * as reading the effective preference did — without rebuilding every field.
	 */
	async getMutedNotificationTypes({ profileId }: { profileId: string }): Promise<string[]> {
		const raw = await this.listByProfileId({ profileId });

		return memoDerived(raw, "mutedNotificationTypes", () => {
			const value: string | undefined = raw.mutedNotificationTypes;
			const parsed = value === undefined ? null : parseProfilePreference("mutedNotificationTypes", value);

			return freezeDerived(unique(splitCommaList(typeof parsed === "string" ? parsed : undefined)));
		});
	}

	/** Pinned title ids of this profile; the JSON value is stored alongside its other preference overrides. */
	async getContinueWatchingPins({ profileId }: { profileId: string }): Promise<string[]> {
		const raw = await this.listByProfileId({ profileId });

		return memoDerived(raw, "pins", () => freezeDerived(continueWatchingPinsCodec.parse(raw[CONTINUE_WATCHING_PINS_KEY] ?? "") ?? []));
	}

	/**
	 * Adds or removes one title from this profile's pins, pruning the key when the list empties.
	 * Without `tx` the read-modify-write runs in its own immediate transaction and the cache drops
	 * after it commits; with `tx` it joins the caller's transaction, and the caller drops the
	 * cache (`invalidateProfile`) once that transaction commits.
	 */
	async setContinueWatchingPin({
		profileId,
		metadataId,
		pinned,
		tx,
	}: {
		profileId: string;
		metadataId: string;
		pinned: boolean;
		tx?: DatabaseTransaction | undefined;
	}): Promise<void> {
		await this.updateContinueWatchingPins({
			profileId,
			add: pinned ? [metadataId] : [],
			remove: pinned ? [] : [metadataId],
			tx,
		});
	}

	/**
	 * Applies every pin change of one profile with one read and one write: the changes commute on
	 * the same stored list, so a batch costs what a single change did. Same transaction and cache
	 * rules as {@link setContinueWatchingPin}.
	 */
	async updateContinueWatchingPins({
		profileId,
		add,
		remove,
		tx,
	}: {
		profileId: string;
		add: readonly string[];
		remove: readonly string[];
		tx?: DatabaseTransaction | undefined;
	}): Promise<void> {
		if (!tx) {
			await this.writeOverrides(
				profileId,
				async (innerTx) => await this.updateContinueWatchingPins({ profileId, add, remove, tx: innerTx }),
			);

			return;
		}

		const raw = await this.listByProfileId({ profileId, tx });
		let updated = continueWatchingPinsCodec.parse(raw[CONTINUE_WATCHING_PINS_KEY] ?? "") ?? [];
		// The same sequential semantics as one call per pin: an unpin drops every
		// copy of the id, a pin dedupes the list before appending.
		for (const id of remove) updated = updated.filter((candidate) => candidate !== id);
		for (const id of add) updated = unique([...updated, id]);

		await this.writeContinueWatchingPins({ profileId, pins: updated, tx });
	}

	/** Writes an already computed pin list, pruning the key when it empties; the caller owns the read. */
	async writeContinueWatchingPins({
		profileId,
		pins,
		tx,
	}: {
		profileId: string;
		pins: readonly string[];
		tx?: DatabaseTransaction | undefined;
	}): Promise<void> {
		if (pins.length === 0) {
			await this.deleteMany({ profileId, keys: [CONTINUE_WATCHING_PINS_KEY], tx });

			return;
		}

		await this.setMany({
			profileId,
			entries: [{ key: CONTINUE_WATCHING_PINS_KEY, value: continueWatchingPinsCodec.serialize([...pins]) }],
			tx,
		});
	}

	/** Specials policy of every series this profile has chosen explicitly, keyed by metadata id. */
	async getSeriesSpecialsPolicies({ profileId }: { profileId: string }): Promise<Record<string, SpecialsPolicy>> {
		const raw = await this.listByProfileId({ profileId });

		return memoDerived(raw, "policies", () => freezeDerived(parseSeriesSpecialsPolicies(raw[SERIES_SPECIALS_POLICIES_KEY])));
	}

	/** Stores one series policy; the default removes the entry so the profile keeps inheriting future defaults. */
	async setSeriesSpecialsPolicy({
		profileId,
		metadataId,
		policy,
	}: {
		profileId: string;
		metadataId: string;
		policy: SpecialsPolicy;
	}): Promise<Record<string, SpecialsPolicy>> {
		return await this.writeOverrides(profileId, async (tx) => {
			const raw = await this.listByProfileId({ profileId, tx });
			const policies: Record<string, SpecialsPolicy> = {};
			for (const [id, value] of Object.entries(parseSeriesSpecialsPolicies(raw[SERIES_SPECIALS_POLICIES_KEY]))) {
				if (id !== metadataId) policies[id] = value;
			}
			if (policy !== DEFAULT_SPECIALS_POLICY) policies[metadataId] = policy;

			await this.writeJsonObject({ profileId, key: SERIES_SPECIALS_POLICIES_KEY, value: policies, tx });

			return policies;
		});
	}

	/** Effective episode ordering of every series this profile has configured explicitly. */
	async getSeriesEpisodeOrders({ profileId }: { profileId: string }): Promise<Record<string, EpisodeOrdering>> {
		const raw = await this.listByProfileId({ profileId });

		return memoDerived(raw, "episodeOrders", () => freezeEpisodeOrders(parseSeriesEpisodeOrders(raw[SERIES_EPISODE_ORDERS_KEY])));
	}

	/** Stores one series order; a default airing order removes the entry so future defaults still apply. */
	async setSeriesEpisodeOrder({
		profileId,
		metadataId,
		ordering,
	}: {
		profileId: string;
		metadataId: string;
		ordering: EpisodeOrdering;
	}): Promise<Record<string, EpisodeOrdering>> {
		return await this.writeOverrides(profileId, async (tx) => {
			const raw = await this.listByProfileId({ profileId, tx });
			const orders: Record<string, EpisodeOrdering> = {};
			for (const [id, value] of Object.entries(parseSeriesEpisodeOrders(raw[SERIES_EPISODE_ORDERS_KEY]))) {
				if (id !== metadataId) orders[id] = value;
			}

			const effective = normalizeEpisodeOrdering(ordering);
			if (effective.mode !== DEFAULT_EPISODE_ORDER_MODE || effective.episodeIds.length > 0) orders[metadataId] = effective;

			await this.writeJsonObject({ profileId, key: SERIES_EPISODE_ORDERS_KEY, value: orders, tx });

			return orders;
		});
	}

	/** Effective Next Up rules of this profile; the stored JSON is validated field by field. */
	async getNextUpRules({ profileId }: { profileId: string }): Promise<NextUpRules> {
		const raw = await this.listByProfileId({ profileId });

		return memoDerived(raw, "rules", () => freezeRules(parseNextUpRules(raw[NEXT_UP_RULES_KEY])));
	}

	/** The three smart-play preference sets, parsed from a single read of the overrides. */
	async getSmartPlayPreferences({ profileId }: { profileId: string }): Promise<SmartPlayPreferences> {
		const raw = await this.listByProfileId({ profileId });

		return {
			policies: memoDerived(raw, "policies", () => freezeDerived(parseSeriesSpecialsPolicies(raw[SERIES_SPECIALS_POLICIES_KEY]))),
			rules: memoDerived(raw, "rules", () => freezeRules(parseNextUpRules(raw[NEXT_UP_RULES_KEY]))),
			episodeOrders: memoDerived(raw, "episodeOrders", () => freezeEpisodeOrders(parseSeriesEpisodeOrders(raw[SERIES_EPISODE_ORDERS_KEY]))),
		};
	}

	/** Replaces the whole rule set; an all-default set prunes the stored override. */
	async setNextUpRules({ profileId, rules }: { profileId: string; rules: NextUpRules }): Promise<NextUpRules> {
		const effective = normalizeNextUpRules(rules);
		await this.writeOverrides(profileId, async (tx) => {
			if (
				effective.rejectedSeriesIds.length === 0 &&
				effective.rewatchSeriesIds.length === 0 &&
				effective.maxAgeDays === DEFAULT_NEXT_UP_RULES.maxAgeDays
			) {
				await this.deleteMany({ profileId, keys: [NEXT_UP_RULES_KEY], tx });
			} else {
				await this.setMany({ profileId, entries: [{ key: NEXT_UP_RULES_KEY, value: JSON.stringify(effective) }], tx });
			}
		});

		return effective;
	}

	/** Every subtitle shift of this profile, keyed by media-file id and by series id. */
	async getSubtitleDelays({ profileId }: { profileId: string }): Promise<SubtitleDelayOverrides> {
		const raw = await this.listByProfileId({ profileId });

		return {
			files: memoDerived(raw, "subtitleFiles", () => freezeDerived(parseSubtitleDelays(raw[MEDIA_SUBTITLE_DELAYS_KEY]))),
			series: memoDerived(raw, "subtitleSeries", () => freezeDerived(parseSubtitleDelays(raw[SERIES_SUBTITLE_DELAYS_KEY]))),
		};
	}

	/** Stores one shift; a null delay removes the entry so the viewer inherits the wider scope again. */
	async setSubtitleDelay({
		profileId,
		scope,
		id,
		delayMs,
	}: {
		profileId: string;
		scope: "file" | "series";
		id: string;
		delayMs: number | null;
	}): Promise<SubtitleDelayOverrides> {
		return await this.writeOverrides(profileId, async (tx) => {
			const raw = await this.listByProfileId({ profileId, tx });
			const delays: SubtitleDelayOverrides = {
				files: parseSubtitleDelays(raw[MEDIA_SUBTITLE_DELAYS_KEY]),
				series: parseSubtitleDelays(raw[SERIES_SUBTITLE_DELAYS_KEY]),
			};
			const current = scope === "file" ? delays.files : delays.series;
			const updated: Record<string, number> = {};
			for (const [savedId, savedDelay] of Object.entries(current)) {
				if (savedId !== id) updated[savedId] = savedDelay;
			}
			if (delayMs !== null) updated[id] = delayMs;

			const key = scope === "file" ? MEDIA_SUBTITLE_DELAYS_KEY : SERIES_SUBTITLE_DELAYS_KEY;
			await this.writeJsonObject({ profileId, key, value: updated, tx });
			if (scope === "file") delays.files = updated;
			else delays.series = updated;

			return delays;
		});
	}

	/**
	 * Runs one read-modify-write of the override JSON in an immediate
	 * transaction. Reading through `tx` is what keeps two concurrent writers from
	 * building their maps from the same stored value; the cache is dropped only
	 * after the transaction commits.
	 */
	private async writeOverrides<T>(profileId: string, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
		const result = await databaseFactory.transaction(work, { immediate: true });
		this.cache.delete(profileId);

		return result;
	}

	private async writeJsonObject({
		profileId,
		key,
		value,
		tx,
	}: {
		profileId: string;
		key: string;
		value: Record<string, unknown>;
		tx: DatabaseTransaction;
	}): Promise<void> {
		if (Object.keys(value).length === 0) {
			await this.deleteMany({ profileId, keys: [key], tx });

			return;
		}

		await this.setMany({ profileId, entries: [{ key, value: JSON.stringify(value) }], tx });
	}

	/**
	 * Persists a partial delta, but only values that differ from the effective
	 * defaults — values equal to a default (or cleared languages) prune the
	 * stored override so the profile keeps inheriting admin changes.
	 */
	async applyUpdate({
		profileId,
		body,
		tx,
	}: {
		profileId: string;
		body: UpdateProfilePreferences;
		tx?: DatabaseTransaction | undefined;
	}): Promise<ProfilePreferences> {
		if (!tx) {
			// Cleared after the commit: a read between the writes and the commit would cache the overrides being replaced.
			const updated = await databaseFactory.transaction(async (innerTx) => await this.applyUpdate({ profileId, body, tx: innerTx }));
			this.cache.delete(profileId);

			return updated;
		}

		const defaults = profileDefaultPreferences();
		const upserts: Array<{ key: string; value: string }> = [];
		const removals: string[] = [];

		for (const key of Object.keys(body)) {
			if (!isProfilePreferenceKey(key)) continue;

			const rawValue: unknown = Reflect.get(body, key);
			if (
				rawValue !== undefined &&
				rawValue !== null &&
				typeof rawValue !== "string" &&
				typeof rawValue !== "boolean" &&
				typeof rawValue !== "number"
			)
				continue;

			const value = normalizePreferenceValue(key, rawValue);
			if (value === undefined) continue;

			if (value === null || value === Reflect.get(defaults, key)) removals.push(key);
			else upserts.push({ key, value: serializeProfilePreference(key, value) });
		}

		await this.deleteMany({ profileId, keys: removals, tx });
		await this.setMany({ profileId, entries: upserts, tx });

		return await this.getEffective({ profileId, tx });
	}

	/** Removes all stored overrides — the profile falls back to the admin defaults. */
	async reset({ profileId, tx }: { profileId: string; tx?: DatabaseTransaction | undefined }): Promise<ProfilePreferences> {
		await this.database.getClient({ tx }).delete(this.table).where(eq(this.table.profileId, profileId));
		// A transactional write is not visible to other connections yet; its
		// top-level caller invalidates after commit instead.
		if (!tx) this.cache.delete(profileId);

		return await this.getEffective({ profileId, tx });
	}

	/** Replaces the target profile's overrides with a copy of the source profile's, in one transaction. */
	async copyFrom({ sourceProfileId, targetProfileId }: { sourceProfileId: string; targetProfileId: string }): Promise<ProfilePreferences> {
		const overrides = await this.listByProfileId({ profileId: sourceProfileId });

		await databaseFactory.transaction(async (tx) => {
			await this.database.getClient({ tx }).delete(this.table).where(eq(this.table.profileId, targetProfileId));
			await this.setMany({
				profileId: targetProfileId,
				entries: Object.entries(overrides).map(([key, value]) => ({ key, value })),
				tx,
			});
		});
		this.cache.delete(targetProfileId);

		return await this.getEffective({ profileId: targetProfileId });
	}

	/** Persists validated override entries supplied by the user-data adoption writer. */
	async adoptOverrides({
		profileId,
		entries,
		tx,
	}: {
		profileId: string;
		entries: Array<{ key: string; value: string }>;
		tx?: DatabaseTransaction | undefined;
	}): Promise<void> {
		await this.setMany({ profileId, entries, tx });
	}

	private async setMany({
		profileId,
		entries,
		tx,
	}: {
		profileId: string;
		entries: Array<{ key: string; value: string }>;
		tx?: DatabaseTransaction | undefined;
	}): Promise<void> {
		if (entries.length === 0) return;

		const now = new Date();
		await preferences.upsert({
			values: entries.map((entry) => ({ profileId, key: entry.key, value: entry.value, createdAt: now, updatedAt: now })),
			target: [preferences.table.profileId, preferences.table.key],
			set: { value: excludedColumn(preferences.table.value), updatedAt: now },
			tx,
		});
		if (!tx) this.cache.delete(profileId);
	}

	private async deleteMany({
		profileId,
		keys,
		tx,
	}: {
		profileId: string;
		keys: string[];
		tx?: DatabaseTransaction | undefined;
	}): Promise<void> {
		if (keys.length === 0) return;

		await this.database
			.getClient({ tx })
			.delete(this.table)
			.where(and(eq(this.table.profileId, profileId), inArray(this.table.key, keys)));
		if (!tx) this.cache.delete(profileId);
	}
}

export const profilePreferencesRepository = new ProfilePreferencesRepository();

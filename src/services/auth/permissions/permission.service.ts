import type { ApiKeyScope, MeNavigation, Permission, User } from "@reelvault/sdk/common";

import type { ResolvedProfilePolicy } from "@/services/users/profiles/profile-policy.service";

/** The account shape the permission decision needs; `null` is an anonymous request. */
type Principal = Pick<User, "role"> | null | undefined;

type Navigation = MeNavigation;

/** Only the policy flags that change which pages this session should be offered. */
type NavigationPolicy = Pick<ResolvedProfilePolicy, "blockPlayback" | "blockDownloads" | "blockProfileCreation">;

/**
 * Admin owns every server-owned permission. The `adminOnly` route macro stays
 * the enforcement fast-path; this list only tells clients what to offer.
 */
const ADMIN_PERMISSIONS: readonly Permission[] = Object.freeze([
	"admin.access",
	"library.manage",
	"metadata.edit",
	"metadata.delete",
	"metadata.refresh",
	"media.manage",
	"user.manage",
	"plugin.manage",
	"server.update",
	"settings.manage",
	"audit.read",
	"download.manage",
	"playback.play",
	"playlists.manage.own",
]);

/** Self-service defaults: play anything the profile may access, own its playlists. */
const USER_PERMISSIONS: readonly Permission[] = Object.freeze(["playback.play", "playlists.manage.own"]);

/**
 * Stable client route ids. They are contract values, not URLs: the client maps
 * them to its own paths. Admin and plugin ids are namespaced so they cannot
 * collide with a user page id.
 *
 * - playback pages need `playback.play`
 * - the playlists page needs `playlists.manage.own`
 * - every admin page needs `admin.access`
 * - `hidden` lists the pages this session must not offer
 * - `pluginPages` is reserved for plugin-provided navigation (later WP)
 */
const PLAYBACK_ROUTE_IDS: readonly string[] = Object.freeze([
	"home",
	"library",
	"search",
	"history",
	"collections",
	"playlists",
	"player",
	"settings",
	"my",
	"downloads",
	"remote",
]);
const ADMIN_ROUTE_IDS: readonly string[] = Object.freeze([
	"admin.dashboard",
	"admin.libraries",
	"admin.metadata",
	"admin.media",
	"admin.users",
	"admin.plugins",
	"admin.settings",
	"admin.audit",
	"admin.jobs",
	"admin.updates",
	"admin.backups",
]);

/**
 * The permissions of a role. Unknown roles get the self-service defaults; anonymous
 * gets none. A read-only API key never holds admin permissions, matching the
 * `adminOnly` guard that refuses it on every admin read as well as every write.
 */
export function getPermissions(user: Principal, apiKeyScope?: ApiKeyScope): Permission[] {
	if (!user) return [];
	if (apiKeyScope === "read_only") return [...USER_PERMISSIONS];

	return user.role === "admin" ? [...ADMIN_PERMISSIONS] : [...USER_PERMISSIONS];
}

/**
 * The permissions the client is told about for the active profile. A profile
 * held by a switch-locking policy keeps only the self-service ones, matching
 * the `adminOnly` guard that refuses it.
 */
export function getProfilePermissions(
	user: Principal,
	policy: Pick<ResolvedProfilePolicy, "lockSwitching"> | undefined,
	apiKeyScope?: ApiKeyScope,
): Permission[] {
	if (!user) return [];
	if (!policy?.lockSwitching) return getPermissions(user, apiKeyScope);

	// A locked profile keeps exactly the self-service defaults, in their own order.
	return [...USER_PERMISSIONS];
}

/** A role-based check for use beside the existing route guards, not instead of them. */
export function hasPermission(user: Principal, permission: Permission): boolean {
	return getPermissions(user).includes(permission);
}

/**
 * Static navigation ids derived from the permissions the session holds and the
 * profile policy the server resolved. This is a hint for the client only: every
 * request is still authorized server-side.
 */
export function getNavigation(permissions: readonly Permission[], policy?: NavigationPolicy): Navigation {
	const isAdmin = permissions.includes("admin.access");
	const canPlay = permissions.includes("playback.play");
	const hidden = [...(isAdmin ? [] : ADMIN_ROUTE_IDS), ...(canPlay ? [] : PLAYBACK_ROUTE_IDS)];
	// Policy-hidden pages are blocked in both lists: clients that read only `user`
	// and clients that AND `hidden` see the same offer.
	const hideProfileCreation = policy?.blockProfileCreation === true;
	const hidePlayback = policy?.blockPlayback === true;
	const hideDownloads = policy?.blockDownloads === true;
	// Profile management lives on "my"; a profile that forbids creating siblings
	// must not offer that page even though its role still holds playback.play.
	if (hideProfileCreation && !hidden.includes("my")) hidden.push("my");
	// A policy that blocks playback keeps browsing: the player and remote pages go.
	if (hidePlayback) {
		if (!hidden.includes("player")) hidden.push("player");
		if (!hidden.includes("remote")) hidden.push("remote");
	}
	if (hideDownloads && !hidden.includes("downloads")) hidden.push("downloads");
	let user: string[] = [];
	if (canPlay) {
		user = [...PLAYBACK_ROUTE_IDS];
		if (hideProfileCreation) removePage(user, "my");
		if (hidePlayback) {
			removePage(user, "player");
			removePage(user, "remote");
		}
		if (hideDownloads) removePage(user, "downloads");
	}

	return {
		admin: isAdmin ? [...ADMIN_ROUTE_IDS] : [],
		user,
		hidden,
		pluginPages: [],
	};
}

/** Removes one page id in place; an id that is not offered is left alone. */
function removePage(pages: string[], pageId: string): void {
	const index = pages.indexOf(pageId);
	if (index !== -1) pages.splice(index, 1);
}

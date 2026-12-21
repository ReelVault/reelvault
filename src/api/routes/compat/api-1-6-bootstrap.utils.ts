import { isRecord } from "@/utils/types/type.utils";

import { bodyOf, type Dispatch, enc, jsonOf, jsonResponse, NO_BYTES, targetRequest } from "./api-1-6.utils";

/**
 * 1.6 answered the whole viewer in one `GET /bootstrap`. 1.7 has no such view, so this reads the same resources the
 * website composes (server, setup and announcement, then the caller's identity, permissions, navigation and
 * preferences) and returns them in the 1.6 shape. A caller without a session gets `session: null`, as before.
 */
export async function composeBootstrap(request: Request, dispatch: Dispatch): Promise<Response> {
	const get = (path: string, query?: Record<string, string>): Promise<Response> =>
		dispatch(targetRequest(request, { method: "GET", path, query }, NO_BYTES, { parseAnswer: true }));
	const [server, setup, announcement] = await Promise.all([
		get("/server", { include: "capabilities" }),
		get("/setup"),
		get("/announcement"),
	]);
	const failed = [server, setup].find((answer) => !answer.ok);
	if (failed) return failed;

	// No announcement set is a 404 in 1.7 and `null` in 1.6.
	let announcementBody: unknown = null;
	if (announcement.ok) announcementBody = await bodyOf(announcement);
	const [setupBody, serverBody] = await Promise.all([jsonOf(setup), jsonOf(server)]);
	const base = {
		server: { ...serverBody, capabilities: isRecord(serverBody.capabilities) ? serverBody.capabilities : {} },
		setup: setupBody,
		announcement: announcementBody,
	};
	const signedOut = { ...base, session: null, navigation: { admin: [], user: [], hidden: [], pluginPages: [] }, preferences: null };
	if (setupBody.next === "setup" || setupBody.next === "login") return jsonResponse(signedOut);

	const [me, permissions, navigation] = await Promise.all([get("/me"), get("/me/permissions"), get("/me/navigation")]);
	if (me.status === 401) return jsonResponse(signedOut);
	const failedAccount = [me, permissions, navigation].find((answer) => !answer.ok);
	if (failedAccount) return failedAccount;

	const meBody = await jsonOf(me);
	const profile = isRecord(meBody.profile) ? meBody.profile : null;
	let preferences: unknown = null;
	if (profile) {
		const profileId = typeof profile.id === "string" ? profile.id : "";
		const effective = await get(`/me/profiles/${enc(profileId)}/preferences`);
		if (!effective.ok) return effective;
		preferences = { effective: await jsonOf(effective) };
	}
	if (!meBody.user) return jsonResponse(signedOut);

	return jsonResponse({
		...base,
		session: { user: meBody.user, profile, ...(await jsonOf(permissions)) },
		navigation: await jsonOf(navigation),
		preferences,
	});
}

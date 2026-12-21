import { expect, test } from "bun:test";

import { resolveLocalVideoTitle } from "./local-video-title.utils";

test("names a video in a library root after its file", () => {
	expect(resolveLocalVideoTitle("/media/home/Summer.Trip.2024.mp4", ["/media/home"])).toBe("Summer Trip");
});

test("names a video in a subfolder after its folder", () => {
	expect(resolveLocalVideoTitle("/media/home/Wedding/clip01.mkv", ["/media/home"])).toBe("Wedding");
});

test("uses the longest matching library root as the boundary", () => {
	expect(resolveLocalVideoTitle("/media/home/Trips/Rome/video.mp4", ["/media", "/media/home/Trips"])).toBe("Rome");
});

test("falls back to the file name when no library roots are known", () => {
	expect(resolveLocalVideoTitle("/media/home/Wedding/clip01.mkv")).toBe("clip01");
});

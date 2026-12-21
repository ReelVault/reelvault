import { DOWNLOAD_STATUSES } from "@reelvault/sdk/common";

export const DOWNLOAD_QUALITIES = ["original", "1080p-high", "720p-mobile", "480p-low"] as const;
export type DownloadQuality = (typeof DOWNLOAD_QUALITIES)[number];

export { DOWNLOAD_STATUSES };
export type DownloadStatus = (typeof DOWNLOAD_STATUSES)[number];

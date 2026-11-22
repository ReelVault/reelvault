type IgnoredAssetReason = "unsupported-artwork-type";

export interface IgnoredLocalAsset {
	readonly path: string;
	readonly fileName: string;
	readonly reason: IgnoredAssetReason;
}

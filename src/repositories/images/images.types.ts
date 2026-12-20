/** An owner row a caller already loaded: its stable key and the image it points at. */
export interface ImageOwnerRef {
	stableKey: string;
	imageId: string | null;
}

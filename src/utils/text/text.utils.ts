/** Whether the code unit is one of the ECMAScript trim characters (`String.prototype.trim`). */
export function isTrimSpaceCode(code: number): boolean {
	if (code === 32 || (code >= 9 && code <= 13)) return true;
	if (code < 160) return false;

	return (
		code === 160 ||
		code === 5760 ||
		(code >= 8192 && code <= 8202) ||
		code === 8232 ||
		code === 8233 ||
		code === 8239 ||
		code === 8287 ||
		code === 12288 ||
		code === 65279
	);
}

/** Whether `value` holds an ASCII control character (C0 or DEL), which no displayed text should. */
export function hasControlCharacter(value: string): boolean {
	// Code units, not code points: every control character is BMP, and both
	// halves of a surrogate pair are far above the checked range.
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code <= 0x1f || code === 0x7f) return true;
	}

	return false;
}

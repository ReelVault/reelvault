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

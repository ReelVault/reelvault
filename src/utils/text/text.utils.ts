/** Whether `value` holds an ASCII control character (C0 or DEL), which no displayed text should. */
export function hasControlCharacter(value: string): boolean {
	for (const character of value) {
		const codePoint = character.codePointAt(0) ?? 0;
		if (codePoint <= 0x1f || codePoint === 0x7f) return true;
	}

	return false;
}

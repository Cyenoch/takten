/** Bytes of `text` as UTF-8. Mini games have no TextEncoder. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else {
      // The two halves of a character take 4 bytes together; a lone half is written as U+FFFD, like the rest here.
      const next = unit >= 0xd800 && unit < 0xdc00 ? text.charCodeAt(i + 1) : 0;
      const pair = next >= 0xdc00 && next < 0xe000;
      bytes += pair ? 4 : 3;
      if (pair) i++;
    }
  }
  return bytes;
}

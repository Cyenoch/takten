/** In browsers. Other hosts have a file of their own. */
export function describeHost(): string {
  return typeof navigator === "undefined" ? "headless" : navigator.userAgent;
}

/** Call it from a press: browsers refuse it otherwise. */
export async function copyText(text: string): Promise<void> {
  // Missing on pages without https, such as one from a computer in the same Wi-Fi.
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  // 16 px keeps iOS from zooming in.
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
  document.body.appendChild(field);
  field.focus();
  field.setSelectionRange(0, text.length);
  const copied = document.execCommand("copy");
  field.remove();
  if (!copied) throw new Error("the browser refused");
}

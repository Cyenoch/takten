import { expect, test } from "bun:test";

import { imageSize } from "./index";

const image = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

// Every file is 5 x 3 pixels, written by sharp.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAYAAABbNsX4AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWM4YSTSgI4ZiBYEAOYpF1N0wHrMAAAAAElFTkSuQmCC";
const FILES = {
  png: PNG,
  jpeg: "/9j/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAADAAUDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAL/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIABf//Z",
  "webp, lossy":
    "UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoFAAMAAUAmJaACdLoB+AADsAD+7/3D/zBK/INzr/+5wPYOPYOP4kAA",
  "webp, lossy with alpha":
    "UklGRl4AAABXRUJQVlA4WAoAAAAQAAAABAAAAgAAQUxQSAoAAAABB1DAiAhERP8DVlA4IC4AAADQAQCdASoFAAMAAUAmJaACdLoB+AADsAD+7/3D/zBK/INzr/+5wPYOPYOP4kAA",
  "webp, lossless": "UklGRh4AAABXRUJQVlA4TBEAAAAvBIAAEAdQmSKXooCBiOh/AAA=",
  gif: "R0lGODlhBQADAIAAAExpccgyFCH5BAUAAAAALAAAAAAFAAMAAAIDjI9ZADs=",
  avif: "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAAXBtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAADRpbG9jAAAAAERAAAIAAQAAAAABlAABAAAAAAAAACUAAgAAAAABuQABAAAAAAAAABEAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABhdjAxAAAAABVpbmZlAgAAAAACAABhdjAxAAAAAA5waXRtAAAAAAABAAAAr2lwcnAAAACKaXBjbwAAAAxhdjFDgSACAAAAABRpc3BlAAAAAAAAAAUAAAADAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgQAcAAAAAA5waXhpAAAAAAEIAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1zOmF1eGlsaWFyeTphbHBoYQAAAAAdaXBtYQAAAAAAAAACAAEDgQIDAAIEhAIFhgAAABppcmVmAAAAAAAAAA5hdXhsAAIAAQABAAAAPm1kYXQSAAoIOAhk0gIaDSAyFxlCYwTAADQAAJBAyRxhRqZm1gXUMh2AEgAKBRgIZMKgMgYYAAABQA8=",
  svg: btoa('<?xml version="1.0"?><svg viewBox="0 0 10 6" width="5" height="3px"></svg>'),
};

for (const [format, base64] of Object.entries(FILES)) {
  test(`the size of a ${format} image comes from its header`, () => {
    expect(imageSize(image(base64))).toEqual({ width: 5, height: 3 });
  });
}

test("an SVG without a size has none, and a file that is cut off or no image at all is an error", () => {
  expect(imageSize(new TextEncoder().encode('<svg viewBox="0 0 10 6"/>'))).toBeUndefined();
  expect(() => imageSize(image(PNG).subarray(0, 20))).toThrow("damaged");
  expect(() => imageSize(new TextEncoder().encode("404 not found"))).toThrow("damaged");
});

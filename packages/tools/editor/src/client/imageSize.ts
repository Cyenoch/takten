import { useEffect, useState } from "react";

import { useEditor } from "./hooks";

/** The size of an image of the assets folder in pixels, once it is known. */
export function useImageSize(
  texture: string,
): { readonly width: number; readonly height: number } | null {
  const editor = useEditor();
  const url = texture === "" ? "" : editor.assetUrl(texture);
  const [loaded, setLoaded] = useState<{ url: string; width: number; height: number } | null>(null);
  useEffect(() => {
    if (url === "") return;
    let wanted = true;
    void imageSize(url).then((size) => wanted && size && setLoaded({ url, ...size }));
    return () => void (wanted = false);
  }, [url]);
  return loaded?.url === url ? loaded : null;
}

/** Null if the file is not an image that the browser can read. */
export async function imageSize(url: string): Promise<{ width: number; height: number } | null> {
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
  } catch {
    return null;
  }
  return { width: image.naturalWidth, height: image.naturalHeight };
}

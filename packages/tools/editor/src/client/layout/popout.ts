const nameOf = (id: string) => `takten-editor-${id}`;

/** The window keeps its own page while the editor loads again; only its content and styles are new. */
function prepare(page: Window, id: string, title: string): void {
  const { document: target } = page;
  target.title = title;
  target.documentElement.lang = document.documentElement.lang;
  target.documentElement.dataset.panel = id;
  target.head.querySelectorAll("link").forEach((link) => link.remove());
  for (const { href } of document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")) {
    const link = target.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    target.head.append(link);
  }
  target.body.replaceChildren();
}

/** Null if the browser does not allow it. Only works while a press or a key is handled. */
export function openPopout(id: string, title: string): Window | null {
  const page = window.open("", nameOf(id), "popup,width=440,height=680");
  if (!page) return null;
  if (page.document.documentElement.dataset.panel !== id) {
    const script = page.document.createElement("script");
    script.src = `${location.origin}/_editor/popout.js`;
    page.document.head.append(script);
  }
  prepare(page, id, title);
  return page;
}

/** The window that was open before the editor loaded again; null if it was closed meanwhile. */
export function rejoinPopout(id: string, title: string): Window | null {
  const page = window.open("", nameOf(id));
  if (!page) return null;
  if (page.document.documentElement.dataset.panel !== id) {
    page.close();
    return null;
  }
  prepare(page, id, title);
  return page;
}

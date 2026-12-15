/** For mini-game hosts without `navigator`, which Pixi reads while it loads, before anyone can give it an adapter. */
if (typeof navigator === "undefined") {
  Object.assign(globalThis, { navigator: { userAgent: "" } });
}

export {};

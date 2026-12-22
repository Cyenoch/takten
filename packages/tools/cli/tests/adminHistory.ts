// Run by release:verify in the installed CLI's freshly built admin directory.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { openWebView } from "@takten/tools-host";

import { eventually } from "./testbed";

const id = "9007199254740993";
const player = "/api/admin/players/" + id;
const session = {
  operatorId: "support",
  target: "test",
  context: "test-operator",
  permissions: ["players.read", "wallet.read", "audit.read", "credits.read", "credits.issue"],
};
const assets = new Map(readdirSync("dist").map((name) => ["/" + name, Bun.file("dist/" + name)]));
await using view = await openWebView({ width: 1280, height: 800 });

const next = `[...document.querySelectorAll("button")].find(b => b.textContent === "Next")`;
const read = () =>
  view.evaluate<{ rows: string; page: string; busy: boolean; error: string }>(`({
    rows: document.querySelector("tbody")?.innerText ?? "",
    page: document.body.innerText.match(/Page [0-9]+/)?.[0] ?? "",
    busy: ${next}?.getAttribute("aria-busy") === "true",
    error: document.querySelector('[role="alert"]')?.innerText ?? "",
  })`);

for (const { history, currency, canIssue } of [
  { history: "transactions", currency: " gold ", canIssue: false },
  { history: "credits", currency: "gold", canIssue: true },
]) {
  const ledger = history === "transactions";
  const path = player + (ledger ? "/entries" : "/credits");
  const delayed = Promise.withResolvers<Response>();
  let attempts = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const file = assets.get(pathname === "/players/" + id ? "/index.html" : pathname);
      if (file) return new Response(file);
      if (pathname === "/api/admin/session") return Response.json(session);
      if (pathname === player) return Response.json({ id, name: "Mira" });
      if (pathname === player + "/wallet") {
        return Response.json({ currency, balance: "2", version: "2" });
      }
      if (pathname !== path) return new Response(null, { status: 404 });
      const cursor = searchParams.get("cursor");
      if (cursor && cursor !== "older") return new Response(null, { status: 400 });
      if (cursor && ++attempts === 1) return delayed.promise;
      const marker = cursor ? "OLDER" : "NEWER";
      const common = {
        txId: marker,
        currency,
        amount: "1",
        balanceAfter: cursor ? "1" : "2",
        createdAtMs: cursor ? 1000 : 2000,
      };
      const item = ledger
        ? { ...common, id: marker, kind: marker }
        : {
            ...common,
            ticket: marker,
            reason: "Refund",
            playerId: id,
            operatorId: "support",
            target: "test",
          };
      return Response.json({ items: [item], nextCursor: cursor ? undefined : "older" });
    },
  });
  try {
    await view.navigate(new URL("/players/" + id + "?view=" + history, server.url).href);
    await eventually(read, (state) => state.page === "Page 1" && state.rows.includes("NEWER"));
    const page = await eventually(
      () => view.evaluate<string>("document.body.innerText"),
      (text) => text.includes("Wallet balance"),
    );
    assert.match(page, /Find receipt/);
    assert.equal(page.includes("Issue credit"), canIssue, `Credit availability for "${currency}"`);
    await view.evaluate(next + ".click()");
    const pending = await eventually(read, (state) => attempts === 1 && state.busy);
    assert.equal(pending.page, "Page 1");
    assert.match(pending.rows, /NEWER/);
    delayed.resolve(Response.json({ _tag: "ServiceUnavailable" }, { status: 503 }));
    const failed = await eventually(read, (state) => !state.busy && state.error.length > 0);
    assert.match(failed.error, /page 2/);
    assert.equal(failed.page, "Page 1");
    assert.match(failed.rows, /NEWER/);
    await view.evaluate(next + ".click()");
    const retried = await eventually(read, (state) => state.page === "Page 2");
    assert.match(retried.rows, /OLDER/);
    assert.doesNotMatch(retried.rows, /NEWER/);
    assert.equal(retried.error, "");
    assert.equal(attempts, 2);
  } finally {
    delayed.resolve(new Response(null, { status: 503 }));
    await server.stop(true);
  }
}

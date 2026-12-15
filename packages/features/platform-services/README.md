# `@takten/platform-services`

What a host app offers besides running the game: login, name and picture, consent to the privacy policy, sharing, ads, payment, friend leaderboards, vibration, updates, analytics and crash reports. Every service is an optional Effect `Context.Service` (`@takten/platform-services/<Name>`), so the same game runs where there is none.

```ts
import { Effect } from "effect";

const services = {
  wechat: () =>
    wechatServices({ rewardedAds: { revive: ids.reviveAd }, payment: { offerId: ids.offer } }),
  douyin: () => douyinServices({ rewardedAds: { revive: ids.reviveAd }, payment: {} }),
  web: () => fakeServices(),
};

const ads = app.tryGet(RewardedAd); // undefined: leave the button out
if (ads) {
  app.fork(
    ads.show("revive").pipe(
      Effect.tap((outcome) => (outcome === "completed" ? Effect.sync(revive) : Effect.void)),
      Effect.catchReason("AdError", "Unavailable", () => Effect.void),
    ),
  );
}
```

A service is provided only if the client has the calls and the config has the ids. All ids come from the project; keys and secrets belong on the server and have no place in the config.

Asynchronous host calls return `Effect.Effect<A, E>` with `Schema.TaggedError` errors carrying a tagged `reason` field (`LoginError`, `PrivacyError`, `ShareError`, `ProfileError`, `AdError`, `PaymentError`, `LeaderboardError`, `DouyinError`) so callers can match causes with `Effect.catchReason` / `Effect.catchReasons` / `Effect.unwrapReason`. Synchronous presentation/hot-path methods (`preload`, `state`, `onState`, `onEnter`, `vibrate`, `track`, `report`, `scroll`, `hide`) have zero Effect overhead.

Nothing here has run on a WeChat or Douyin client yet. The tests use hosts that answer as the official documentation says; where that documentation could not be read (much of Douyin's), the code says Unverified.

## Privacy

WeChat gives friends' scores and the player's name only after the player agreed to the privacy policy in the host's console. The services ask by themselves, when the player uses them, and fail with `PrivacyDenied` after a refusal: hide that part and go on. Draw the dialog yourself, or the host shows its own if that is switched on in its console:

```ts
const privacy = app.tryGet(Privacy); // undefined: this host does not ask
privacy?.setPrompt(({ reason, answer }) =>
  openDialog({
    text: t(`privacy.${reason ?? "other"}`), // "friends", "profile" or what you gave to `ensure`
    onPolicy: () => app.fork(privacy.openPolicy()),
    onAgree: () => answer(true), // from the touch itself, or the host refuses it
    onRefuse: () => answer(false),
  }),
);
```

A refusal holds until the game restarts. A button "change my mind" calls `privacy.ensure("friends", { again: true })`. On Douyin there is no `Privacy`; whether it has such a consent is unverified, so check its rules before you release there. Every kind of data that a service uses must also be declared in the console; otherwise its calls fail with `HostFailure`.

## Payment

Use `createPurchases` (scoped to a `Scope`) rather than `Payment.pay` alone. It stores the order before the player pays and polls your server in the background until it knows, also after a restart, so a purchase is granted once even if the host reported a failure or the game was killed. Open orders, settled order ids and goods live in the same atomic save transaction (e.g. `@takten/save`'s `openKv.update`) so failed writes never leak into visible state and concurrent instances or restarts cannot pay or grant twice:

```ts
// `wallet` is a `KvSlot` from `openKv(...)`. Update `snapshot` only after `wallet.update(...)` commits.
let snapshot = initialWallet; // { gems: 0, orders: [] as string[], settled: {} as Record<string, OrderSettledStatus> }

const purchases =
  yield *
  createPurchases({
    pay: (order: PaymentOrder) => payment.pay(order),
    ask: (orderId) => server.order(orderId), // Effect<OrderAnswer<TGoods>, E>
    onError: (error) => crashes?.report(error, "purchases"), // not a log: the message may hold the order
    orders: {
      open: () => snapshot.orders,
      settled: (id) => snapshot.settled[id],
      add: (id) =>
        Effect.gen(function* () {
          let outcome: OrderAddResult = "added";
          snapshot = yield* wallet.update((w) => {
            const done = w.settled[id];
            if (done) {
              outcome = done;
              return;
            }
            if (w.orders.includes(id)) {
              outcome = "open";
              return;
            }
            w.orders.push(id);
          });
          return outcome;
        }),
      settle: (id, settlement) =>
        Effect.gen(function* () {
          let committed = false;
          snapshot = yield* wallet.update((w) => {
            if (w.settled[id] || !w.orders.includes(id)) return;
            w.orders = w.orders.filter((order) => order !== id);
            w.settled[id] = settlement.paid ? "granted" : "notPaid";
            if (settlement.paid) w.gems += settlement.goods.gems;
            committed = true;
          });
          return committed;
        }),
    },
  });
yield * purchases.check(); // at the start, and when the game is shown again
const result = yield * purchases.purchase(order);
```

`pending` is not a failure: show "confirming". Closing the owning `Scope` automatically stops background polling while leaving open orders in the store. A save that is synced between devices can settle one order on both, so keep goods worth money on the server and let `settle` only remove the order.

## Ads

`preload` when the menu opens, and show the button while `state(placement)` is `"ready"`; `onState` tells about changes. WeChat would offer a page to share when it has no ad; the package turns that off and reports `"none"`, because such a page cannot be told from a watched ad. Ad loading times out with `AdError(TimedOut)` and interruption cleanly detaches host listeners and resets the busy lock.

## How the player came in

`Entry` has the query of a shared card, the host's scene number and whether the player came from Douyin's sidebar, at the launch and at every return. `onEnter` calls once per visit.

```ts
app.tryGet(Entry)?.onEnter(({ from }) => {
  if (from === "sidebar") offerSidebarReward(); // once a day is up to your server or save
});
```

How Douyin marks the sidebar is unverified: `launch_from: "homepage"` and `location: "sidebar_card"`.

## Name and picture

`Profile.button(area, done)` goes with a button "use my name". WeChat tells only after a tap on a button of its own, so an invisible one lies over `area`, above everything the game draws: call `remove()` when your button moves, is covered or goes away. Call `press()` when your button is pressed; other hosts ask then. `known()` never asks. `done` receives a `Result.Result<PlayerProfile, ProfileError>`. Keep a name and a picture of your own for players who refuse.

## Updates

`Updates.ready` is true once the host has downloaded a new version. Offer `restart()` in the main menu only, after saving; without it the next cold start uses the new version.

## What the server must verify

Everything here runs on the player's device and can be forged.

| Result                      | What it means                                    | What the server does                                                                                              |
| --------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Login `{ code }`            | There is a one-time code                         | Exchanges it for the player's id with the app secret                                                              |
| Payment success             | The host took the order; it may not be paid yet  | Grants goods on the host's notice or after asking for the balance, once per order                                 |
| Payment `HostFailure`       | Usually not paid, but it can be                  | Is asked about the order before the game offers it again                                                          |
| Rewarded ad `"completed"`   | The client says it was watched; that is no proof | Decides alone about rewards that are kept. Limits per player and day bound the abuse, they do not verify the view |
| Share `"opened"`/`"shared"` | The sheet opened / the client says it was sent   | Nothing: do not give rewards of value for it                                                                      |
| `Entry.query`               | Text from a link anyone can edit                 | Validates invite codes                                                                                            |
| Leaderboard scores          | What the client sent                             | Keeps its own ranking if rank is worth something                                                                  |

The package never logs login codes, orders or host messages, and crash reports carry no error messages. `hostMessage` in a `HostFailure` reason is for the developer: do not send it to analytics.

## Leaderboard

Only the host's open data context, a separate script, may read friends' or group scores. `@takten/platform-services/open-data` is that script: it imports nothing of the engine (under 5 KB minified) and works on both hosts. To ship it, set `"openDataContext": "@takten/platform-services/open-data"` in `takten.json`. The build tells the game whether the script is there, so without that setting there is no `Leaderboard`.

```ts
yield *
  leaderboard.submit("weekly", 42_500, {
    periodId: "2026W12",
    meta: { badge: "Hero", subtitle: "Floor 12 · 0 hits · 4:05" },
    tieBreak: [1, 12, 0],
  });
const canvas =
  yield *
  leaderboard.show(
    "weekly",
    { width: 716, height: 238 },
    {
      layout: "wide",
      row: "rgba(0, 0, 0, 0.25)",
      score: "#ffd35a",
      texts: {
        empty: t("friends.empty"),
        denied: t("friends.denied"),
        failed: t("friends.failed"),
        noGroup: t("friends.noGroup"),
      },
    },
    { scope: "group", shareTicket: entry.current.shareTicket, periodId: "2026W12", dpr: 2 },
  );
draw(canvas);
leaderboard.scroll(dragged);
```

Look and texts come from the game with each `show`. `submit` stores scores under the fixed board name (`{"wxgame": {"score", "update_time"}, "p"?, "m"?, "tb"?}` on WeChat, `"ttgame"` on Douyin; <= 1024 UTF-8 bytes) so weekly boards filter stale periods via `periodId` without key sprawl. Subscribe to `leaderboard.onCanvasEvent` to drive throttled WebGL2 texture uploads on open/scroll/hide. A list that needs more than that is a script of the project (`"openDataContext": "./src/openData.ts"`), which receives the same `OpenDataMessage`s.

## Development and tests

`fakeServicesLayer()` provides a standalone Effect test `Layer` (with `FakeServicesControl`) compatible with `TestClock`, and `fakeServices()` wraps the same controller as an `@takten/core` `Plugin`:

```ts
const fake = fakeServices({ without: [Payment] });
fake.outcomes.rewardedAd = "closed-early";
fake.outcomes.login = Effect.fail(new LoginError({ reason: new DeniedReason({}) }));
fake.setAdState("revive", "none");
fake.enter({ from: "sidebar" });
fake.finishUpdate();
```

`fakeServices({ asksPrivacy: true })` begins with a player who has not agreed yet, `timeout` configures timeouts testable under `TestClock`, and `entry` sets how the game was launched.

## Only one host

`app.tryGet(WechatServices)`: sharing to Moments, buying an item with a payload your server signed, own messages to the open data context, plus growth capabilities: `recorder` (`wx.getGameRecorder` with device-tier auto-gating, state machine, frame/memory circuit breakers and synchronous `operateGameRecorderVideo`), `posterTopic` (`wx.openPhotoTopicView` with explicit `shareFallback` on older base libraries), and `arena` (`wx.getRankManager` with login gating, strict one-to-one `reportFinalScore -> openChallenge` ticketing, and share-card fallback). `app.tryGet(DouyinServices)`: anonymous login, the sidebar, the ranking that Douyin draws itself.

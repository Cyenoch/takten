import type { App, Plugin } from "@takten/core";
import { onFinalEvent } from "@takten/net";
import {
  Box,
  Column,
  createTheme,
  darkTheme,
  FocusScope,
  Icon,
  onCleanup,
  poll,
  pop,
  Row,
  Show,
  signal,
  Text,
  UiApi,
  useFrame,
  type UiChild,
} from "@takten/ui";
import { Button, TextInput } from "@takten/ui-kit";

import { Match, Mode, NOBODY, Phase, RoundEnd } from "./components";
import { Lobby } from "./lobby";
import { COUNT_STEPS, WINS } from "./match";
import { SEAT_COLORS, SEATS } from "./setup";

export const theme = createTheme(darkTheme, {
  colors: { background: "#10151f", surface: "#2a3650", accent: "#ffd166", accentHover: "#ffdf94" },
});

const NAMES = ["Orange", "Blue"] as const;
const KEYS = ["WASD, Space", "Arrows, Right Shift"] as const;
const nameOf = (seat: number) => NAMES[seat as 0 | 1];
const colorOf = (seat: number) => SEAT_COLORS[seat as 0 | 1];
const OUTLINE = { color: "#0b0f17", width: 3 } as const;
/** Shorter waits are normal and only make the picture stutter. */
const SHOW_WAIT_AFTER = 0.5;

/** Everything above the arena. It reads the match and the lobby and changes neither, except through buttons. */
export const hudPlugin: Plugin = {
  name: "tether.hud",
  requires: ["ui", "tether.lobby"],
  build(b) {
    b.startup((app) => {
      const ui = app.get(UiApi);
      ui.mount(() => Scoreboard(app));
      ui.mount(() => Announcement(app));
      ui.mount(() => Menu(app));
    });
  },
};

function Scoreboard(app: App): UiChild {
  const lobby = app.get(Lobby);
  const match = () => app.world.resource(Match);
  const started = poll(() => match().round > 0);
  const ping = poll(() => {
    const rtt = lobby.link() === "online" ? lobby.session?.stats.rtt : undefined;
    return rtt === undefined ? "" : `${Math.round(rtt)} ms`;
  });

  const side = (seat: number) => {
    const wins = poll(() => (seat === 0 ? match().score0 : match().score1));
    const dots = Array.from({ length: WINS }, (_, i) =>
      Box({
        width: 18,
        height: 18,
        radius: "full",
        borderWidth: 3,
        borderColor: colorOf(seat),
        background: () => (wins() > i ? colorOf(seat) : "transparent"),
        scale: () => (wins() > i ? 1.15 : 1),
        transition: "bouncy",
      }),
    );
    // Both sides fill towards the middle.
    return Row({ gap: "sm", direction: seat === 0 ? "row" : "row-reverse" }, [
      Text(() => (lobby.link() !== "local" && lobby.seat === seat ? "You" : nameOf(seat)), {
        color: colorOf(seat),
        fontWeight: "bold",
        fontSize: "lg",
        textOutline: OUTLINE,
      }),
      ...dots,
    ]);
  };

  return Show(
    () => lobby.page() === "game",
    () =>
      Row({ width: "100%", padding: "md", align: "center" }, [
        Box({ basis: 0, grow: 1 }, Text(ping, { color: "textMuted", tabularNumbers: true })),
        Show(started, () => Row({ gap: "xl" }, [side(0), side(1)])),
        Row({ basis: 0, grow: 1, justify: "end" }, [
          Button(
            { variant: "ghost", label: "Leave", onPress: () => lobby.leave() },
            Icon({ name: "close" }),
          ),
        ]),
      ]),
  );
}

type Notice =
  | { readonly kind: "none" }
  | { readonly kind: "room"; readonly code: string }
  | { readonly kind: "away"; readonly seat: number; readonly code: string }
  | { readonly kind: "offline" }
  | { readonly kind: "waiting"; readonly seat: number }
  | { readonly kind: "count"; readonly number: number; readonly first: boolean }
  | { readonly kind: "round"; readonly winner: number }
  | { readonly kind: "match"; readonly winner: number };

/** What the middle of the screen says. Problems with the connection come first. */
function noticeOf(app: App, waited: number, isResultFinal: boolean): Notice {
  const lobby = app.get(Lobby);
  if (lobby.page() !== "game") return { kind: "none" };
  if (lobby.link() === "reconnecting") return { kind: "offline" };
  const { mode, phase, round, timer, winner } = app.world.resource(Match);
  if (mode === Mode.Menu) return { kind: "none" };
  const waitingFor = lobby.session?.stats.waitingFor;
  if (waited > SHOW_WAIT_AFTER && waitingFor !== undefined) {
    return { kind: "waiting", seat: waitingFor };
  }
  switch (phase) {
    case Phase.Waiting:
      return round === 0
        ? { kind: "room", code: lobby.room() }
        : { kind: "away", seat: 1 - (lobby.seat ?? 0), code: lobby.room() };
    case Phase.Countdown:
      return { kind: "count", number: Math.ceil(timer / COUNT_STEPS), first: round === 1 };
    case Phase.RoundOver:
    case Phase.MatchOver:
      // Who comes back after the last hit did not hear of it. By the end of the pause it is certain anyway.
      if (!isResultFinal && timer > 0) return { kind: "none" };
      return { kind: phase === Phase.MatchOver ? "match" : "round", winner };
    default:
      return { kind: "none" };
  }
}

function Announcement(app: App): UiChild {
  const notice = signal<Notice>({ kind: "none" });
  let shown = "";
  let waited = 0;
  // Online, the last hit can be a wrong guess, and nobody should read a winner who was none.
  let isResultFinal = false;
  onCleanup(onFinalEvent(app, RoundEnd, () => void (isResultFinal = true)));
  useFrame((dt) => {
    const { phase } = app.world.resource(Match);
    if (phase !== Phase.RoundOver && phase !== Phase.MatchOver) isResultFinal = false;
    const waiting = app.get(Lobby).session?.stats.waitingFor !== undefined;
    waited = waiting ? waited + dt : 0;
    const next = noticeOf(app, waited, isResultFinal);
    const key = JSON.stringify(next);
    if (key === shown) return;
    shown = key;
    notice.set(next);
  });
  return Box(
    {
      position: "absolute",
      inset: 0,
      display: "stack",
      justify: "center",
      align: "center",
      hit: "ignoreSelf",
    },
    () => Notices(app, notice()),
  );
}

const big = (text: string, color: number | "text" = "text") =>
  Text(text, { fontSize: 64, fontWeight: "bold", color, textOutline: { ...OUTLINE, width: 5 } });
const small = (text: string) => Text(text, { fontSize: "lg", textOutline: OUTLINE });
const panel = (children: UiChild[]) =>
  Column(
    {
      align: "center",
      gap: "sm",
      padding: "lg",
      radius: "lg",
      background: "surface",
      shadow: "lg",
      enter: { opacity: 0, y: 16 },
      transition: "bouncy",
    },
    children,
  );
const roomCode = (code: string) =>
  Text(code, { fontSize: 56, fontWeight: "bold", letterSpacing: 8, color: "accent" });

function Notices(app: App, notice: Notice): UiChild {
  switch (notice.kind) {
    case "none":
      return undefined;
    case "room":
      return panel([small("Room code"), roomCode(notice.code)]);
    case "away":
      return panel([
        small(`${nameOf(notice.seat)} lost the connection`),
        roomCode(notice.code),
        small("The game goes on when they are back"),
      ]);
    case "offline":
      return panel([small("Connection lost"), small("Reconnecting…")]);
    case "waiting":
      return panel([small(`No signal from ${nameOf(notice.seat)}`)]);
    case "count": {
      const number = big(String(notice.number));
      pop(number, { scale: 1.6 });
      const seat = app.get(Lobby).seat;
      const hint = (who: number, keys: string) =>
        Text(keys, {
          color: colorOf(who),
          fontSize: "lg",
          textOutline: OUTLINE,
          textWrap: "none",
        });
      if (!notice.first) return number;
      // Below the number, which stays in the middle.
      return Box({ align: "center" }, [
        number,
        Row(
          { position: "absolute", top: "100%", gap: "xl", paddingTop: "lg" },
          seat === undefined
            ? [hint(0, KEYS[0]), hint(1, KEYS[1])]
            : hint(seat, "WASD or arrows, Space"),
        ),
      ]);
    }
    case "round": {
      const text =
        notice.winner === NOBODY
          ? big("Draw")
          : big(`${nameOf(notice.winner)} wins the round`, colorOf(notice.winner));
      pop(text, { scale: 1.3 });
      return text;
    }
    case "match":
      return MatchEnd(app, notice.winner);
  }
}

/** Space reels and also presses buttons: without this, whoever still fights would skip the result. */
const BUTTONS_AFTER_SECONDS = 1.2;

function MatchEnd(app: App, winner: number): UiChild {
  const lobby = app.get(Lobby);
  const votes = poll(() => app.world.resource(Match).rematch);
  const own = () => lobby.seat !== undefined && (votes() & (1 << lobby.seat)) !== 0;
  const others = () =>
    lobby.seat !== undefined && (votes() & ~(1 << lobby.seat) & ((1 << SEATS) - 1)) !== 0;
  const title = big(`${nameOf(winner)} wins`, colorOf(winner));
  pop(title, { scale: 1.4 });
  const ready = signal(false);
  let shownFor = 0;
  useFrame((dt) => {
    shownFor += dt;
    if (shownFor >= BUTTONS_AFTER_SECONDS) ready.set(true);
  });
  const buttons = () =>
    Row({ gap: "md" }, [
      Button(
        {
          variant: "primary",
          size: "lg",
          action: "rematch",
          autoFocus: true, // Not disabled: the focus would move on to `Menu`, and pressing twice would leave the match.
          opacity: () => (own() ? 0.6 : 1),
        },
        () =>
          own()
            ? `Waiting for ${nameOf(1 - (lobby.seat ?? 0))}`
            : others()
              ? "Accept rematch"
              : "Rematch",
      ),
      Button({ size: "lg", onPress: () => lobby.leave() }, "Menu"),
    ]);
  // Below the title, which stays in the middle.
  return Box({ align: "center" }, [
    title,
    Show(ready, () =>
      FocusScope(
        {
          position: "absolute",
          top: "100%",
          paddingTop: "lg",
          enter: { opacity: 0, y: 16 },
          transition: "bouncy",
        },
        buttons,
      ),
    ),
  ]);
}

function Menu(app: App): UiChild {
  const lobby = app.get(Lobby);
  const joining = signal(false);
  const code = signal("");
  const join = () => {
    if (code.peek().trim() === "") return;
    lobby.join(code.peek().trim().toUpperCase());
  };
  const choices = () => [
    Button(
      { variant: "primary", size: "lg", autoFocus: true, onPress: () => lobby.create() },
      "Create room",
    ),
    Button(
      {
        size: "lg",
        onPress: () => {
          code.set(lobby.lastRoom());
          joining.set(true);
        },
      },
      "Join room",
    ),
    Button({ size: "lg", onPress: () => lobby.playLocal() }, "Two players, one keyboard"),
  ];
  const form = () => [
    TextInput({ value: code, placeholder: "Room code", autoFocus: true, onSubmit: join }),
    Row({ gap: "md" }, [
      Button({ size: "lg", onPress: () => joining.set(false) }, Icon({ name: "chevronLeft" })),
      Button({ variant: "primary", size: "lg", grow: 1, onPress: join }, "Join"),
    ]),
  ];
  return Show(
    () => lobby.page() !== "game",
    () =>
      Box(
        {
          position: "absolute",
          inset: 0,
          display: "stack",
          justify: "center",
          align: "center",
          background: "scrim",
        },
        FocusScope({ width: 340, gap: "md", onBack: () => (joining.set(false), true) }, () => [
          Text("Tether", { fontSize: 72, fontWeight: "bold", textAlign: "center" }),
          Show(lobby.problem, (text) => Text(text, { color: "warning", textAlign: "center" })),
          () =>
            lobby.page() === "connecting"
              ? [
                  Text("Connecting…", { textAlign: "center" }),
                  Button({ size: "lg", onPress: () => lobby.leave() }, "Cancel"),
                ]
              : joining()
                ? form()
                : choices(),
        ]),
      ),
  );
}

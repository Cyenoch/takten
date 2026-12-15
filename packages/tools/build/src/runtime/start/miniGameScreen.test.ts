import { afterEach, expect, spyOn, test } from "bun:test";
import type { StartScreenOptions, StartState } from "@takten/platform";

import { startScreen, type HostDialogs } from "./miniGameScreen";

type Modal = Parameters<HostDialogs["showModal"]>[0];

afterEach(() => void Reflect.deleteProperty(globalThis, "wx"));

function open(texts: Partial<StartScreenOptions["texts"]>) {
  const modals: Modal[] = [];
  const wx: HostDialogs = {
    showLoading() {},
    hideLoading() {},
    showModal: (modal) => void modals.push(modal),
  };
  Object.assign(globalThis, { wx });
  const colors = { background: "#000000", foreground: "#ffffff" };
  const show = startScreen({
    ...colors,
    language: "en",
    texts: texts as StartScreenOptions["texts"],
  });
  const pressed: string[] = [];
  const broken: StartState = {
    status: "failed",
    problem: { reason: "brokenFile", text: "Broken", detail: "a.png" },
    retry: () => pressed.push("retry"),
    playAnyway: () => pressed.push("play"),
  };
  return { modals, show, pressed, broken };
}

test("each button of the dialog does what it says, and an old client's cancel counts", () => {
  const { modals, show, pressed, broken } = open({ retry: "Try", playAnyway: "Play" });
  for (const answer of [
    (modal?: Modal) => modal?.success({ confirm: true }),
    (modal?: Modal) => modal?.success({ confirm: false }),
    // WeChat on Android below 6.7.2.
    (modal?: Modal) => modal?.fail({ errMsg: "showModal:fail cancel" }),
  ]) {
    show(broken);
    answer(modals.at(-1));
  }
  expect(modals[0]).toMatchObject({ content: "Broken\na.png", showCancel: true });
  expect(modals[0]).toMatchObject({ confirmText: "Try", cancelText: "Play" });
  expect(pressed).toEqual(["retry", "play", "play"]);
});

test("hosts refuse a label of more than four characters, so they write their own", () => {
  const { modals, show, broken } = open({ retry: "Try again", playAnyway: "Play" });
  show(broken);
  expect(modals[0]).not.toHaveProperty("confirmText");
  expect(modals[0]).toHaveProperty("cancelText", "Play");
});

test("an answer counts for what the player read, and what failed meanwhile gets its own dialog", () => {
  const { modals, show, pressed, broken } = open({ retry: "Try", playAnyway: "Play" });
  show({
    status: "failed",
    problem: { reason: "network", text: "Offline" },
    retry: () => pressed.push("network"),
  });
  // The network came back by itself, and then a file was broken.
  show({ status: "loading", progress: 0.5 });
  show(broken);
  expect(modals).toHaveLength(1);
  modals[0]?.success({ confirm: false });
  expect(pressed).toEqual(["network"]);
  expect(modals).toHaveLength(2);
  modals[1]?.success({ confirm: false });
  expect(pressed).toEqual(["network", "play"]);
});

test("a dialog that the host could not show is no answer", () => {
  const { modals, show, pressed, broken } = open({ retry: "Try", playAnyway: "Play" });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  show(broken);
  modals[0]?.fail({ errMsg: "showModal:fail system error" });
  expect(pressed).toEqual([]);
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
});

import type { DownloadProblem } from "./downloadError";

/**
 * What a start screen says. The build has all of them in English and Chinese; `startScreen.texts` of `takten.json`
 * changes them or adds a language.
 */
export type StartText =
  | "loading"
  /** Why files do not come. */
  | "network"
  | "server"
  | "storage"
  | "retrying"
  | "brokenFile"
  | "failed"
  /** Why the game cannot draw: what helps is an update of the system, of the host app, or nothing. */
  | "oldSystem"
  | "oldApp"
  | "noWebGL2"
  | "noWebGPU"
  /** Buttons. */
  | "retry"
  | "playAnyway";

export interface StartProblem {
  /**
   * A `DownloadProblem` for files that may still come. "brokenFile": the server or the package does not have it right.
   * "graphics": there is no WebGL2 or WebGPU. "error": anything else that the game threw.
   */
  readonly reason: DownloadProblem | "brokenFile" | "graphics" | "error";
  /** In the player's language. */
  readonly text: string;
  /** For whoever helps the player: the files, or the message of the error. */
  readonly detail?: string;
}

export type StartState =
  | {
      readonly status: "loading";
      /** 0 to 1, and never back. 0 while nothing is known yet. */
      readonly progress: number;
      /** Files do not come right now, and are tried again by themselves. */
      readonly problem?: StartProblem;
    }
  | {
      /** Nothing goes on without the player. */
      readonly status: "failed";
      readonly problem: StartProblem;
      /** Missing where it cannot help. */
      readonly retry?: () => void;
      /** For a broken file that the game can start without, e.g. a picture. */
      readonly playAnyway?: () => void;
    }
  /** The first picture of the game was just drawn. Nothing follows. */
  | { readonly status: "started" };

export interface StartScreenOptions {
  /** `startScreen.background` and `startScreen.foreground` of `takten.json`, as `#rrggbb`. */
  readonly background: string;
  readonly foreground: string;
  /** Accent color (`#rrggbb`) for progress indicators, primary actions, and focus rings. */
  readonly accent?: string;
  /** Display title on the start screen. Empty string hides the title. */
  readonly title?: string;
  /** Optional subtitle or studio line shown beneath the title. */
  readonly subtitle?: string;
  /** Resolved logo image URL or inline data URI when `startScreen.logo` is configured. */
  readonly logoUrl?: string;
  /** Resolved background image URL or inline data URI when `startScreen.backgroundImage` is configured. */
  readonly backgroundImageUrl?: string;
  /** Whether to show the subtle Takten engine badge at the bottom (default: true). */
  readonly engineBadge?: boolean;
  /** Whether to show the loading status label and percentage readout (default: true). */
  readonly showProgressText?: boolean;
  /** Delay in milliseconds before revealing the loading UI so fast boots stay clean (default: 200). */
  readonly appearDelayMs?: number;
  /** Minimum display duration in milliseconds before fading out on `started` (default: 0). */
  readonly minDisplayMs?: number;
  /** Of the texts. */
  readonly language: string;
  readonly texts: Readonly<Record<StartText, string>>;
}

/**
 * Shows the start of a game, from before its code has arrived until its first picture. The module that
 * `startScreen.use` of `takten.json` names exports one as `startScreen`. It is called once, and what it returns at
 * every change.
 */
export type StartScreen = (options: StartScreenOptions) => (state: StartState) => void;

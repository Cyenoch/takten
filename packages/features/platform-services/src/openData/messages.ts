// Imports nothing: the open data context is a script of its own.

/** Primitive values allowed in compact leaderboard entry metadata. */
export type LeaderboardMetaValue = string | number | boolean;

/** Compact per-entry metadata stored alongside a score (keep small for the host's 1024 B KV limit). */
export type LeaderboardMeta = Readonly<Record<string, LeaderboardMetaValue>>;

/** Rule for formatting one metadata field into a row's subtitle line. */
export interface LeaderboardSubtitleField {
  readonly key: string;
  readonly prefix?: string;
  readonly suffix?: string;
}

/** How a leaderboard looks. Sizes are in logical pixels of the canvas. */
export interface LeaderboardStyle {
  /** `low` for times, where less is better. Default `high`. */
  readonly best?: "high" | "low";
  /** `"list"` (default) or `"wide"` (card layout, e.g. 716x238, with medals, badge, subtitle and scrollbar). */
  readonly layout?: "list" | "wide";
  /** CSS font family, default `sans-serif`. The open data context cannot use fonts that the game loaded. */
  readonly font?: string;
  /** Default: a seventh of the height in `"list"`, or ~62 px in `"wide"`. */
  readonly rowHeight?: number;
  /** CSS colors. Without `background` the canvas is transparent between the rows, without `row` behind them too. */
  readonly background?: string;
  readonly row?: string;
  readonly text?: string;
  readonly rank?: string;
  readonly score?: string;
  readonly subtitle?: string;
  readonly badgeBackground?: string;
  readonly badgeText?: string;
  /** Top-3 rank medal colors in `"wide"` layout. */
  readonly medals?: readonly [string, string, string];
  /** Optional metadata fields formatted into the subtitle when `meta.subtitle` is not provided. */
  readonly subtitleFields?: readonly LeaderboardSubtitleField[];
  /** Separator between formatted subtitle fields. Default `" · "`. */
  readonly subtitleSeparator?: string;
  /** Shown instead of the list, in the player's language; nothing by default (except `noGroup`). */
  readonly texts?: {
    readonly empty?: string;
    /** The player has not allowed the game to see friends. */
    readonly denied?: string;
    readonly failed?: string;
    /** Shown when `scope` is `"group"` without a valid `shareTicket`. */
    readonly noGroup?: string;
  };
}

/** Options controlling which records are queried and how the shared canvas is scaled. */
export interface LeaderboardShowOptions {
  /** `"friend"` (default) or `"group"` (WeChat `getGroupCloudStorage` using `shareTicket`). */
  readonly scope?: "friend" | "group";
  /** WeChat group share ticket required when `scope` is `"group"`. */
  readonly shareTicket?: string;
  /** Optional period identifier (e.g. `"2026W12"`); records from other periods are excluded. */
  readonly periodId?: string;
  /** Device pixel ratio applied to the shared canvas backing store (clamped to `[1, 2]`). Default `1`. */
  readonly dpr?: number;
}

/** What the game sends; the script ignores other messages, so a project can add its own. */
export type OpenDataMessage =
  | {
      readonly type: "leaderboard.show";
      /** The key `submit` stored the score under. */
      readonly board: string;
      readonly width: number;
      readonly height: number;
      readonly style: LeaderboardStyle;
      readonly scope?: "friend" | "group";
      readonly shareTicket?: string;
      readonly periodId?: string;
      readonly dpr?: number;
    }
  | { readonly type: "leaderboard.scroll"; readonly by: number }
  | { readonly type: "leaderboard.hide" };

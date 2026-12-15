import { runLeaderboard, type OpenDataHost } from "./leaderboard";

declare const tt: OpenDataHost | undefined;
declare const wx: OpenDataHost | undefined;

// Douyin defines `wx` too.
const host = typeof tt === "undefined" ? (typeof wx === "undefined" ? undefined : wx) : tt;
if (!host) throw new Error("[platform-services] the open data context needs WeChat or Douyin");
runLeaderboard(host);

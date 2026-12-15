import type { LeaderboardStyle, OpenDataMessage } from "./messages";

interface FriendData {
  readonly nickname?: string;
  readonly avatarUrl?: string;
  readonly KVDataList?: readonly { readonly key: string; readonly value: string }[];
}

interface FriendRequest {
  readonly keyList: readonly string[];
  success(result: { readonly data?: readonly FriendData[] }): void;
  fail(error: { readonly errMsg?: string }): void;
}

/** The part of `wx` and `tt` that exists in the open data context and is used here. */
export interface OpenDataHost {
  onMessage(listener: (message: unknown) => void): void;
  getSharedCanvas(): HTMLCanvasElement;
  createImage(): HTMLImageElement;
  /** WeChat friends. */
  getFriendCloudStorage?(request: FriendRequest): void;
  /** WeChat group chat ranking (requires `shareTicket`). */
  getGroupCloudStorage?(request: FriendRequest & { readonly shareTicket: string }): void;
  /** Douyin friends. */
  getCloudStorageByRelation?(request: FriendRequest & { readonly type: "friend" }): void;
}

type Show = Extract<OpenDataMessage, { readonly type: "leaderboard.show" }>;

interface Row {
  readonly n: string;
  readonly a: string;
  readonly s: number;
  readonly t: number;
  readonly tb: readonly number[];
  readonly m: Record<string, unknown>;
}

interface View {
  readonly s: Show;
  r: readonly Row[];
  n: string;
  y: number;
  readonly a: Map<string, { readonly i: HTMLImageElement; ok: boolean }>;
}

const MEDALS: readonly [string, string, string] = ["#ffc928", "#dce4ef", "#e59958"];
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number";

/** Draws friends' or group scores on the shared canvas when the game asks for it. */
export function runLeaderboard(host: OpenDataHost): void {
  let view: View | undefined;
  const redraw = (v: View) => {
    if (view === v) draw(host, v, redraw);
  };
  host.onMessage((received) => {
    if (!isObj(received)) return;
    const msg = received as unknown as OpenDataMessage;
    if (msg.type === "leaderboard.show") {
      const opened: View = { s: msg, r: [], n: "", y: 0, a: new Map() };
      view = opened;
      const { board, style, scope, periodId } = msg;
      const texts = style.texts;
      const ticket = isStr(msg.shareTicket) ? msg.shareTicket.trim() : "";
      if (scope === "group" && !ticket) {
        opened.n = texts?.noGroup ?? "No group ranking";
        return redraw(opened);
      }
      redraw(opened);
      const req: FriendRequest = {
        keyList: [board],
        success({ data = [] }) {
          if (view !== opened) return;
          opened.r = rank(data, board, style.best, periodId);
          if (!opened.r.length) opened.n = texts?.empty ?? "";
          redraw(opened);
        },
        fail({ errMsg = "" }) {
          if (view !== opened) return;
          opened.n =
            (/auth|deny|denied|privacy/i.test(errMsg) ? texts?.denied : undefined) ??
            texts?.failed ??
            "";
          redraw(opened);
        },
      };
      if (scope === "group") {
        if (host.getGroupCloudStorage) host.getGroupCloudStorage({ ...req, shareTicket: ticket });
        else req.fail({});
      } else if (host.getFriendCloudStorage) host.getFriendCloudStorage(req);
      else if (host.getCloudStorageByRelation) {
        host.getCloudStorageByRelation({ ...req, type: "friend" });
      } else req.fail({});
    } else if (msg.type === "leaderboard.scroll" && view) {
      if (!isNum(msg.by) || !isFinite(msg.by)) return;
      const maxY = Math.max(0, totalH(view.s, view.r.length) - view.s.height);
      view.y = Math.min(maxY, Math.max(0, view.y + msg.by));
      redraw(view);
    } else if (msg.type === "leaderboard.hide") {
      view = undefined;
    }
  });
}

function rank(
  friends: readonly FriendData[],
  board: string,
  best: LeaderboardStyle["best"] = "high",
  periodId?: string,
): Row[] {
  const rows: Row[] = [];
  for (const { nickname = "", avatarUrl = "", KVDataList = [] } of friends) {
    const raw = KVDataList.find(({ key }) => key === board)?.value;
    if (!raw) continue;
    let stored: unknown;
    try {
      stored = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isObj(stored)) continue;
    const game = (stored.wxgame ?? stored.ttgame) as
      { readonly score?: unknown; readonly update_time?: unknown } | undefined;
    if (!isNum(game?.score)) continue;
    const period = isStr(stored.p) ? stored.p : isStr(stored.w) ? stored.w : undefined;
    if (periodId !== undefined && period !== periodId) continue;
    rows.push({
      n: nickname,
      a: avatarUrl,
      s: game.score,
      t: isNum(game.update_time) ? game.update_time : 9e15,
      tb: Array.isArray(stored.tb) ? stored.tb.filter(isNum) : [],
      m: isObj(stored.m) ? stored.m : stored,
    });
  }
  return rows.sort((a, b) => {
    const d = best === "high" ? b.s - a.s : a.s - b.s;
    if (d) return d;
    for (let i = 0; i < Math.max(a.tb.length, b.tb.length); i++) {
      const td = (b.tb[i] ?? 0) - (a.tb[i] ?? 0);
      if (td) return td;
    }
    return a.t - b.t || (a.n < b.n ? -1 : a.n > b.n ? 1 : 0);
  });
}

const rowH = ({ height, style }: Show): number =>
  style.rowHeight ?? (style.layout === "wide" ? Math.round(height / 3.8) : height / 7);

function totalH(show: Show, count: number): number {
  const rh = rowH(show);
  if (!count || !(rh > 0)) return 0;
  const wide = show.style.layout === "wide";
  return (wide ? 12 : 0) + (count - 1) * (rh + (wide ? 4 : 0)) + rh;
}

function subtitleOf(meta: Record<string, unknown>, style: LeaderboardStyle): string {
  if (isStr(meta.subtitle) && meta.subtitle) return meta.subtitle;
  return (
    style.subtitleFields
      ?.map((f) => {
        const v = meta[f.key];
        const s = v != null && typeof v !== "object" ? String(v).trim() : "";
        return s ? `${f.prefix ?? ""}${s}${f.suffix ?? ""}` : "";
      })
      .filter(Boolean)
      .join(style.subtitleSeparator ?? " · ") ?? ""
  );
}

function draw(host: OpenDataHost, view: View, redraw: (v: View) => void): void {
  const canvas = host.getSharedCanvas();
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const { s: show, r: rows, n: notice, y: scroll } = view;
  const { width, height, style } = show;
  const rh = rowH(show);
  if (!(width > 0 && height > 0 && rh > 0)) return;
  const {
    font = "sans-serif",
    text = "#fff",
    background,
    row: rowFill,
    rank: rankFill = text,
    score: scoreFill = text,
    subtitle: subFill = text,
    badgeBackground = "#0006",
    badgeText = text,
    medals = MEDALS,
  } = style;
  const wide = style.layout === "wide";
  const stride = rh + (wide ? 4 : 0);
  const padX = wide ? 8 : 0;
  const padY = wide ? 6 : 0;
  const measure = (s: string) => ctx.measureText(s).width;
  const shorten = (s: string, w: number) => {
    if (measure(s) <= w) return s;
    const chars = [...s];
    while (chars.length > 0 && measure(`${chars.join("")}…`) > w) chars.pop();
    return `${chars.join("")}…`;
  };
  const circle = (x: number, y: number, r: number) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 6.2832);
  };
  const box = (x: number, y: number, w: number, h: number, fill: string) => {
    ctx.fillStyle = fill;
    ctx.fillRect(x, y, w, h);
  };
  const put = (
    s: string,
    x: number,
    y: number,
    f: string,
    fill: string,
    align: CanvasTextAlign,
    maxW?: number,
  ) => {
    ctx.font = f;
    ctx.fillStyle = fill;
    ctx.textAlign = align;
    ctx.fillText(s, x, y, maxW);
  };
  if (canvas.width > 0 && canvas.height > 0 && ctx.setTransform) {
    ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
  }
  ctx.clearRect(0, 0, width, height);
  if (background) box(0, 0, width, height, background);
  ctx.textBaseline = "middle";
  const px = (k: number, bold?: boolean) => `${bold ? "bold " : ""}${Math.round(rh * k)}px ${font}`;
  const baseFont = px(wide ? 0.29 : 0.36, wide);
  if (notice) return put(notice, width / 2, height / 2, baseFont, text, "center", width - padX * 2);

  const total = totalH(show, rows.length);
  const hasScroll = wide && total > height + 1;
  const rw = width - padX * 2 - (hasScroll ? 8 : 0);
  const gap = wide ? 10 : rh * 0.2;
  const rankX = wide ? padX + 28 : rh / 2;
  const ax = wide ? padX + 74 : rh * 1.5;
  const rad = wide ? rh * 0.31 : rh / 2 - gap;
  const left = wide ? padX + 106 : rh * 2 + gap;
  const first = Math.max(0, Math.floor((scroll - padY) / stride));
  const last = Math.min(rows.length, Math.ceil((scroll + height - padY) / stride));
  const scFont = wide ? px(0.38, true) : baseFont;
  const subFont = px(0.22);
  const badgeFont = `bold ${subFont}`;

  for (let idx = first; idx < last; idx++) {
    const row = rows[idx]!;
    const rk = idx + 1;
    const top3 = wide && rk <= 3;
    const top = padY + idx * stride - scroll;
    const mid = top + rh / 2;
    if (rowFill || wide) {
      box(padX, wide ? top : top + gap / 4, rw, wide ? rh : rh - gap / 2, rowFill ?? "#fff1");
    }
    if (top3) {
      circle(rankX, mid, rh * 0.26);
      ctx.fillStyle = medals[idx]!;
      ctx.fill();
    }
    put(String(rk), rankX, mid, baseFont, top3 ? "#18111f" : rankFill, "center");

    const avatar = avatarOf(host, view, row.a, redraw);
    if (avatar) {
      ctx.save();
      circle(ax, mid, rad);
      ctx.clip();
      ctx.drawImage(avatar, ax - rad, mid - rad, rad * 2, rad * 2);
      ctx.restore();
    }

    const rawSc = String(row.s);
    const sc = wide ? rawSc.replace(/^\d+/, (d) => d.replace(/\B(?=(\d{3})+(?!\d))/g, ",")) : rawSc;
    ctx.font = scFont;
    const scW = measure(sc);
    put(sc, padX + rw - gap, mid, scFont, top3 ? medals[0] : scoreFill, "right");

    const sub = subtitleOf(row.m, style);
    const maxW = Math.max(0, padX + rw - scW - gap * 2 - left);
    const nameY = sub ? top + rh * 0.34 : mid;
    let badge = isStr(row.m.badge) ? row.m.badge.trim() : "";
    let badgeW = 0;
    if (badge) {
      ctx.font = badgeFont;
      const maxBW = Math.floor(maxW * 0.45);
      if (maxBW < 24) badge = "";
      else {
        badge = shorten(badge, maxBW - 16);
        badgeW = Math.min(maxBW, Math.ceil(measure(badge)) + 16);
      }
    }
    ctx.font = baseFont;
    const name = shorten(row.n, Math.max(0, maxW - (badgeW ? badgeW + 8 : 0)));
    put(name, left, nameY, baseFont, text, "left");

    if (badge) {
      const bx = left + measure(name) + 8;
      const bh = rh * 0.34;
      box(bx, nameY - bh / 2, badgeW, bh, badgeBackground);
      put(
        badge,
        bx + badgeW / 2,
        nameY,
        badgeFont,
        isStr(row.m.badgeColor) ? row.m.badgeColor : badgeText,
        "center",
      );
    }
    if (sub) {
      ctx.font = subFont;
      put(shorten(sub, maxW), left, top + rh * 0.72, subFont, subFill, "left");
    }
  }

  if (hasScroll) {
    const tkH = height - padY * 2;
    if (tkH > 0) {
      const tmH = Math.min(tkH, Math.max(24, (height / total) * tkH));
      box(width - 6, padY, 4, tkH, "#0007");
      box(width - 6, padY + (scroll / (total - height)) * (tkH - tmH), 4, tmH, "#fff8");
    }
  }
}

function avatarOf(
  host: OpenDataHost,
  view: View,
  url: string,
  redraw: (v: View) => void,
): HTMLImageElement | undefined {
  if (!url) return undefined;
  const known = view.a.get(url);
  if (known) return known.ok ? known.i : undefined;
  const avatar = { i: host.createImage(), ok: false };
  view.a.set(url, avatar);
  avatar.i.onload = () => {
    avatar.ok = true;
    redraw(view);
  };
  avatar.i.src = url;
  return undefined;
}

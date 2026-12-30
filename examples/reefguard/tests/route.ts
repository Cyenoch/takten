export const route: readonly [number, Record<string, boolean>, string][] = [
  [1, { fire: true, partnerFire: true, swap: true, "move.up": true, "partner.up": true }, ""],
  [75, { swap: false }, ""],
  [26, { "move.up": false, "partner.up": false }, "divers"],
  [33, {}, ""],
  [41, { "move.down": true, "partner.down": true }, ""],
  [96, { "move.down": false, "partner.down": false }, ""],
  [37, { "move.left": true, "partner.right": true }, "cover"],
  [191, { "move.left": false, "partner.right": false }, "king"],
  [220, {}, "pearls"],
];

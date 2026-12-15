import { expect, test } from "bun:test";

import { withKey, withNewKey } from "./keys";

const keys = [{ t: 0 }, { t: 0.5 }, { t: 1 }];

test("a key that is dragged past its neighbours stays between them", () => {
  expect(withKey(keys, 1, { t: 3 })).toEqual([{ t: 0 }, { t: 0.999 }, { t: 1 }]);
  expect(withKey(keys, 1, { t: -3 })).toEqual([{ t: 0 }, { t: 0.001 }, { t: 1 }]);
  expect(withKey(keys, 2, { t: 3 })).toEqual(keys);
  const touching = [{ t: 0.5 }, { t: 0.501 }, { t: 0.502 }];
  expect(withKey(touching, 1, { t: 0.9 })).toEqual(touching);
});

test("a new key goes to its place, and not where one already is", () => {
  expect(withNewKey(keys, { t: 0.7 })).toEqual({
    keys: [{ t: 0 }, { t: 0.5 }, { t: 0.7 }, { t: 1 }],
    index: 2,
  });
  expect(withNewKey([{ t: 0.2 }], { t: 0.9 })?.index).toBe(1);
  expect(withNewKey(keys, { t: 0.5 })).toBeNull();
});

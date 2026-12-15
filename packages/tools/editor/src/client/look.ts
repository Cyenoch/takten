import type { Density, Scheme } from "../ui";
import type { DarkFlavor } from "../ui/theme";

export const LOOK_KEY = "takten-editor.look";

export interface Look {
  readonly scheme: Scheme;
  readonly density: Density;
  readonly darkFlavor: DarkFlavor;
}

/** Catppuccin Mocha until the user picks otherwise, whatever the system scheme is. */
export const DEFAULT_LOOK: Look = {
  scheme: "dark",
  density: "compact",
  darkFlavor: "mocha",
};

function isScheme(value: unknown): value is Scheme {
  return value === "system" || value === "light" || value === "dark";
}

function isDensity(value: unknown): value is Density {
  return value === "compact" || value === "roomy";
}

function isDarkFlavor(value: unknown): value is DarkFlavor {
  return value === "mocha" || value === "macchiato" || value === "frappe";
}

/** Validates untrusted JSON from `LOOK_KEY` storage into a complete `Look` with safe defaults. */
export function parseSavedLook(raw: string | null): Look {
  if (!raw) return DEFAULT_LOOK;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return DEFAULT_LOOK;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return DEFAULT_LOOK;
  }
  const obj = parsed as Record<string, unknown>;
  return {
    scheme: isScheme(obj.scheme) ? obj.scheme : DEFAULT_LOOK.scheme,
    density: isDensity(obj.density) ? obj.density : DEFAULT_LOOK.density,
    darkFlavor: isDarkFlavor(obj.darkFlavor) ? obj.darkFlavor : DEFAULT_LOOK.darkFlavor,
  };
}

export function readSavedLook(storage: Pick<Storage, "getItem"> = localStorage): Look {
  return parseSavedLook(storage.getItem(LOOK_KEY));
}

export function writeSavedLook(look: Look, storage: Pick<Storage, "setItem"> = localStorage): void {
  storage.setItem(LOOK_KEY, JSON.stringify(look));
}

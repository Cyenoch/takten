import { Color, Vector4, type Texture } from "three";
import type { Surface } from "./materials";

export function toonKey(data?: Surface) {
  if (data?.kind !== "toon") return;
  return [
    data.rampMap,
    data.toonSteps,
    data.shadowTint,
    data.specularStep,
    data.rimColor,
    data.rimPower,
    data.hairAnisotropy,
  ].join(",");
}

export function toonProfile(data?: Surface) {
  if (data?.kind !== "toon") return;
  return {
    shadow: new Color(data.shadowTint),
    rim: new Color(data.rimColor),
    bands: new Vector4(data.toonSteps, data.specularStep, data.hairAnisotropy, data.rimPower),
    ramp: undefined as Texture | undefined,
  };
}

export type ToonProfile = NonNullable<ReturnType<typeof toonProfile>>;

import type { AttachmentsRow, WeaponsRow } from "@project/tables";

/** Apply one compatible fitting to base values. Cadence at 60 Hz is 3600 / interval RPM. */
export function fittedStats(gun: WeaponsRow, part: AttachmentsRow) {
  if (!gun.sockets.includes(part.socket)) throw new Error(gun.id + " cannot mount " + part.id);
  return {
    magazine: Math.ceil((gun.magazine * part.magazine) / 100),
    interval: Math.max(1, Math.round((gun.interval * part.interval) / 100)),
    reload: Math.max(1, Math.round((gun.reload * part.reload) / 100)),
    adsSteps: Math.max(1, Math.round((gun.adsSteps * part.adsSteps) / 100)),
    strafe: (gun.strafe * part.strafe) / 100,
    hipSpread: (gun.hipSpread * part.hipSpread) / 100,
    verticalKick: (gun.verticalKick * part.recoil) / 100,
    lateralKick: (gun.lateralKick * part.recoil) / 100,
  };
}

import type { ComponentSnapshot } from "@takten/ecs";
import type { Sky3D } from "@takten/graphics3d";
import type { PhysicalResourceLedger, QualityTier } from "@takten/render";
import {
  EquirectangularReflectionMapping,
  HalfFloatType,
  LinearFilter,
  Matrix3,
  RenderTarget,
  RenderTarget3D,
  RepeatWrapping,
  UnsignedByteType,
  Vector3,
  WebGL3DRenderTarget,
  WebGLRenderTarget,
  type Camera,
  type DirectionalLight,
  type Texture,
} from "three";
import type { SkyPass } from "./skyScattering";
import type { EnvironmentPipeline } from "./environmentPass";
import { bytesOf } from "./measure";
import type { TargetFactory } from "./hiz";
import { cameraRays } from "./sky";

type Settings = ComponentSnapshot<typeof Sky3D.schema>;
export type SkyCamera = Camera & { far: number };

export interface AerialPerspective {
  readonly transmittance: Texture;
  readonly volume?: Texture;
  readonly height: number;
  readonly distanceKm: number;
}

interface Climate {
  key: string;
  trans: RenderTarget;
  multi: RenderTarget;
  views: Set<SkyView>;
}

interface SkyView {
  climate: Climate;
  cameras: Set<SkyCamera>;
  field: RenderTarget;
  panorama: RenderTarget;
  sun: Vector3;
  lightId?: number;
  altitude: number;
  mie: number;
  revision: number;
  filteredSun?: Vector3;
  lighting: Set<SkyCamera>;
}

interface AerialVolume {
  target: RenderTarget;
  rays: Matrix3;
  distance: number;
  revision: number;
}

export interface SkyRequest {
  readonly camera: SkyCamera;
  readonly settings: Settings;
  readonly sun?: DirectionalLight;
  readonly quality: QualityTier;
  readonly refreshAngle?: number;
}

interface Filter {
  filter(source: Texture): Texture;
  release(source: Texture): void;
}

interface SkyDevice {
  readonly webGPU: boolean;
  readonly halfFloat: boolean;
  readonly volumeSupport: boolean;
  enter(): void;
  leave(): void;
}

/** A device owns one shared set of scattering tables per climate and one view per sun and altitude.
 * Only the camera-aligned volume depends on the camera's orientation and projection. */
export class PhysicalSkies {
  private readonly climates = new Map<string, Climate>();
  private readonly cameras = new Map<SkyCamera, SkyView>();
  private readonly volumes = new Map<SkyCamera, AerialVolume>();
  private readonly allocations = new Map<
    RenderTarget,
    { name: string; bytes: number; id?: number }
  >();
  private readonly sun = new Vector3();
  private readonly rotation = new Matrix3();
  private ledger?: PhysicalResourceLedger;
  bytes = 0;

  constructor(
    private readonly pipeline: EnvironmentPipeline,
    private readonly environments: Filter,
    private readonly device: SkyDevice,
  ) {}

  private render(draw: () => void) {
    this.device.enter();
    try {
      draw();
    } finally {
      this.device.leave();
    }
  }

  private track(target: RenderTarget, name: string) {
    const bytes = bytesOf(target.texture) * target.depth;
    this.allocations.set(target, { name, bytes });
    this.bytes += bytes;
    this.backfill(this.ledger);
    return target;
  }

  backfill(ledger?: PhysicalResourceLedger) {
    this.ledger = ledger;
    if (!ledger?.tracking) return;
    for (const item of this.allocations.values()) {
      if (ledger.isLive(item.id)) continue;
      item.id = ledger.create({
        resourceClass: "target",
        owner: "spatial.sky." + item.name,
        bytes: item.bytes,
      });
    }
  }

  private target(name: SkyPass, width: number, height: number) {
    const Target: TargetFactory<RenderTarget> = this.device.webGPU
      ? RenderTarget
      : WebGLRenderTarget;
    return this.track(
      new Target(width, height, {
        depthBuffer: false,
        type: this.device.halfFloat ? HalfFloatType : UnsignedByteType,
        ...(name === "panorama" && { mapping: EquirectangularReflectionMapping }),
        ...((name === "view" || name === "panorama") && { wrapS: RepeatWrapping }),
      }),
      name,
    );
  }

  private drop(target: RenderTarget) {
    const item = this.allocations.get(target)!;
    this.bytes -= item.bytes;
    this.allocations.delete(target);
    if (item.id !== undefined) this.ledger?.release(item.id);
    target.dispose();
  }

  private readonly retired = (event: { target: Camera }) => this.release(event.target as SkyCamera);

  private releaseVolume(camera: SkyCamera) {
    const volume = this.volumes.get(camera);
    if (!volume) return;
    this.drop(volume.target);
    this.volumes.delete(camera);
  }

  private unlink(view: SkyView, camera: SkyCamera) {
    if (!view.lighting.delete(camera) || view.lighting.size) return;
    this.environments.release(view.panorama.texture);
    view.filteredSun = undefined;
  }

  release(camera: SkyCamera) {
    const view = this.cameras.get(camera);
    if (!view) return;
    camera.removeEventListener("dispose", this.retired);
    this.cameras.delete(camera);
    this.releaseVolume(camera);
    this.unlink(view, camera);
    view.cameras.delete(camera);
    if (view.cameras.size) return;
    this.drop(view.field);
    this.drop(view.panorama);
    const climate = view.climate;
    climate.views.delete(view);
    if (climate.views.size) return;
    this.drop(climate.trans);
    this.drop(climate.multi);
    this.climates.delete(climate.key);
  }

  private field(camera: SkyCamera, settings: Settings, altitude: number, lightId?: number) {
    const { uniforms } = this.pipeline;
    const { rayleigh, turbidity, mieCoefficient, mieDirectionalG, ozone, groundAlbedo } = settings;
    // Beyond this optical depth even the shortest integration segment is opaque.
    const mie = Math.min(turbidity * mieCoefficient, 1e6);
    uniforms.coeff.set(Math.min(rayleigh, 1e6), mie, mieDirectionalG, Math.min(ozone, 1e6));
    uniforms.air.set(groundAlbedo, 0, 0, 0);
    uniforms.solar.set(this.sun.x, this.sun.y, this.sun.z, altitude);
    const key = [uniforms.coeff.x, mie, uniforms.coeff.w, groundAlbedo].join("/");
    let climate = this.climates.get(key);
    const previous = this.cameras.get(camera);
    // A shared sun moves all its views together. Keep its panorama and filter history
    // while the direction changes, even when a second camera also reads the view.
    const matches = (v: SkyView) =>
      v.lightId === lightId && v.mie === mieDirectionalG && Math.abs(v.altitude - altitude) < 1e-5;
    let view: SkyView | undefined;
    if (climate)
      for (const other of climate.views) {
        if (matches(other)) {
          view = other;
          break;
        }
      }
    if (!view && previous && previous.climate === climate && previous.cameras.size === 1) {
      view = previous;
    } else if (!view || view !== previous) {
      if (previous) this.release(camera);
      if (!climate) {
        const trans = this.target("transmittance", 256, 64);
        const multi = this.target("multiple", 32, 32);
        try {
          this.render(() => {
            this.pipeline.draw("transmittance", trans);
            uniforms.trans = trans.texture;
            this.pipeline.draw("multiple", multi);
          });
        } catch (error) {
          this.drop(multi);
          this.drop(trans);
          throw error;
        }
        climate = { key, views: new Set(), trans, multi };
        this.climates.set(key, climate);
      }
      if (!view) {
        view = {
          climate,
          cameras: new Set(),
          lighting: new Set(),
          field: this.target("view", 192, 108),
          panorama: this.target("panorama", 512, 256),
          sun: new Vector3(),
          altitude: -1,
          mie: mieDirectionalG,
          revision: 0,
        };
        climate.views.add(view);
      }
      this.cameras.set(camera, view);
      camera.addEventListener("dispose", this.retired);
      view.cameras.add(camera);
    }
    if (matches(view) && view.sun.distanceToSquared(this.sun) < 1e-10) return view;
    uniforms.trans = view.climate.trans.texture;
    uniforms.multi = view.climate.multi.texture;
    const { field, panorama } = view;
    this.render(() => {
      this.pipeline.draw("view", field);
      uniforms.sky = field.texture;
      this.pipeline.draw("panorama", panorama);
    });
    view.revision++;
    if (Math.abs(altitude - view.altitude) >= 1e-5 || view.mie !== mieDirectionalG)
      view.filteredSun = undefined;
    view.mie = mieDirectionalG;
    view.lightId = lightId;
    view.sun.copy(this.sun);
    view.altitude = altitude;
    return view;
  }

  private aerial(camera: SkyCamera, view: SkyView) {
    const distance = Math.min(camera.far * 0.001, 128);
    const { uniforms } = this.pipeline;
    const rays = cameraRays(camera, uniforms.rays, this.rotation);
    let volume = this.volumes.get(camera);
    if (!volume) {
      const Target = this.device.webGPU ? RenderTarget3D : WebGL3DRenderTarget;
      const target = this.track(
        new Target(32, 32, 32, {
          depthBuffer: false,
          type: HalfFloatType,
          magFilter: LinearFilter,
          minFilter: LinearFilter,
        }),
        "aerial",
      );
      volume = { target, rays: new Matrix3(), distance: 0, revision: -1 };
      this.volumes.set(camera, volume);
    }
    if (
      volume.revision !== view.revision ||
      !volume.rays.equals(rays) ||
      volume.distance !== distance
    ) {
      uniforms.trans = view.climate.trans.texture;
      uniforms.multi = view.climate.multi.texture;
      const { target } = volume;
      this.render(() => {
        for (let i = 0; i < 32; i++) {
          uniforms.air.y = distance * (i / 31) ** 2;
          this.pipeline.draw("aerial", target, i);
        }
      });
      volume.revision = view.revision;
      volume.rays.copy(rays);
      volume.distance = distance;
    }
    return { volume: volume.target.texture, distanceKm: distance };
  }

  prepare({ camera, settings, sun, quality, refreshAngle }: SkyRequest) {
    if (sun) this.sun.subVectors(sun.position, sun.target.position).normalize();
    if (!sun || !this.sun.lengthSq()) this.sun.set(0, 1, 0);
    const altitude = Math.min(
      99,
      Math.max(0, settings.altitudeKm + camera.matrixWorld.elements[13] * 0.001),
    );
    const view = this.field(camera, settings, altitude, sun?.id);
    const background = view.panorama.texture;
    let environment: Texture | undefined;
    if (refreshAngle !== undefined) {
      view.lighting.add(camera);
      const refresh =
        !view.filteredSun ||
        (view.filteredSun.dot(view.sun) <= Math.cos(refreshAngle) &&
          !view.filteredSun.equals(view.sun));
      if (refresh) background.needsPMREMUpdate = true;
      environment = this.environments.filter(background);
      if (refresh) (view.filteredSun ??= new Vector3()).copy(view.sun);
    } else this.unlink(view, camera);
    let aerial: AerialPerspective | undefined;
    if (settings.aerialPerspective && quality !== "low") {
      aerial =
        this.device.halfFloat && this.device.volumeSupport
          ? {
              transmittance: view.climate.trans.texture,
              height: altitude,
              ...this.aerial(camera, view),
            }
          : { transmittance: view.climate.trans.texture, height: altitude, distanceKm: 0 };
    } else this.releaseVolume(camera);
    return { background, environment, aerial };
  }

  dispose() {
    for (const camera of this.cameras.keys()) this.release(camera);
  }
}

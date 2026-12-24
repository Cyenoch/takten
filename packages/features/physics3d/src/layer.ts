import {
  CurrentApp,
  withCapacity,
  DEFAULT_MAX_ENTITIES,
  type App,
  type AnyAppBuilder,
  type Capabilities,
  type Plugin,
} from "@takten/core";
import { SpatialSpawnValidation } from "@takten/scene/runtime";
import { transform3D } from "@takten/transform";
import { Context, Effect, Layer, type Scope } from "effect";
import {
  CharacterController3D,
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  Physics3DChanges,
  Physics3DSettings,
  RigidBody3D,
  Velocity3D,
} from "./components";
import { PhysicsTransition3D, type Physics3DApi, type Physics3DDevice } from "./contract";
import { geometryCatalog3D, type GeometryCatalog3D } from "./geometry";
import { CharacterMotor3D, characterMotors3D, assignMotorGeneration, MotorClaims3D } from "./motor";
import { spatialSpawnValidator } from "./spawn";
import { validatePhysics3DSettings } from "./validation";

export class Physics3D extends Context.Service<Physics3D, Physics3DApi>()(
  "@takten/physics3d/Physics3D",
) {}

declare module "@takten/core" {
  interface AppOptions {
    /** Host-selected geometry for a project snapshot, before the backend registers its state. */
    readonly collisionShapes3D?: GeometryCatalog3D["shapes"];
  }

  interface Capabilities {
    readonly geometry3D?: { readonly fingerprint: string; readonly names: readonly string[] };
  }
}

export interface Physics3DBackend<out E = never, out R = never> {
  readonly name: string;
  readonly capabilities: Capabilities;
  register(
    builder: AnyAppBuilder,
    geometry: GeometryCatalog3D,
  ): (app: App) => Effect.Effect<Physics3DDevice, E, R | Scope.Scope>;
}

export interface Physics3DOptions<E = never, R = never> {
  readonly motors?: boolean;
  readonly capacity?: { readonly characters?: number; readonly joints?: number };
  readonly backend: Physics3DBackend<E, R>;
  readonly geometry?: GeometryCatalog3D;
  readonly settings?: {
    readonly gravityX?: number;
    readonly gravityY?: number;
    readonly gravityZ?: number;
    readonly substeps?: number;
  };
}

export function physics3dPlugin<E, R>({
  backend,
  motors = false,
  capacity = {},
  geometry,
  settings,
}: Physics3DOptions<E, R>): Plugin<E, Exclude<R, CurrentApp>, Physics3D> {
  const initial = { gravityX: 0, gravityY: -9.81, gravityZ: 0, substeps: 1, ...settings };
  validatePhysics3DSettings(initial);
  return {
    name: "physics3d",
    requires: ["transform"],
    build(b) {
      const catalog = geometryCatalog3D(b.options.collisionShapes3D ?? geometry?.shapes);
      b.use(transform3D());
      const entities = b.options.maxEntities ?? DEFAULT_MAX_ENTITIES;
      b.component(
        RigidBody3D,
        Velocity3D,
        Collider3D,
        withCapacity("physics3d", "joints", Joint3D, capacity.joints ?? entities),
        withCapacity(
          "physics3d",
          "characters",
          CharacterController3D,
          capacity.characters ?? entities,
        ),
      )
        .relation(JointBodyA3D, JointBodyB3D)
        .resource(Physics3DSettings, Physics3DChanges)
        .event(PhysicsTransition3D);
      if (motors) {
        b.component(withCapacity("physics3d", "characters", CharacterMotor3D, capacity.characters))
          .resource(MotorClaims3D)
          .onAdd(CharacterMotor3D, ({ world }, id) => {
            assignMotorGeneration(world, id);
          });
      }
      const create = backend.register(b, catalog);
      b.provide(Physics3D, {
        backend: backend.name,
        capabilities: {
          ...backend.capabilities,
          extra: {
            ...backend.capabilities.extra,
            staticMotor3D: motors && backend.capabilities.extra?.["staticMotor3D"] === true,
          },
          geometry3D: {
            fingerprint: catalog.fingerprint,
            names: catalog.shapes.map((shape) => shape.name),
          },
        },
        layer: Layer.effect(
          Physics3D,
          Effect.gen(function* () {
            const app = yield* CurrentApp;
            app.world.setResource(SpatialSpawnValidation, spatialSpawnValidator(catalog));
            Object.assign(app.world.resource(Physics3DSettings), initial);
            return yield* create(app);
          }),
        ),
      });
      b.system("physics", "physics3d.step", (app) => {
        app.registerBudget("physics3d", "bodies", "count", app.world.maxEntities, () => ({
          used: app.world.componentCount(RigidBody3D),
          capacity: app.world.maxEntities,
        }));
        app.registerBudget("physics3d", "colliders", "count", app.world.maxEntities, () => ({
          used: app.world.componentCount(Collider3D),
          capacity: app.world.maxEntities,
        }));
        const device = app.get(Physics3D) as Physics3DDevice;
        const controllers = motors ? characterMotors3D(app.world, device) : undefined;
        return (_world, dt) => {
          device.step(dt, controllers);
        };
      });
    },
  };
}

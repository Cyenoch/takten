import type { CharacterMotor3D } from "./motor";
import type { ComponentSnapshot } from "@takten/ecs";
import type { ReportResolvedIssue } from "@takten/scene";
import type { Transform3D } from "@takten/transform";
import {
  type CharacterController3D,
  type Collider3D,
  type Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  type RigidBody3D,
  type Velocity3D,
} from "./components";
import type { GeometryCatalog3D } from "./geometry";
import {
  Physics3DValidationError,
  validateCharacterController3D,
  validateCharacterMotor3D,
  validateCollider3D,
  validateJoint3D,
  validateRigidBody3D,
  validateRigidPose3D,
  validateVelocity3D,
} from "./validation";

export interface AssemblyEntity {
  readonly id: string;
  readonly parent: string | null;
  readonly components: {
    readonly Transform3D?: ComponentSnapshot<typeof Transform3D.schema>;
    readonly RigidBody3D?: Body;
    readonly Velocity3D?: ComponentSnapshot<typeof Velocity3D.schema>;
    readonly CharacterMotor3D?: ComponentSnapshot<typeof CharacterMotor3D.schema>;
    readonly CharacterController3D?: ComponentSnapshot<typeof CharacterController3D.schema>;
    readonly Collider3D?: ComponentSnapshot<typeof Collider3D.schema>;
    readonly Joint3D?: ComponentSnapshot<typeof Joint3D.schema>;
    readonly JointBodyA3D?: { readonly target?: unknown };
    readonly JointBodyB3D?: { readonly target?: unknown };
  };
}

type Body = ComponentSnapshot<typeof RigidBody3D.schema>;

function checkJoint(
  entity: AssemblyEntity,
  entities: ReadonlyMap<string, AssemblyEntity>,
  report: ReportResolvedIssue,
) {
  const { id, components } = entity;
  for (const relation of [JointBodyA3D, JointBodyB3D]) {
    const target = components[relation.name]?.target;
    if (typeof target !== "string") {
      if (components.Joint3D) report(id, relation.name, "target", "Joint3D needs a body target");
      continue;
    }
    if (!components.Joint3D)
      report(id, relation.name, "target", `${relation.name} requires Joint3D`);
    if (!entities.get(target)?.components.RigidBody3D) {
      report(
        id,
        relation.name,
        "target",
        `${relation.name} target "${target}" needs a RigidBody3D`,
      );
    }
  }
  const a = components.JointBodyA3D?.target;
  if (typeof a === "string" && a === components.JointBodyB3D?.target) {
    report(
      id,
      "JointBodyB3D",
      "target",
      `JointBodyA3D and JointBodyB3D must target distinct bodies, both reference "${a}"`,
    );
  }
}

export function validateAssembly(
  entities: ReadonlyMap<string, AssemblyEntity>,
  report: ReportResolvedIssue,
  geometry: GeometryCatalog3D,
): void {
  const bodies = new Map<string, Body>();
  const massive = new Set<string>();
  const solids = new Map<string, string[]>();
  const checkedPoses = new Set<string>();

  function validate(id: string, check: () => void): void {
    try {
      check();
    } catch (error) {
      if (!(error instanceof Physics3DValidationError)) throw error;
      report(id, error.component, error.field, error.reason);
    }
  }

  // A child may sort before its body. Collect all owners before walking any collider chain.
  for (const entity of entities.values()) {
    const { id, components } = entity;
    const body = components.RigidBody3D;
    if (body) {
      bodies.set(id, body);
      validate(id, () => validateRigidBody3D(body, id));
      if (!components.Transform3D) report(id, "RigidBody3D", "", "RigidBody3D needs a Transform3D");
    }
    const velocity = components.Velocity3D;
    if (velocity) {
      validate(id, () => validateVelocity3D(velocity, id));
      if (!body) report(id, "Velocity3D", "", "Velocity3D needs a RigidBody3D");
    }
    const controller = components.CharacterController3D;
    const motor = components.CharacterMotor3D;
    if (motor) {
      validate(id, () => validateCharacterMotor3D(motor, id));
      if (!controller)
        report(id, "CharacterMotor3D", "", "CharacterMotor3D needs a CharacterController3D");
    }
    if (controller) {
      validate(id, () => validateCharacterController3D(controller, id));
      if (body?.type !== "kinematic")
        report(id, "CharacterController3D", "", "CharacterController3D needs a kinematic body");
    }
    const joint = components.Joint3D;
    if (joint) validate(id, () => validateJoint3D(joint, id));
    if (joint || components.JointBodyA3D || components.JointBodyB3D)
      checkJoint(entity, entities, report);
  }

  for (const entity of entities.values()) {
    const { id } = entity;
    const body = bodies.get(id);
    const collider = entity.components.Collider3D;
    if (!body && !collider) continue;
    let owner: string | undefined;
    let at: AssemblyEntity | undefined = entity;
    while (at) {
      const current: AssemblyEntity = at;
      const pose = current.components.Transform3D;
      if (pose && !checkedPoses.has(current.id)) {
        checkedPoses.add(current.id);
        validate(current.id, () => validateRigidPose3D(pose, current.id));
      }
      if (bodies.has(current.id)) {
        if (current !== entity && body) {
          report(id, "RigidBody3D", "", `nested body below "${current.id}"`);
          break;
        }
        owner = current.id;
        if (!body) break; // The owning body's own walk checks the rest of the chain.
      }
      if (current !== entity && body && body.type !== "fixed" && current.components.Transform3D) {
        report(
          id,
          "RigidBody3D",
          "type",
          `${body.type} body must be a spatial root, found Transform3D on "${current.id}"`,
        );
        break;
      }
      at = current.parent === null ? undefined : entities.get(current.parent);
    }
    if (!collider) continue;
    if (!owner) {
      report(id, "Collider3D", "", "Collider3D needs a RigidBody3D on itself or an ancestor");
      continue;
    }
    const kind = bodies.get(owner)!.type;
    validate(id, () => validateCollider3D(collider, kind, geometry, id));
    if (collider.sensor) continue;
    if (Math.fround(collider.density) > 0) massive.add(owner);
    if (entities.get(owner)!.components.CharacterController3D) {
      const shapes = solids.get(owner) ?? [];
      shapes.push(collider.shape);
      solids.set(owner, shapes);
    }
  }
  for (const [id, body] of bodies) {
    if (body.type === "dynamic" && !massive.has(id))
      report(
        id,
        "RigidBody3D",
        "type",
        "dynamic body needs a solid collider with positive density",
      );
    if (entities.get(id)!.components.CharacterController3D) {
      const shapes = solids.get(id);
      if (shapes?.length !== 1 || shapes[0] !== "capsule")
        report(id, "CharacterController3D", "", "CharacterController3D needs one solid capsule");
    }
  }
}

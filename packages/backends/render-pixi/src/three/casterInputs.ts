import {
  type BufferAttribute,
  type Camera,
  type InterleavedBufferAttribute,
  InstancedMesh,
  Matrix4,
  type Material,
  Mesh,
  type MeshStandardMaterial,
  type Object3D,
  SkinnedMesh,
  Sphere,
  type Texture,
} from "three";
import { cutSample } from "./cutaway";
import { contactSamples, landscapeSamples, touchesField } from "./landscape";
import type { Drawable } from "./instances";
import { textureStorage } from "./modelTextures";
import { crowds } from "./crowd";
import { geometryBatches } from "./geometryBatch";
import { usesShadowProgram, type ProgramBinding } from "./programs";

// Pixi images can be decoded into the same GPU attachment more than once.
// Three's upload version alone cannot distinguish these successful conversions.
const imageRevisions = new WeakMap<Texture, number>();
const instance = new Matrix4();
let nextImageRevision = 0;

export function publishCoverage(texture: Texture, dynamic: boolean) {
  if (dynamic) imageRevisions.delete(texture);
  else imageRevisions.set(texture, ++nextImageRevision);
}

/** Compare actual draw inputs, including mutable buffers, without quantization or hash collisions. */
class Coverage {
  private readonly values: unknown[] = [];
  private cursor = 0;
  private changed = true;
  private animated = false;
  stationary = false;

  private write(value: unknown) {
    if (this.values[this.cursor] !== value) {
      this.values[this.cursor] = value;
      this.changed = true;
    }
    this.cursor++;
  }

  private numbers(values: ArrayLike<number>) {
    this.write(values.length);
    for (let i = 0; i < values.length; i++) this.write(values[i]);
  }

  private buffer(attribute: BufferAttribute | InterleavedBufferAttribute | null | undefined) {
    this.write(attribute);
    if (attribute) this.write("data" in attribute ? attribute.data.version : attribute.version);
  }

  private image(texture: Texture | null | undefined) {
    this.write(texture);
    if (!texture) return;
    this.write(texture.version);
    this.write(texture.source.version);
    this.write(texture.channel);
    if (texture.matrixAutoUpdate) {
      this.write(texture.offset.x);
      this.write(texture.offset.y);
      this.write(texture.repeat.x);
      this.write(texture.repeat.y);
      this.write(texture.center.x);
      this.write(texture.center.y);
      this.write(texture.rotation);
    } else this.numbers(texture.matrix.elements);
    const owner = textureStorage(texture);
    if (owner.renderTarget) {
      const revision = imageRevisions.get(owner);
      if (revision === undefined) this.animated = true;
      else this.write(revision);
    } else if ("isVideoTexture" in owner || "isExternalTexture" in owner) this.animated = true;
  }

  private surface(source: Material, instances: boolean, mesh: Mesh, variant = source) {
    const material = source as MeshStandardMaterial;
    this.write(source.visible);
    this.write(source.side);
    this.write(source.shadowSide);
    this.write(source.alphaTest);
    this.write(source.alphaHash);
    this.write(source.alphaToCoverage);
    this.write(source.vertexColors);
    this.write(material.wireframe);
    if (instances || source.alphaTest || source.alphaHash || source.alphaToCoverage) {
      this.write(source.opacity);
      this.image(material.map);
      this.image(material.alphaMap);
    }
    if (material.displacementMap) {
      this.image(material.displacementMap);
      this.write(material.displacementScale);
      this.write(material.displacementBias);
    }
    const cut = cutSample.get(variant);
    const landscape = landscapeSamples.get(variant);
    const plant = landscape?.foliage;
    if (plant) {
      const { motion, mask, wind, field, eye, origin } = plant;
      this.write(motion);
      this.write(mask);
      this.write(plant.heights);
      if (mask.x >= 0) this.image(material.map);
      if (motion.z && wind.z > 0) {
        this.write(wind.x);
        this.write(wind.y);
        this.write(wind.z);
        this.write(wind.w);
      }
      if (mask.w > 0) {
        this.write(eye.x);
        this.write(eye.y);
        this.write(eye.z);
      }
      const contact = contactSamples.get(field);
      if (motion.w && contact && touchesField(mesh, contact.bounds)) {
        this.write(contact.revision);
        this.write(origin.x);
        this.write(origin.y);
      }
    }
    this.write(landscape?.caster?.x ?? landscape?.detail?.x);
    if (cut?.edge.w) {
      this.numbers(cut.projection.elements);
      for (const vector of [cut.circle, cut.raster, cut.edge]) {
        this.write(vector.x);
        this.write(vector.y);
        this.write(vector.z);
        this.write(vector.w);
      }
    }
    if (
      source.clipShadows ||
      (!plant && "positionNode" in source && source.positionNode) ||
      ("castShadowPositionNode" in source && source.castShadowPositionNode)
    )
      this.animated = true;
  }

  private program(binding: ProgramBinding, camera: Camera, width: number, height: number) {
    const { program, sampling, values } = binding;
    this.write(program.shader);
    if (program.shader.spatial.tint) {
      this.write(program.tint.x);
      this.write(program.tint.y);
      this.write(program.tint.z);
    }
    this.write(program.tint.w);
    this.write(values.time);
    this.write(sampling?.uvScaleX);
    this.write(sampling?.uvScaleY);
    this.write(sampling?.uvOffsetX);
    this.write(sampling?.uvOffsetY);
    this.image(binding.map);
    this.image(binding.detail);
    this.image(binding.layers);
    for (const name in program.shader.uniforms) {
      const value = values.uniforms[name]!;
      if (typeof value === "number") this.write(value);
      else this.numbers(value);
    }
    if (program.shader.spatial.viewDependent !== false) {
      this.numbers(camera.matrixWorldInverse.elements);
      this.numbers(camera.projectionMatrix.elements);
      this.write(width);
      this.write(height);
      this.write(program.horizon?.x);
      this.write(program.horizon?.y);
    }
  }

  update(
    mesh: Mesh,
    draw: Drawable,
    camera: Camera,
    width: number,
    height: number,
    variant?: Material,
  ) {
    this.cursor = 0;
    this.animated = false;
    const { geometry, material } = mesh;
    this.write(draw.layer);
    this.write(draw.root.userData.world);
    this.write(draw.root.userData.entity);
    this.write(mesh.frustumCulled);
    this.write(geometry);
    const packed = geometryBatches.get(mesh);
    // A different view can compact a different subset without changing a single caster.
    if (packed) {
      this.write(packed.revision);
      this.numbers(mesh.userData.entities);
    } else {
      this.write(geometry.drawRange.start);
      this.write(geometry.drawRange.count);
      this.buffer(geometry.index);
    }
    for (const name in geometry.attributes)
      if (name !== "color") this.buffer(geometry.attributes[name]);
    this.numbers(mesh.matrixWorld.elements);
    if (mesh instanceof InstancedMesh) {
      this.write(crowds.get(mesh)?.revision);
      this.write(mesh.count);
      this.buffer(mesh.instanceMatrix);
      this.image(mesh.morphTexture);
      if (mesh.userData.entities) this.numbers(mesh.userData.entities);
    }
    if (mesh.morphTargetInfluences) {
      // Three binds immutable morph buffers to the geometry and updates the base weight per draw.
      this.write(geometry.morphTargetsRelative);
      this.numbers(mesh.morphTargetInfluences);
    }
    if (mesh instanceof SkinnedMesh) {
      this.write(mesh.skeleton);
      this.numbers(mesh.bindMatrix.elements);
      this.numbers(mesh.bindMatrixInverse.elements);
      for (const bone of mesh.skeleton.bones) this.numbers(bone.matrixWorld.elements);
    }
    const instances = geometry.hasAttribute("tkCoverage");
    if (Array.isArray(material)) {
      for (const group of geometry.groups) {
        this.write(group.start);
        this.write(group.count);
        this.write(group.materialIndex);
      }
      for (const slot of material) this.surface(slot, instances, mesh);
    } else this.surface(material, instances, mesh, variant);
    // An opaque program without discard can animate its color without changing depth.
    const binding = draw.surface;
    const managed =
      binding && "program" in binding && (draw.root === mesh || draw.targets?.includes(mesh));
    const procedural =
      managed &&
      usesShadowProgram(
        binding.program.shader.spatial,
        binding.material.alphaHash || binding.material.alphaTest > 0,
      );
    if (procedural) this.program(binding, camera, width, height);
    const color = geometry.attributes.color;
    if (color) {
      const vertexTint =
        procedural && binding.program.vertexColors && binding.program.shader.spatial.tint;
      // Other slots on the mesh may still mask by vertex alpha.
      const vertexAlpha =
        color.itemSize === 4 &&
        (!managed ||
          Array.isArray(material) ||
          (binding.program.vertexColors &&
            (binding.material.alphaHash || binding.material.alphaTest > 0)));
      if (vertexTint || vertexAlpha) this.buffer(color);
    }
    const dirty = this.changed || this.animated || this.cursor !== this.values.length;
    this.values.length = this.cursor;
    this.changed = false;
    this.stationary =
      !!draw.staticCaster && !this.animated && !procedural && !(mesh instanceof SkinnedMesh);
    return dirty;
  }
}

export interface Caster {
  readonly mesh: Mesh;
  /** Revisions belong to the original occurrences even when a batch splits or merges. */
  rows?: { revision: number; bounds: Sphere }[];
  root: Object3D;
  revision: number;
  stationary: boolean;
}

/** A revision is unique across meshes and World generations inside a single spatial scene. */
export class CasterInputs {
  readonly members: Caster[] = [];
  private readonly records = new WeakMap<Mesh, Caster & { coverage: Coverage }>();
  private revision = 0;
  private draw?: Drawable;
  private camera?: Camera;
  private width = 0;
  private height = 0;

  private record(mesh: Mesh, draw: Drawable) {
    let caster = this.records.get(mesh);
    if (!caster) {
      caster = { mesh, root: draw.root, revision: 0, stationary: false, coverage: new Coverage() };
      this.records.set(mesh, caster);
    }
    caster.root = draw.root;
    return caster;
  }

  private sample(mesh: Mesh, draw: Drawable, variant?: Material) {
    const caster = this.record(mesh, draw);
    if (caster.coverage.update(mesh, draw, this.camera!, this.width, this.height, variant))
      caster.revision = ++this.revision;
    caster.stationary = caster.coverage.stationary;
    return caster;
  }

  private readonly visit = (mesh: Object3D) => {
    if (!(mesh instanceof Mesh) || !mesh.castShadow || !(mesh.layers.mask & 3)) return;
    const { material } = mesh;
    if (Array.isArray(material) ? !material.some((m) => m.visible) : !material.visible) return;
    const draw = this.draw!;
    if (
      !draw.staticCaster ||
      !draw.members ||
      (!(mesh instanceof InstancedMesh) && !geometryBatches.has(mesh)) ||
      Array.isArray(material)
    ) {
      this.members.push(this.sample(mesh, draw));
      return;
    }
    const caster = this.record(mesh, draw);
    // The batch already versions its instance transforms, coverage and membership.
    // Revisit the original occurrences only when one of those inputs changes.
    if (caster.coverage.update(mesh, draw, this.camera!, this.width, this.height)) {
      const rows = (caster.rows ??= []);
      rows.length = draw.members.length;
      caster.stationary = caster.coverage.stationary;
      if (mesh instanceof InstancedMesh && !mesh.geometry.boundingSphere)
        mesh.geometry.computeBoundingSphere();
      for (let i = 0; i < draw.members.length; i++) {
        const member = draw.members[i]!;
        const part = this.sample(member.mesh, member.draw, material);
        const row = (rows[i] ??= { revision: 0, bounds: new Sphere() });
        row.revision = part.revision;
        if (mesh instanceof InstancedMesh) {
          mesh.getMatrixAt(i, instance);
          row.bounds
            .copy(mesh.geometry.boundingSphere!)
            .applyMatrix4(instance)
            .applyMatrix4(mesh.matrixWorld);
        } else {
          const source = member.mesh.geometry;
          if (!source.boundingSphere) source.computeBoundingSphere();
          row.bounds.copy(source.boundingSphere!).applyMatrix4(member.mesh.matrixWorld);
        }
        caster.stationary &&= part.stationary;
      }
    }
    this.members.push(caster);
  };

  collect(draws: readonly Drawable[], camera: Camera, width: number, height: number) {
    this.camera = camera;
    this.width = width;
    this.height = height;
    this.members.length = 0;
    for (const draw of draws) {
      if (!draw.root.visible) continue;
      this.draw = draw;
      draw.root.traverseVisible(this.visit);
    }
    this.draw = undefined;
    this.camera = undefined;
  }
}

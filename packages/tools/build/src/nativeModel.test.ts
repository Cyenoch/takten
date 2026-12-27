import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createAssets } from "@takten/assets";
import { NATIVE_PRIMITIVES } from "@takten/assets/native-model";
import { openPlayHost } from "@takten/build/play";
import { headlessForTests } from "@takten/platform/testing";
import { Effect } from "effect";
import sharp from "sharp";
import { Vector3 } from "three";
import {
  loadNativePrimitives,
  registerNativeModels,
} from "../../../backends/render-native/src/spatialModel";
import { readNativeModel } from "../../../backends/render-native/src/spatialModelData";
import { openModel } from "../../media/src/models/compile";
import { testProjects } from "../../media/tests/project";
import { withAssetPaths } from "./runtime/assetPaths";
import { nativeMipmaps } from "./nativeMipmaps";

const createProject = testProjects();
const gangway = Bun.file(new URL("../../media/tests/fixtures/gangway.glb", import.meta.url));

test("staged native builds share verified conversions while reading the captured model", async () => {
  const plugin = { use: "@takten/media/models" };
  const source = "assets/actor.glb";
  const owner = await createProject("owner", plugin, { [source]: await gangway.bytes() });
  const stage = await createProject("staged", plugin, {
    [source]: await Bun.file(
      new URL("../../media/tests/fixtures/Fox.glb", import.meta.url),
    ).bytes(),
  });
  const packet = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const play = yield* openPlayHost(stage.root, { bakeRoot: owner.root });
        const project = yield* play.project.current;
        return yield* Effect.promise(async () => {
          await Bun.write(join(stage.root, source), await gangway.bytes());
          const out = join(project.root, "dist");
          const { published } = await play.assets.publish(project, "native", out, {
            hashNames: true,
          });
          const bytes = await Bun.file(join(out, published.files["actor.glb"]!)).bytes();
          for (const name of ["media", "bakes"]) {
            const dir = join(".takten/cache", name);
            expect(existsSync(join(project.root, dir))).toBeFalse();
            expect(existsSync(join(stage.root, dir))).toBeFalse();
            expect(
              readdirSync(join(owner.root, dir)).some((file) => !file.endsWith(".lock")),
            ).toBeTrue();
          }
          return readNativeModel("actor.glb", bytes);
        });
      }),
    ),
  );
  expect(packet.animation.clips.map(({ name }) => name)).toEqual(["Survey", "Walk", "Run"]);
  const original = await owner.assets.readImport(owner.project, "actor.glb");
  expect(await original!.content.json()).toMatchObject({ scenes: ["Harbor"] });
});

test("native mips average sRGB in linear light and include the edges of odd images", () => {
  const pixels = Uint8Array.of(255, 0, 0, 0, 0, 255, 0, 255);
  expect(nativeMipmaps(pixels, 2, 1, true)[1]).toEqual(Uint8Array.of(188, 188, 0, 128));
  expect(nativeMipmaps(pixels, 1, 2, false)[1]).toEqual(Uint8Array.of(128, 128, 0, 128));
  const odd = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0);
  expect(nativeMipmaps(odd, 5, 1, false)).toEqual([
    odd,
    Uint8Array.of(51, 0, 0, 0, 51, 0, 102, 0),
    Uint8Array.of(51, 0, 51, 0),
  ]);
});

test("native publish includes built-in meshes by default and skips all models for 2D", async () => {
  const { assets, project } = await createProject(
    "native-default",
    { use: "@takten/media/models" },
    { "assets/ramp.glb": await gangway.bytes() },
  );
  const { published } = await assets.publish(project, "native", join(project.root, "dist"), {
    hashNames: false,
  });
  expect(published.files).toMatchObject({
    "ramp.glb": "assets/ramp.glb.bin",
    [NATIVE_PRIMITIVES]: "assets/" + NATIVE_PRIMITIVES,
  });
  const flat = await assets.publish(project, "native", join(project.root, "flat"), {
    graphics3D: false,
    hashNames: false,
  });
  expect(flat.published.files).toEqual({});
});

test("native maps use derivative tangents for every primitive and respect min-only samplers", async () => {
  const { io, document, root } = await openModel(await gangway.bytes());
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#80c0ee" } })
    .png()
    .toBuffer();
  const map = document.createTexture().setImage(png).setMimeType("image/png");
  const deck = document.createMaterial("Deck").setNormalTexture(map).setNormalScale(0.625);
  deck.getNormalTextureInfo()!.setMinFilter(9728);
  deck.setBaseColorTexture(map).getBaseColorTextureInfo()!.setMinFilter(9728).setMagFilter(9729);
  deck.setOcclusionTexture(map).getOcclusionTextureInfo()!.setMinFilter(9984);
  deck.setMetallicRoughnessTexture(map).getMetallicRoughnessTextureInfo()!.setMinFilter(9986);
  const mesh = root.listMeshes()[0]!;
  const ramp = mesh.listPrimitives()[0]!.setMaterial(deck);
  // The ramp rises 0.8 over 3 along X. Mirrored U points down the negative Z axis.
  const normal = new Vector3(-0.8, 3, 0).normalize().toArray();
  const attribute = (type: "VEC2" | "VEC3" | "VEC4", values: number[]) =>
    document.createAccessor().setType(type).setArray(new Float32Array(values));
  ramp.setAttribute("NORMAL", attribute("VEC3", [...normal, ...normal, ...normal, ...normal]));
  ramp.setAttribute("TEXCOORD_0", attribute("VEC2", [1, 0, 0, 0, 0, 1, 1, 1]));
  const tangent = [0, 0, -1, 1];
  ramp.setAttribute("TANGENT", attribute("VEC4", [...tangent, ...tangent, ...tangent, ...tangent]));
  mesh.addPrimitive(ramp.clone().setAttribute("TANGENT", null));
  root.listNodes()[0]!.setScale([2, 0.5, 1]);
  const { assets, project } = await createProject(
    "native-normals",
    { use: "@takten/media/models" },
    { "assets/ramp.glb": await io.writeBinary(document) },
  );
  const out = join(project.root, "dist");
  const { published } = await assets.publish(project, "native", out, {
    graphics3D: true,
    hashNames: false,
  });
  const path = "ramp.glb";
  const packet = readNativeModel(path, await Bun.file(join(out, published.files[path]!)).bytes());
  expect(packet.scenes[0]!.parts.map((part) => part.material)).toEqual([0, 0]);
  const material = packet.materials[0]!;
  expect(material).toMatchObject({ normalScale: 0.625, normalScaleY: -0.625 });
  expect(packet.images[material.texture!]).toMatchObject({ linear: true, mipLevels: 1 });
  expect(packet.images[material.normalMap!]).toMatchObject({ linear: false, mipLevels: 1 });
  expect(packet.images[material.occlusionMap!]).toMatchObject({ linear: false, mipLevels: 2 });
  expect(packet.images[material.metallicRoughnessMap!]).toMatchObject({
    linear: false,
    mipLevels: 2,
  });
});

test("native publish after preview packs skins and shares textures until the last actor leaves", async () => {
  const fox = await Bun.file(
    new URL("../../media/tests/fixtures/Fox.glb", import.meta.url),
  ).bytes();
  const { assets, project, generate } = await createProject(
    "native-model",
    { use: "@takten/media/models" },
    {
      "assets/fox.glb": fox,
      "assets/fox-far.glb": fox,
      "src/authoring.ts": `
      import { ComponentRegistry } from "@takten/scene";
      export const registry = new ComponentRegistry();
      export const preparationSets = { actors: { models: [{ id: "fox", path: "fox.glb", passes: ["color"] }] } };
    `,
    },
  );
  await generate();
  const out = join(project.root, "dist");
  const { published } = await assets.publish(project, "native", out, {
    graphics3D: true,
    hashNames: true,
  });
  expect(Object.keys(published.files).filter((name) => name.includes(".parts/"))).toEqual([]);

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const platform = withAssetPaths(
          headlessForTests(
            {
              readFile: (name) => Bun.file(join(out, name)).bytes(),
            },
            yield* Effect.scope,
          ),
          published,
        );
        const registry = yield* createAssets;
        const meshes = new Set<number>();
        const images = new Set<number>();
        let next = 1;
        const gpu = {
          uploadTexture() {
            images.add(next);
            return next++;
          },
          uploadMesh() {
            meshes.add(next);
            return next++;
          },
          destroyTexture(id: number) {
            expect(images.delete(id)).toBe(true);
          },
          destroyMesh(id: number) {
            expect(meshes.delete(id)).toBe(true);
          },
        };
        const models = registerNativeModels(registry, platform, gpu);
        const primitives = yield* loadNativePrimitives(platform, gpu);
        expect(meshes.has(primitives.meshes.sphere)).toBe(true);
        expect(primitives.triangles.box).toBe(12);
        expect(primitives.triangles.plane).toBe(2);
        primitives.dispose();
        const far = registry.asset("model3d", "fox-far.glb");
        yield* registry.whenLoaded([far]);
        const distant = models.get(far)!;
        const near = registry.asset("model3d", "fox.glb");
        yield* registry.whenLoaded([near]);
        const model = models.get(near)!;
        expect(model.animation.clips.map((clip) => clip.name)).toEqual(["Survey", "Walk", "Run"]);
        const scene = model.scene();
        const rest = scene.parts[0]!;
        expect(rest.slot).toBe("fox_material");
        expect(images.size).toBe(1);
        expect(images.has(rest.material.texture!)).toBe(true);
        expect(distant.scene().parts[0]!.material.texture).toBe(rest.material.texture);
        const nearBytes = model.geometryBytes + model.imageBytes;
        expect(registry.retainedBytes()).toBe(nearBytes + distant.geometryBytes);
        registry.release([far], [near]);
        registry.advance(1);
        registry.advance(1);
        expect(registry.status(far).state).toBe("released");
        expect(registry.retainedBytes()).toBe(nearBytes);
        expect(images.has(rest.material.texture!)).toBe(true);
        const actor = scene.createInstance();
        actor.sample({ clip: "Walk", seconds: 0.3, clip2: "Run", seconds2: 0.1, weight: 0.5 });
        expect(actor.parts[0]!.palette).toHaveLength(24 * 12);
        expect(actor.parts[0]!.palette).not.toEqual(rest.palette);
        actor.sample(undefined);
        expect(actor.parts[0]!.palette).toEqual(rest.palette);
        models.release();
        expect(meshes.has(rest.mesh)).toBe(true);
        expect(images.size).toBe(1);
        actor.dispose();
        expect(meshes.size).toBe(0);
        expect(images.size).toBe(0);
      }),
    ),
  );
});

import { materialTextureKind } from "@takten/assets";
import { blendModes } from "@takten/render";
import { Camera3D } from "@takten/camera";
import {
  componentFieldValue,
  defineBuiltinAuthoring,
  definePreset,
  type EntityDomain,
  type JsonObject,
} from "@takten/scene";
import { affine3D, type Affine3D } from "@takten/math";
import { Transform3D, tryLocalPose3D } from "@takten/transform";

import {
  Cutaway3D,
  Decal3D,
  Ink3D,
  Silhouette3D,
  WeatherSurface3D,
  maxOutlineWidth,
  Outline3D,
  SurfaceOverride3D,
  Terrain3D,
  TerrainSurface3D,
  VisibilityRange3D,
  Interior3D,
  Opening3D,
  Fog3D,
  Sky3D,
  ReflectionProbe3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  PlanarReflection3D,
  Water3D,
  WaterDisturber3D,
  Surface3D,
} from "./components";
import { LightProbeVolume3D, validProbeName } from "./probes";
import { Foliage3D, FoliageBender3D } from "./foliage";
import { volumeInverse } from "./volumeFrustum";
import { openingBasis3D, openingFace3D, type OpeningRect3D } from "./buildingOpenings";

export {
  simulationTerrainKind,
  terrainKind,
  terrainOf,
  type TerrainStroke,
} from "./terrainCommands";
export { brushTerrain, createTerrainStroke } from "./terrainBrush";

const texture = { asset: "texture", inSteps: false } as const;
const share = { min: 0, max: 1, step: 0.01 };
const length = { min: 0, unit: "m" };
const layer = { names: "layer" };
const castShadow = { title: { "zh-CN": "投射阴影" }, group: "shadows" };
const edgeShadow = { title: { en: "Silhouette shadow", "zh-CN": "轮廓阴影" } };
const drawable = {
  layer,
  castShadow,
  receiveShadow: { title: { "zh-CN": "接收阴影" }, group: "shadows" },
};
const shapes = {
  box: { "zh-CN": "立方体" },
  sphere: { "zh-CN": "球体" },
  plane: { "zh-CN": "平面" },
  cylinder: { "zh-CN": "圆柱体" },
};
const lights = {
  hemisphere: { "zh-CN": "半球光" },
  ambient: { "zh-CN": "环境光" },
  directional: { "zh-CN": "平行光" },
  point: { "zh-CN": "点光源" },
  spot: { "zh-CN": "聚光灯" },
  rectArea: { en: "Rectangular area light", "zh-CN": "矩形面光源" },
};
const modes = { loop: { "zh-CN": "循环" }, clamp: { "zh-CN": "停在端点", en: "Clamp to ends" } };
const lit = { field: "kind", values: ["standard", "physical", "toon"] };
const toon = { field: "kind", values: ["toon"] };
const scattering = { field: "subsurfaceMode", values: ["thin", "separable"] };
const physical = { field: "kind", values: ["physical"] };
const spot = { field: "kind", values: ["spot"] };
const rectArea = { field: "kind", values: ["rectArea"] };
const directional = { field: "kind", values: ["directional"] };
const atmospheric = { field: "mode", values: ["physical"] };
const panorama = { field: "mode", values: ["image"] };
const probeBox = { field: "shape", values: ["box"] };
const halfExtent = { unit: "m", min: 1e-6, onlyFor: probeBox };
const shadowVolume = {
  ...length,
  group: "shadows",
  onlyFor: { field: "castShadow", values: [true] },
};
const intensity = { min: 0, title: { "zh-CN": "强度" } };

const opacity = { ...share, title: { en: "Opacity", "zh-CN": "不透明度" } };
const blend = {
  enum: blendModes,
  title: { en: "Blend mode", "zh-CN": "混合模式" },
  enumTitles: {
    normal: { en: "Normal", "zh-CN": "正常" },
    multiply: { en: "Multiply", "zh-CN": "正片叠底" },
    screen: { en: "Screen", "zh-CN": "滤色" },
    erase: { en: "Erase", "zh-CN": "擦除" },
  },
};
const slot = { title: { en: "Material slot", "zh-CN": "材质槽" } };
const hex = { field: "hexTiling", values: [true] };
const surfaceDetail = {
  hexTiling: { title: { en: "Hex tiling", "zh-CN": "六边形随机平铺" } },
  hexScale: { min: 1e-6, onlyFor: hex, title: { en: "Hex scale", "zh-CN": "六边形缩放" } },
  hexRotation: { ...share, onlyFor: hex, title: { en: "Hex rotation", "zh-CN": "随机旋转幅度" } },
  hexContrast: {
    min: 1,
    max: 16,
    onlyFor: hex,
    title: { en: "Hex contrast", "zh-CN": "六边形混合对比度" },
  },
  detailMap: { ...texture, title: { en: "Detail map", "zh-CN": "细节贴图" } },
  detailNormalMap: { ...texture, title: { en: "Detail normal map", "zh-CN": "细节法线贴图" } },
  detailScale: { min: 1e-6, title: { en: "Detail scale", "zh-CN": "细节缩放" } },
  detailFadeEnd: {
    ...length,
    min: 1e-6,
    title: { en: "Detail fade distance", "zh-CN": "细节淡出距离" },
  },
};
const faces = {
  left: { en: "Left", "zh-CN": "左侧" },
  right: { en: "Right", "zh-CN": "右侧" },
  bottom: { en: "Bottom", "zh-CN": "底部" },
  top: { en: "Top", "zh-CN": "顶部" },
  back: { en: "Back", "zh-CN": "后侧" },
  front: { en: "Front", "zh-CN": "前侧" },
};

export const authoring = defineBuiltinAuthoring({
  internal: ["ModelClock3D"],
  validateResolved(entities, registry, report) {
    const lightType = registry.get("Light3D")!;
    // Compare limits in the precision that systems and shaders will actually read.
    const stored = (value: unknown) => Math.fround(Number(value ?? 0));
    const visual = (id: string) => {
      const entity = entities.get(id);
      return entity?.presentation ?? entity?.components;
    };
    // Lights and volumes share authored poses, including through mixed anchors.
    // Walk to the nearest cached ancestor without recursing down long prefab chains.
    const matrices = new Map<string, Affine3D | undefined>();
    function authoredWorld(id: string) {
      const chain = [];
      let part = entities.get(id);
      while (part && !matrices.has(part.id)) {
        chain.push(part);
        part = part.parent ? entities.get(part.parent) : undefined;
      }
      let world = part ? matrices.get(part.id) : affine3D.identity();
      for (const node of chain.reverse()) {
        const fields = node.components.Transform3D;
        if (world && fields) {
          const pose = tryLocalPose3D(fields);
          if (pose) {
            const local = affine3D.fromTRS(affine3D.identity(), pose);
            world = affine3D.multiply(local, world, local);
          } else world = undefined;
        }
        matrices.set(node.id, world);
      }
      return world;
    }
    function checkVolumeTransform(id: string, component: string) {
      const world = authoredWorld(id);
      if (!world || volumeInverse(affine3D.identity(), world)) return;
      // Report a zero scale at its source. Near-singular axes can also arise in a composed basis.
      let found = false;
      for (
        let part = entities.get(id);
        part;
        part = part.parent ? entities.get(part.parent) : undefined
      ) {
        for (const axis of ["scaleX", "scaleY", "scaleZ"]) {
          if (part.components.Transform3D?.[axis] !== 0) continue;
          report(
            part.id,
            "Transform3D",
            axis,
            component + " " + id + " needs a nonsingular transform",
          );
          found = true;
        }
      }
      if (!found)
        report(
          id,
          component,
          "",
          "a volume needs an invertible world transform at device precision",
        );
    }
    function checkSpotDirection(id: string, domain: EntityDomain) {
      // A collapsed parent axis may still leave a rotated child's forward vector intact.
      const world = authoredWorld(id);
      if (!world) return;
      const axis = [world.m02, world.m12, world.m22].map(Math.fround);
      if (axis.every((value) => value === 0) || !axis.every(Number.isFinite))
        report(id, "Light3D", "kind", "a spot needs a finite, nonzero world −Z direction", domain);
    }
    function checkLight(id: string, light: JsonObject, domain: EntityDomain) {
      const invalid = (field: string, message: string) =>
        report(id, "Light3D", field, message, domain);
      if (light.bakedShadow) {
        if (light.kind !== "directional")
          invalid("bakedShadow", "a baked shadow needs a directional light");
        if (materialTextureKind(String(light.bakedShadow)) !== "layers")
          invalid("bakedShadow", "expected a .layers.png depth field");
      }
      const value = (key: string) => stored(componentFieldValue(lightType, light, key));
      if (light.kind === "rectArea") {
        for (const field of ["width", "height"]) {
          const size = value(field);
          if (!(size > 0 && Number.isFinite(size)))
            invalid(field, "expected a finite positive length in metres");
        }
      }
      if (light.kind === "spot") {
        checkSpotDirection(id, domain);
        const angle = value("angle");
        if (!(angle > 0 && angle < Math.PI / 2))
          invalid("angle", "spot angle must be greater than 0 and less than π/2");
      }
      const range = value("range");
      if (light.occlusion === "required") {
        if (light.kind !== "point" && light.kind !== "spot")
          invalid("occlusion", "required occlusion needs a point or spot light");
        else if (!light.castShadow || !(range > 0 && Number.isFinite(range)))
          invalid("occlusion", "required occlusion needs castShadow and a finite positive range");
      }
      if (!light.castShadow) return;
      const size = value("lightSize");
      if (!Number.isFinite(size) || (light.kind === "directional" && size >= Math.PI / 2))
        invalid(
          "lightSize",
          "expected a finite radius below π/2 radians for a directional light or a finite local radius in metres",
        );
      const near = value("shadowNear");
      if (light.kind === "directional") {
        if (!(near > 0)) invalid("shadowNear", "shadowNear must be positive");
        if (!(value("shadowFar") > near)) invalid("shadowFar", "shadowFar must exceed shadowNear");
        if (!(value("shadowSize") > 0)) invalid("shadowSize", "shadowSize must be positive");
      } else if (light.kind === "point" || light.kind === "spot") {
        if (range > 0 && !(near > 0 && near < range))
          invalid("shadowNear", "shadowNear must be positive and below range");
      }
    }
    for (const [id, entity] of entities) {
      if (entity.components.Light3D)
        checkLight(id, entity.components.Light3D, entity.domain ?? "game");
      if (entity.presentation?.Light3D) checkLight(id, entity.presentation.Light3D, "presentation");
      function checkVisuals(parts: typeof entity.components, domain: EntityDomain) {
        for (const type of ["Water3D", "PlanarReflection3D"]) {
          if (!parts[type]) continue;
          if (parts.Primitive3D?.kind !== "plane")
            report(id, type, "", "expected a Primitive3D plane", domain);
          if (!entity.components.Transform3D)
            report(id, type, "", "a plane needs Transform3D", domain);
          if (parts.Surface3D?.shader)
            report(id, type, "", "a plane can only have one surface shader", domain);
        }
        if (parts.WaterDisturber3D && !entity.components.Transform3D)
          report(id, "WaterDisturber3D", "", "a water contact needs Transform3D", domain);
        for (const type of ["WeatherSurface3D", "Ink3D"]) {
          if (parts[type] && !parts.Camera3D) report(id, type, "", "expected Camera3D", domain);
        }
        const weather = parts.WeatherSurface3D;
        if (weather) {
          const { snowSlopeStart, snowSlopeEnd } = WeatherSurface3D.schema;
          const start = stored(weather.snowSlopeStart ?? snowSlopeStart.defaultValue);
          const end = stored(weather.snowSlopeEnd ?? snowSlopeEnd.defaultValue);
          if (start >= end)
            report(id, "WeatherSurface3D", "snowSlopeEnd", "must exceed snowSlopeStart", domain);
        }
        if (parts.Silhouette3D && !parts.Model3D && !parts.Primitive3D)
          report(id, "Silhouette3D", "", "expected Model3D or Primitive3D", domain);
        const profile = parts.Surface3D;
        if (
          profile?.subsurfaceMode &&
          profile.subsurfaceMode !== "none" &&
          (profile.kind === "basic" || (parts.Billboard3D && !profile.shader))
        ) {
          report(id, "Surface3D", "subsurfaceMode", "scattering requires a lit surface", domain);
        }
      }
      checkVisuals(entity.components, entity.domain ?? "game");
      if (entity.presentation) checkVisuals(entity.presentation, "presentation");
      const components = entity.presentation ?? entity.components;
      const landscape = components.TerrainSurface3D;
      if (landscape) {
        const tile = components.Terrain3D;
        const surface = components.Surface3D;
        if (materialTextureKind(String(landscape.layers ?? "")) !== "layers")
          report(id, "TerrainSurface3D", "layers", "expected a .layers.png material stack");
        if (landscape.albedoLayers || landscape.splatMap || landscape.splatMap2) {
          if (materialTextureKind(String(landscape.albedoLayers ?? "")) !== "layers")
            report(id, "TerrainSurface3D", "albedoLayers", "expected a matching .layers.png stack");
          for (const key of ["splatMap", "splatMap2"]) {
            if (key === "splatMap2" && !landscape[key]) continue;
            if (materialTextureKind(String(landscape[key] ?? "")) !== "srgba")
              report(id, "TerrainSurface3D", key, "expected straight weights in a .srgba.png map");
          }
        }
        if (tile) {
          if (landscape.slot) report(id, "TerrainSurface3D", "slot", "a terrain tile has no slots");
          if (
            (!surface?.texture && !landscape.albedoLayers) ||
            surface?.shader ||
            surface?.kind === "basic" ||
            (surface?.alphaMode && surface.alphaMode !== "opaque")
          )
            report(id, "TerrainSurface3D", "", "expected a textured opaque lit Surface3D");
        } else if (!components.Model3D || !landscape.slot || landscape.slot === surface?.slot)
          report(id, "TerrainSurface3D", "slot", "expected a distinct model material slot");
      }
      const foliage = components.Foliage3D;
      if (foliage) {
        if (!components.Model3D) report(id, "Foliage3D", "slot", "a foliage slot needs Model3D");
        if (foliage.fadeEnd && stored(foliage.fadeEnd) <= stored(foliage.fadeStart))
          report(id, "Foliage3D", "fadeEnd", "fadeEnd must exceed fadeStart or be zero");
      }
      if (components.FoliageBender3D && !entity.components.Transform3D)
        report(id, "FoliageBender3D", "", "a foliage bender needs Transform3D");
      const probe = components.LightProbeVolume3D;
      if (probe) {
        if (!validProbeName(String(probe.source ?? "")))
          report(id, "LightProbeVolume3D", "source", "expected a named light probe bake");
      }
      for (const type of ["LightProbeVolume3D", "ReflectionProbe3D", "Interior3D"]) {
        if (!components[type]) continue;
        if (!entity.components.Transform3D) report(id, type, "", "a volume needs Transform3D");
        else checkVolumeTransform(id, type);
      }
      const range = components.VisibilityRange3D;
      if (range) {
        if (range.far && stored(range.far) <= stored(range.near))
          report(id, "VisibilityRange3D", "far", "far must exceed near or be zero");
        if (range.zone && !visual(String(range.zone))?.Interior3D)
          report(id, "VisibilityRange3D", "zone", "expected Interior3D on " + range.zone);
        if (range.base && (!components.Model3D?.source || components.ModelAnimation3D))
          report(id, "VisibilityRange3D", "base", "a base needs a rigid Model3D source");
        if (range.base && !(stored(range.deviation) > 0))
          report(id, "VisibilityRange3D", "deviation", "a base needs a positive deviation bound");
        if (stored(range.shadowFade) > stored(range.shadowFar))
          report(id, "VisibilityRange3D", "shadowFade", "shadowFade must not exceed shadowFar");
        if (range.shadowTolerance && !range.base)
          report(
            id,
            "VisibilityRange3D",
            "shadowTolerance",
            "shadowTolerance requires a base model",
          );
      }
      const opening = components.Opening3D;
      if (!opening) continue;
      for (const end of ["from", "to"]) {
        const ref = opening[end];
        if (end === "to" && !ref) continue;
        if (!ref || !visual(String(ref))?.Interior3D)
          report(id, "Opening3D", end, "expected Interior3D on " + (ref || "the source room"));
        else if (end === "to" && ref === opening.from)
          report(id, "Opening3D", end, "expected distinct Interior3D endpoints, both are " + ref);
      }
      for (const [axis, size] of [
        ["u", "width"],
        ["v", "height"],
      ] as const) {
        if (Math.abs(Number(opening[axis] ?? 0)) + Number(opening[size] ?? 1) / 2 > 0.5)
          report(id, "Opening3D", size, "opening exceeds the boundary face");
      }
      if (!opening.to || opening.to === opening.from) continue;
      const from = authoredWorld(String(opening.from));
      const to = authoredWorld(String(opening.to));
      const inverse = to && volumeInverse(affine3D.identity(), to);
      if (!from || !inverse || !visual(String(opening.to))?.Interior3D) continue;
      const type = registry.get("Opening3D")!;
      const aperture = openingBasis3D(from, {
        face: componentFieldValue(type, opening, "face") as OpeningRect3D["face"],
        u: Number(componentFieldValue(type, opening, "u")),
        v: Number(componentFieldValue(type, opening, "v")),
        width: Number(componentFieldValue(type, opening, "width")),
        height: Number(componentFieldValue(type, opening, "height")),
      });
      if (!openingFace3D(aperture, inverse))
        report(id, "Opening3D", "to", "opening must lie on a shared face with " + opening.to);
    }
  },
  groups: {
    graphics3d: { en: "3D", "zh-CN": "三维" },
    secondClip: { en: "Second clip", "zh-CN": "第二片段" },
  },
  components: [
    [
      TerrainSurface3D,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        domain: "presentation",
        title: { en: "Terrain material", "zh-CN": "地表材质" },
        fields: {
          slot,
          layers: { ...texture, title: { en: "Material layers", "zh-CN": "材质层" } },
          albedoLayers: {
            ...texture,
            title: { en: "Albedo and height layers", "zh-CN": "底色与高度层" },
          },
          splatMap: { ...texture, title: { en: "Layer weights 1–4", "zh-CN": "图层权重 1–4" } },
          splatMap2: { ...texture, title: { en: "Layer weights 5–8", "zh-CN": "图层权重 5–8" } },
          triplanarSlopeThreshold: {
            ...share,
            title: { en: "Cliff slope threshold", "zh-CN": "岩壁坡度阈值" },
          },
          triplanarSharpness: {
            min: 1,
            max: 16,
            title: { en: "Projection sharpness", "zh-CN": "投影混合锐度" },
          },
          ...surfaceDetail,
          tileSize: { min: 1e-6, unit: "m", title: { "zh-CN": "纹理跨度" } },
          relief: { min: 0, title: { "zh-CN": "凹凸强度" } },
          blendWidth: { ...share, min: 1e-6, title: { "zh-CN": "过渡宽度" } },
          strength: { ...share, title: { "zh-CN": "细节强度" } },
        },
      },
    ],
    [
      Foliage3D,
      {
        domain: "presentation",
        title: { en: "Foliage", "zh-CN": "植被" },
        fields: {
          slot,
          rootY: { unit: "m", title: { "zh-CN": "根部高度" } },
          height: { ...length, min: 1e-6, title: { "zh-CN": "完全弯折高度" } },
          sway: { ...length, title: { "zh-CN": "风摆幅度" } },
          bend: { ...length, title: { "zh-CN": "接触弯折" } },
          solidU: { ...share, min: -1, title: { "zh-CN": "固定点 U" } },
          solidV: { ...share, title: { "zh-CN": "固定点 V" } },
          fadeStart: { ...length, title: { "zh-CN": "开始淡出距离" } },
          fadeEnd: { ...length, title: { "zh-CN": "完全淡出距离" } },
        },
      },
    ],
    [
      FoliageBender3D,
      {
        domain: "presentation",
        title: { en: "Foliage contact", "zh-CN": "植被接触" },
        fields: {
          radius: { ...length, min: 1e-6, title: { "zh-CN": "接触半径" } },
          strength: { ...share, title: { "zh-CN": "挤压强度" } },
        },
      },
    ],
    [
      ReflectionProbe3D,
      {
        domain: "presentation",
        title: { en: "Reflection probe", "zh-CN": "反射探针" },
        fields: {
          image: { ...texture, title: { en: "Panorama", "zh-CN": "全景图" } },
          shape: {
            title: { "zh-CN": "形状" },
            enumTitles: { box: shapes.box, sphere: shapes.sphere },
          },
          halfExtentX: { ...halfExtent, title: { "zh-CN": "半宽" } },
          halfExtentY: { ...halfExtent, title: { "zh-CN": "半高" } },
          halfExtentZ: { ...halfExtent, title: { "zh-CN": "半深" } },
          radius: {
            unit: "m",
            min: 1e-6,
            onlyFor: { field: "shape", values: ["sphere"] },
            title: { "zh-CN": "半径" },
          },
          blendDistance: { ...length, title: { "zh-CN": "过渡距离" } },
          boxProjection: { onlyFor: probeBox, title: { "zh-CN": "盒投影校正" } },
          priority: { title: { "zh-CN": "优先级" } },
          intensity,
          layer,
          enabled: { title: { "zh-CN": "启用" } },
        },
      },
    ],
    [
      LightProbeVolume3D,
      {
        domain: "presentation",
        title: { en: "Light probe volume", "zh-CN": "光照探针体积" },
        fields: {
          layer,
          intensity,
          source: { title: { en: "Probe source", "zh-CN": "探针数据源" } },
          priority: { title: { "zh-CN": "优先级" } },
          enabled: { title: { "zh-CN": "启用" } },
        },
      },
    ],
    [
      VisibilityRange3D,
      {
        domain: "presentation",
        version: 4,
        migrations: { 1: (fields) => fields, 2: (fields) => fields, 3: (fields) => fields },
        fields: {
          occluder: { title: { en: "Occluder", "zh-CN": "遮挡体" } },
          shadowOnly: { title: { en: "Shadows only", "zh-CN": "仅投射阴影" } },
          transition: { ...share, title: { en: "Detail transition", "zh-CN": "细节过渡比例" } },
          residence: {
            title: { en: "Refreshes before detail reduction", "zh-CN": "降低细节前的刷新次数" },
          },
          zone: { strictReference: true, title: { en: "Interior zone", "zh-CN": "室内区域" } },
          chunk: {
            strictReference: true,
            title: { en: "Visibility group", "zh-CN": "可见性分组" },
          },
          near: { ...length, title: { en: "Near distance", "zh-CN": "近端距离" } },
          far: { ...length, title: { en: "Far distance", "zh-CN": "远端距离" } },
          shadowFar: { ...length, title: { en: "Shadow distance", "zh-CN": "阴影距离" } },
          shadowFade: { ...length, title: { en: "Shadow fade length", "zh-CN": "阴影渐隐长度" } },
          shadowTolerance: {
            min: 0,
            unit: "texels",
            title: { en: "Shadow error tolerance", "zh-CN": "投影误差容限" },
          },
          base: {
            asset: "model3d",
            inSteps: false,
            title: { en: "Base model", "zh-CN": "基础模型" },
          },
          minimumDistance: {
            ...length,
            title: { en: "Minimum detail switch distance", "zh-CN": "最小细节切换距离" },
          },
          deviation: {
            ...length,
            title: { en: "Maximum geometric deviation", "zh-CN": "最大几何偏差" },
          },
          tolerance: {
            min: 1e-9,
            unit: "px",
            title: { en: "Screen error tolerance", "zh-CN": "屏幕误差容限" },
          },
          hysteresis: {
            min: 0,
            max: 0.99999994,
            title: { en: "Switching hysteresis", "zh-CN": "切换滞回比例" },
          },
        },
      },
    ],
    [
      Terrain3D,
      {
        version: 2,
        migrations: { 1: (fields) => fields },
        domain: "presentation",
        fields: {
          source: { title: { en: "Heightfield", "zh-CN": "高度场" } },
          x: { title: { en: "Start X", "zh-CN": "起始列" } },
          z: { title: { en: "Start Z", "zh-CN": "起始行" } },
          endX: { title: { en: "End X (exclusive)", "zh-CN": "结束列（不含）" } },
          endZ: { title: { en: "End Z (exclusive)", "zh-CN": "结束行（不含）" } },
          ...drawable,
          stride: { min: 1, title: { en: "Sampling stride", "zh-CN": "采样步长" } },
          morphBand: {
            min: 0,
            max: 1,
            title: { en: "Terrain morph band", "zh-CN": "地形渐变区间" },
          },
        },
      },
    ],
    [
      Interior3D,
      {
        domain: "presentation",
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          left: { strictReference: true, title: faces.left },
          right: { strictReference: true, title: faces.right },
          bottom: { strictReference: true, title: faces.bottom },
          top: { strictReference: true, title: faces.top },
          back: { strictReference: true, title: faces.back },
          front: { strictReference: true, title: faces.front },
          skyVisibility: { ...share, title: { en: "Sky visibility", "zh-CN": "天光保留比例" } },
        },
      },
    ],
    [
      Opening3D,
      {
        domain: "presentation",
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          from: { strictReference: true, title: { en: "Source zone", "zh-CN": "起始区域" } },
          to: { strictReference: true, title: { en: "Destination zone", "zh-CN": "目标区域" } },
          face: { title: { en: "Boundary face", "zh-CN": "边界面" }, enumTitles: faces },
          u: { title: { en: "Center U", "zh-CN": "中心 U 坐标" } },
          v: { title: { en: "Center V", "zh-CN": "中心 V 坐标" } },
          width: { min: 1e-9, max: 1 },
          height: { min: 1e-9, max: 1 },
          skyReach: { ...length, title: { en: "Sky reach", "zh-CN": "天光入射距离" } },
        },
      },
    ],
    [
      Fog3D,
      {
        domain: "presentation",
        fields: {
          mode: {
            title: { en: "Fog mode", "zh-CN": "雾效模式" },
            enumTitles: {
              distance: { en: "Distance", "zh-CN": "距离雾" },
              height: { en: "Height", "zh-CN": "高度雾" },
              combined: { en: "Distance and height", "zh-CN": "距离与高度叠加" },
            },
          },
          color: { color: true },
          density: { min: 0, title: { en: "Density", "zh-CN": "密度" } },
          start: { ...length, title: { en: "Start distance", "zh-CN": "起雾距离" } },
          baseY: { unit: "m", title: { en: "Base height", "zh-CN": "基准高度" } },
          falloff: { min: 0, title: { en: "Height falloff", "zh-CN": "高度衰减" } },
        },
      },
    ],
    [
      Sky3D,
      {
        domain: "presentation",
        version: 2,
        migrations: { 1: (fields) => fields },
        fields: {
          mode: {
            title: { "zh-CN": "天空模式" },
            enumTitles: { image: { "zh-CN": "全景图" }, physical: { "zh-CN": "物理天空" } },
          },
          image: {
            ...texture,
            onlyFor: panorama,
            title: { en: "Sky texture", "zh-CN": "天空贴图" },
          },
          yaw: { angle: true, onlyFor: panorama, title: { en: "Yaw angle", "zh-CN": "偏航角" } },
          intensity,
          turbidity: { min: 0, onlyFor: atmospheric, title: { "zh-CN": "浑浊度" } },
          rayleigh: { min: 0, onlyFor: atmospheric, title: { "zh-CN": "瑞利散射" } },
          mieCoefficient: { min: 0, onlyFor: atmospheric, title: { "zh-CN": "米氏散射系数" } },
          mieDirectionalG: {
            min: -0.99,
            max: 0.99,
            onlyFor: atmospheric,
            title: { "zh-CN": "米氏散射方向性" },
          },
          ozone: { min: 0, onlyFor: atmospheric, title: { "zh-CN": "臭氧吸收" } },
          altitudeKm: {
            min: 0,
            max: 99,
            unit: "km",
            onlyFor: atmospheric,
            title: { "zh-CN": "地面海拔" },
          },
          groundAlbedo: { ...share, onlyFor: atmospheric, title: { "zh-CN": "地表反照率" } },
          aerialPerspective: { onlyFor: atmospheric, title: { "zh-CN": "大气透视" } },
        },
      },
    ],
    [
      PlanarReflection3D,
      {
        title: { en: "Planar reflection", "zh-CN": "平面反射" },
        fields: {
          resolutionScale: {
            ...share,
            min: 0.25,
            title: { en: "Resolution scale", "zh-CN": "分辨率比例" },
          },
          clipBias: { ...length, title: { en: "Clip offset", "zh-CN": "裁剪偏移" } },
          layerMask: {
            ...layer,
            bits: true,
            title: { en: "Reflected layers", "zh-CN": "反射图层" },
          },
          blur: { ...share, title: { en: "Reflection blur", "zh-CN": "反射模糊度" } },
          maxDistance: { ...length, title: { en: "Maximum distance", "zh-CN": "最远距离" } },
          priority: { title: { en: "Priority", "zh-CN": "优先级" } },
        },
      },
    ],
    [
      Water3D,
      {
        title: { en: "Water surface", "zh-CN": "水面" },
        fields: {
          octaves: { min: 0, max: 4, title: { en: "Wave count", "zh-CN": "波浪层数" } },
          direction: { angle: true, title: { en: "Wave direction", "zh-CN": "波浪方向" } },
          amplitude: { ...length, title: { en: "Wave amplitude", "zh-CN": "波浪振幅" } },
          wavelength: { ...length, min: 0.001, title: { en: "Wavelength", "zh-CN": "波长" } },
          speed: { unit: "m/s", title: { en: "Wave speed", "zh-CN": "波速" } },
          steepness: { ...share, title: { en: "Wave steepness", "zh-CN": "波浪陡度" } },
          normalMap: { ...texture, title: { en: "Normal map", "zh-CN": "法线贴图" } },
          detailMap: { ...texture, title: { en: "Detail normal map", "zh-CN": "细节法线贴图" } },
          normalScale: { min: 0, title: { en: "Normal strength", "zh-CN": "法线强度" } },
          refraction: { ...share, title: { en: "Refraction strength", "zh-CN": "折射强度" } },
          absorptionR: {
            min: 0,
            unit: "1/m",
            title: { en: "Red absorption", "zh-CN": "红光吸收" },
          },
          absorptionG: {
            min: 0,
            unit: "1/m",
            title: { en: "Green absorption", "zh-CN": "绿光吸收" },
          },
          absorptionB: {
            min: 0,
            unit: "1/m",
            title: { en: "Blue absorption", "zh-CN": "蓝光吸收" },
          },
          deepColor: { color: true, title: { en: "Deep water color", "zh-CN": "深水颜色" } },
          turbidity: { min: 0, title: { en: "Turbidity", "zh-CN": "浑浊度" } },
          caustics: { min: 0, title: { en: "Caustic intensity", "zh-CN": "焦散强度" } },
          causticFalloff: {
            min: 0,
            unit: "1/m",
            title: { en: "Caustic falloff", "zh-CN": "焦散衰减" },
          },
          foamDepth: { ...length, title: { en: "Shore foam depth", "zh-CN": "岸边泡沫深度" } },
          foam: { ...share, title: { en: "Foam intensity", "zh-CN": "泡沫强度" } },
          ripples: { title: { en: "Interactive ripples", "zh-CN": "交互涟漪" } },
        },
      },
    ],
    [
      WaterDisturber3D,
      {
        title: { en: "Water contact", "zh-CN": "水面扰动源" },
        fields: {
          radius: { ...length, min: 0.001, title: { en: "Contact radius", "zh-CN": "接触半径" } },
          strength: { ...share, min: -1, title: { en: "Impulse strength", "zh-CN": "扰动强度" } },
          layer: { ...layer, title: { en: "Layer", "zh-CN": "图层" } },
        },
      },
    ],
    [
      Primitive3D,
      {
        title: { "zh-CN": "三维几何体" },
        fields: {
          ...drawable,
          edgeShadow,
          kind: { title: { "zh-CN": "形状" }, enumTitles: shapes },
        },
      },
    ],
    [
      Billboard3D,
      {
        title: { "zh-CN": "三维公告板" },
        fields: { ...drawable, texture, width: length, height: length },
      },
    ],
    [
      Model3D,
      {
        title: { "zh-CN": "三维模型" },
        version: 3,
        migrations: { 1: (fields) => fields, 2: (fields) => fields },
        fields: {
          ...drawable,
          edgeShadow,
          source: { asset: "model3d", inSteps: false, title: { "zh-CN": "模型文件" } },
          scene: { title: { "zh-CN": "模型场景" } },
          skin: { asset: "model3d", inSteps: false, title: { "zh-CN": "兼容蒙皮" } },
          outfit: { title: { "zh-CN": "装备标记" }, min: 0, max: 0xffffffff },
        },
      },
    ],
    [
      Silhouette3D,
      {
        title: { "zh-CN": "遮挡剪影" },
        fields: { color: { color: true }, opacity },
      },
    ],
    [
      Ink3D,
      {
        title: { "zh-CN": "三维墨线" },
        fields: {
          color: { color: true },
          opacity,
          depthThreshold: { min: 1e-6, title: { "zh-CN": "深度阈值" } },
          normalThreshold: { min: 1e-6, max: 2, title: { "zh-CN": "法线阈值" } },
          grazingBoost: { min: 0, title: { "zh-CN": "掠射角补偿" } },
        },
      },
    ],
    [
      WeatherSurface3D,
      {
        title: { "zh-CN": "表面天气" },
        fields: {
          wetness: { ...share, title: { "zh-CN": "湿润度" } },
          rainRipples: { ...share, title: { "zh-CN": "雨滴涟漪" } },
          snow: { ...share, title: { "zh-CN": "积雪量" } },
          snowColor: { color: true, title: { "zh-CN": "积雪颜色" } },
          snowSlopeStart: { ...share, title: { "zh-CN": "积雪起始坡度" } },
          snowSlopeEnd: { ...share, title: { "zh-CN": "积雪终止坡度" } },
          puddleNoiseScale: { min: 1e-6, title: { "zh-CN": "积水纹理频率" } },
        },
      },
    ],
    [
      Outline3D,
      {
        title: { "zh-CN": "交互描边" },
        fields: {
          scope: {
            title: { "zh-CN": "范围" },
            enumTitles: {
              self: { "zh-CN": "仅自身" },
              subtree: { "zh-CN": "包含子实体" },
            },
          },
          part: { title: { "zh-CN": "模型部件" } },
          color: { color: true },
          widthPixels: { min: 0, max: maxOutlineWidth, unit: "px", title: { "zh-CN": "线宽" } },
          opacity,
          occludedOpacity: { ...share, title: { "zh-CN": "遮挡时不透明度" } },
          priority: { title: { "zh-CN": "优先级" } },
        },
      },
    ],
    [
      Cutaway3D,
      {
        fields: {
          group: { title: { en: "Cutaway group", "zh-CN": "剖切分组" } },
          mode: {
            title: { en: "Cutaway mode", "zh-CN": "剖切模式" },
            enumTitles: {
              dither: { en: "Dither", "zh-CN": "抖动" },
              clip: { en: "Clip", "zh-CN": "裁切" },
              stencil: { en: "Stencil", "zh-CN": "模板缓冲" },
            },
          },
          shadow: {
            title: { en: "Shadow behavior", "zh-CN": "阴影处理" },
            enumTitles: {
              keep: { en: "Keep full shadow", "zh-CN": "保留完整阴影" },
              match: { en: "Match cutaway", "zh-CN": "跟随剖切" },
            },
          },
          fallback: {
            title: { en: "Without stencil support", "zh-CN": "不支持模板缓冲时" },
            enumTitles: {
              require: { en: "Require stencil", "zh-CN": "必须支持模板缓冲" },
              dither: { en: "Use dithering", "zh-CN": "使用抖动" },
            },
          },
          feather: { ...share, title: { en: "Edge feathering", "zh-CN": "边缘羽化" } },
          minCoverage: { ...share, title: { en: "Minimum coverage", "zh-CN": "最小覆盖率" } },
        },
      },
    ],
    [
      Decal3D,
      {
        fields: {
          bias: { title: { en: "Depth tolerance", "zh-CN": "深度容差" } },
          fallback: {
            title: { en: "Color-only receivers", "zh-CN": "仅支持颜色的接收面" },
            enumTitles: {
              require: { en: "Require normal support", "zh-CN": "必须支持法线" },
              color: { en: "Project color only", "zh-CN": "仅投射颜色" },
            },
          },
          order: { title: { en: "Draw order", "zh-CN": "绘制顺序" } },
          texture,
          layer,
          normalMap: { ...texture, title: { en: "Normal map", "zh-CN": "法线贴图" } },
          receiverMask: {
            ...layer,
            bits: true,
            title: { en: "Receiver layer mask", "zh-CN": "接收层掩码" },
          },
          width: { min: 1e-9 },
          height: { min: 1e-9 },
          depth: { min: 1e-9, title: { en: "Projection depth", "zh-CN": "投射深度" } },
          normalCos: {
            min: -1,
            max: 1,
            title: { en: "Normal angle cosine threshold", "zh-CN": "法线夹角余弦阈值" },
          },
          opacity,
          alphaCutoff: { ...share, title: { en: "Alpha cutoff", "zh-CN": "透明度裁切阈值" } },
          tint: { color: true },
          blend,
        },
      },
    ],
    [
      SurfaceOverride3D,
      {
        fields: {
          slot,
          fields: { max: 63, title: { en: "Override mask", "zh-CN": "覆盖字段掩码" } },
          tint: { color: true },
          opacity,
          roughness: { ...share, title: { en: "Roughness", "zh-CN": "粗糙度" } },
          metalness: { ...share, title: { en: "Metalness", "zh-CN": "金属度" } },
          emission: { min: 0, title: { en: "Emission intensity", "zh-CN": "自发光强度" } },
          cutoff: { ...share, title: { en: "Alpha cutoff", "zh-CN": "透明度裁切阈值" } },
        },
      },
    ],
    [
      Surface3D,
      {
        version: 10,
        migrations: {
          1: (fields) => fields,
          2: (fields) => fields,
          3: (fields) => fields,
          4: (fields) => fields,
          5: (fields) => fields,
          6: (fields) => fields,
          7: (fields) => fields,
          8: (fields) => fields,
          9: (fields) => fields,
        },
        title: { "zh-CN": "三维材质" },
        fields: {
          uvScaleX: { title: { en: "U scale", "zh-CN": "U 缩放" } },
          uvScaleY: { title: { en: "V scale", "zh-CN": "V 缩放" } },
          uvOffsetX: { title: { en: "U offset", "zh-CN": "U 偏移" } },
          uvOffsetY: { title: { en: "V offset", "zh-CN": "V 偏移" } },
          wrapU: { title: { en: "U wrapping", "zh-CN": "U 寻址模式" } },
          wrapV: { title: { en: "V wrapping", "zh-CN": "V 寻址模式" } },
          deblock: { title: { en: "Smooth ASTC seams", "zh-CN": "平滑 ASTC 块边缘" } },
          ...surfaceDetail,
          detailNormalMap: { ...surfaceDetail.detailNormalMap, onlyFor: lit },
          heightMap: { ...texture, onlyFor: lit, title: { en: "Height map", "zh-CN": "高度贴图" } },
          parallaxScale: {
            ...share,
            onlyFor: lit,
            title: { en: "Parallax scale", "zh-CN": "视差深度" },
          },
          parallaxSteps: {
            min: 1,
            max: 24,
            onlyFor: lit,
            title: { en: "Parallax steps", "zh-CN": "视差采样步数" },
          },
          parallaxSelfShadow: {
            onlyFor: lit,
            title: { en: "Parallax self-shadow", "zh-CN": "视差自阴影" },
          },
          terrainBlendRange: {
            ...length,
            onlyFor: lit,
            title: { en: "Terrain blend height", "zh-CN": "地形接缝混合高度" },
          },
          anisotropy: {
            max: 16,
            title: { en: "Max anisotropy (0 = auto)", "zh-CN": "各向异性上限（0 自动）" },
          },
          sourceAlpha: {
            title: { en: "Source alpha", "zh-CN": "源透明度格式" },
            enumTitles: {
              straight: { en: "Straight", "zh-CN": "非预乘" },
              premultiplied: { en: "Premultiplied", "zh-CN": "预乘" },
            },
          },
          polygonOffsetFactor: {
            title: { en: "Polygon offset factor", "zh-CN": "多边形偏移因子" },
          },
          polygonOffsetUnits: { title: { en: "Polygon offset units", "zh-CN": "多边形偏移单位" } },
          shader: { title: { en: "Shader", "zh-CN": "着色器" } },
          blend,
          slot,
          kind: {
            title: { "zh-CN": "材质类型" },
            enumTitles: {
              basic: { en: "Unlit", "zh-CN": "无光照" },
              standard: { "zh-CN": "标准" },
              physical: { "zh-CN": "物理" },
              toon: { "zh-CN": "卡通" },
            },
          },
          rampMap: { ...texture, onlyFor: toon, title: { "zh-CN": "明暗色带" } },
          toonSteps: { min: 2, onlyFor: toon, title: { "zh-CN": "明暗层数" } },
          shadowTint: { color: true, onlyFor: toon, title: { "zh-CN": "阴影色" } },
          specularStep: { ...share, onlyFor: toon, title: { "zh-CN": "高光阈值" } },
          rimColor: { color: true, onlyFor: toon, title: { "zh-CN": "边缘光颜色" } },
          rimPower: { min: 1e-6, onlyFor: toon, title: { "zh-CN": "边缘光指数" } },
          hairAnisotropy: { ...share, onlyFor: toon, title: { "zh-CN": "发丝各向异性" } },
          weatherMask: { ...share, onlyFor: lit, title: { "zh-CN": "天气影响" } },
          color: { color: true },
          texture,
          roughness: { ...share, onlyFor: lit, title: { "zh-CN": "粗糙度" } },
          roughnessMap: {
            ...texture,
            onlyFor: lit,
            title: { en: "Roughness map", "zh-CN": "粗糙度贴图" },
          },
          metalness: { ...share, onlyFor: lit, title: { "zh-CN": "金属度" } },
          metalnessMap: {
            ...texture,
            onlyFor: lit,
            title: { en: "Metalness map", "zh-CN": "金属度贴图" },
          },
          aoMap: {
            ...texture,
            onlyFor: lit,
            title: { en: "Ambient occlusion map", "zh-CN": "环境遮蔽贴图" },
          },
          aoMapIntensity: {
            ...share,
            onlyFor: lit,
            title: { en: "Ambient occlusion strength", "zh-CN": "环境遮蔽强度" },
          },
          lightMap: { ...texture, onlyFor: lit, title: { en: "Light map", "zh-CN": "光照贴图" } },
          lightMapIntensity: {
            min: 0,
            onlyFor: lit,
            title: { en: "Light map intensity", "zh-CN": "光照贴图强度" },
          },
          normalMap: { ...texture, onlyFor: lit, title: { "zh-CN": "法线贴图" } },
          emissive: { color: true, onlyFor: lit, title: { "zh-CN": "自发光颜色" } },
          emissiveMap: { ...texture, onlyFor: lit, title: { "zh-CN": "自发光贴图" } },
          emissiveIntensity: { min: 0, onlyFor: lit, title: { "zh-CN": "自发光强度" } },
          clearcoat: { ...share, onlyFor: physical, title: { "zh-CN": "清漆" } },
          clearcoatRoughness: { ...share, onlyFor: physical, title: { "zh-CN": "清漆粗糙度" } },
          transmission: { ...share, onlyFor: physical, title: { "zh-CN": "透射率" } },
          ior: {
            min: 1,
            onlyFor: physical,
            title: { en: "Index of refraction", "zh-CN": "折射率" },
          },
          thickness: { ...length, onlyFor: physical, title: { "zh-CN": "厚度" } },
          attenuationColor: { color: true, onlyFor: physical, title: { "zh-CN": "衰减颜色" } },
          attenuationDistance: { ...length, onlyFor: physical, title: { "zh-CN": "衰减距离" } },
          subsurfaceMode: {
            onlyFor: lit,
            title: { en: "Subsurface scattering", "zh-CN": "次表面散射" },
            enumTitles: {
              none: { "zh-CN": "关闭" },
              thin: { "zh-CN": "薄片透光" },
              separable: { "zh-CN": "分离式散射" },
            },
          },
          subsurfaceColor: { color: true, onlyFor: scattering, title: { "zh-CN": "散射颜色" } },
          subsurfaceRadius: {
            min: 1e-6,
            unit: "m",
            onlyFor: { field: "subsurfaceMode", values: ["separable"] },
            title: { "zh-CN": "散射半径" },
          },
          thicknessMap: {
            ...texture,
            onlyFor: scattering,
            title: { en: "Scattering thickness", "zh-CN": "散射厚度贴图" },
          },
          ordered: {
            title: { en: "Always sort back to front", "zh-CN": "始终从后向前混合" },
            onlyFor: { field: "alphaMode", values: ["blend"] },
          },
          side: {
            title: { "zh-CN": "渲染面" },
            enumTitles: {
              front: { "zh-CN": "正面" },
              back: { "zh-CN": "背面" },
              double: { "zh-CN": "双面" },
            },
          },
          alphaMode: {
            title: { "zh-CN": "透明模式" },
            enumTitles: {
              opaque: { "zh-CN": "不透明" },
              mask: { "zh-CN": "裁切" },
              hash: { en: "Hashed coverage", "zh-CN": "哈希裁切" },
              blend: { "zh-CN": "混合" },
            },
          },
          opacity,
          alphaCutoff: {
            ...share,
            title: { "zh-CN": "裁切阈值" },
            onlyFor: { field: "alphaMode", values: ["mask"] },
          },
        },
      },
    ],
    [
      Light3D,
      {
        version: 5,
        migrations: {
          1: (fields) => fields,
          2: (fields, _, mode) =>
            mode === "full" && fields.kind === "directional"
              ? { shadowCascades: 1, ...fields }
              : fields,
          3: (fields) => fields,
          4: (fields) => fields,
        },
        title: { "zh-CN": "三维光源" },
        fields: {
          bakedShadow: {
            ...texture,
            group: "shadows",
            onlyFor: directional,
            title: { en: "Baked shadow", "zh-CN": "烘焙阴影" },
          },
          bakedTexelSize: {
            ...shadowVolume,
            min: 0.000001,
            onlyFor: directional,
            title: { en: "Baked texel size", "zh-CN": "烘焙采样间距" },
          },
          bakedHeightUnit: {
            ...shadowVolume,
            min: 0.000001,
            onlyFor: directional,
            title: { en: "Baked height step", "zh-CN": "烘焙高度步长" },
          },
          lowShadow: {
            onlyFor: directional,
            title: { en: "Shadows on low quality", "zh-CN": "低画质下启用阴影" },
          },
          shadowBias: {
            group: "shadows",
            onlyFor: shadowVolume.onlyFor,
            title: { en: "Shadow depth bias", "zh-CN": "阴影深度偏移" },
          },
          shadowMode: {
            group: "shadows",
            onlyFor: shadowVolume.onlyFor,
            title: { en: "Shadow filter", "zh-CN": "阴影滤波" },
            enumTitles: {
              pcf: { en: "Fixed radius (PCF)", "zh-CN": "固定半径 (PCF)" },
              pcss: { en: "Contact hardening (PCSS)", "zh-CN": "接触硬化 (PCSS)" },
            },
          },
          lightSize: {
            group: "shadows",
            min: 0,
            step: 0.001,
            onlyFor: { field: "shadowMode", values: ["pcss"] },
            title: { en: "Source radius (rad or m)", "zh-CN": "光源半径（弧度或米）" },
          },
          kind: { title: { "zh-CN": "光源类型" }, enumTitles: lights },
          width: { unit: "m", onlyFor: rectArea, title: { "zh-CN": "宽度" } },
          height: { unit: "m", onlyFor: rectArea, title: { "zh-CN": "高度" } },
          groundColor: {
            title: { en: "Ground color", "zh-CN": "地面颜色" },
            color: true,
            onlyFor: { field: "kind", values: ["hemisphere"] },
          },
          shadowNormalBias: {
            ...shadowVolume,
            title: { en: "Shadow normal bias", "zh-CN": "阴影法线偏移" },
          },
          layer,
          color: { color: true },
          intensity,
          range: {
            ...length,
            onlyFor: { field: "kind", values: ["point", "spot"] },
            title: { "zh-CN": "范围" },
          },
          angle: {
            angle: true,
            min: 0,
            max: Math.PI / 2,
            onlyFor: spot,
            title: { "zh-CN": "半锥角" },
          },
          penumbra: { ...share, onlyFor: spot, title: { "zh-CN": "半影" } },
          castShadow: {
            ...castShadow,
            onlyFor: { field: "kind", values: ["directional", "spot", "point"] },
          },
          occlusion: {
            group: "shadows",
            onlyFor: { field: "kind", values: ["point", "spot"] },
            title: { en: "Occlusion", "zh-CN": "直射光遮挡" },
            enumTitles: {
              optional: { en: "Optional", "zh-CN": "允许省略" },
              required: { en: "Required", "zh-CN": "必须遮挡" },
            },
          },
          shadowCascades: {
            group: "shadows",
            onlyFor: directional,
            min: 0,
            max: 4,
            step: 1,
            title: { en: "Shadow cascades (0 = quality tier)", "zh-CN": "阴影级数（0 跟随画质）" },
          },
          shadowSplitLambda: {
            ...share,
            group: "shadows",
            onlyFor: directional,
            title: { en: "Logarithmic split weight", "zh-CN": "对数分割权重" },
          },
          shadowCascadeBlend: {
            ...share,
            group: "shadows",
            onlyFor: directional,
            title: { en: "Cascade blend fraction", "zh-CN": "级联过渡比例" },
          },
          shadowCasterMargin: {
            ...shadowVolume,
            onlyFor: directional,
            title: { en: "Caster margin", "zh-CN": "光源侧投影余量" },
          },
          shadowSize: { ...shadowVolume, onlyFor: directional, title: { "zh-CN": "阴影范围" } },
          shadowNear: { ...shadowVolume, title: { "zh-CN": "阴影近平面" } },
          shadowFar: { ...shadowVolume, onlyFor: directional, title: { "zh-CN": "阴影远平面" } },
        },
      },
    ],
    [
      Environment3D,
      {
        version: 2,
        migrations: {
          1: (fields, _, mode) =>
            fields.toneMapping === "neutral" ||
            (mode === "full" && fields.toneMapping === undefined)
              ? { ...fields, toneMapping: "linear" }
              : fields,
        },
        title: { "zh-CN": "三维环境" },
        fields: {
          sourceMode: {
            title: { "zh-CN": "照明来源" },
            enumTitles: { image: { "zh-CN": "环境贴图" }, sky: { "zh-CN": "相机天空" } },
          },
          skyRefreshAngle: {
            angle: true,
            min: 0,
            max: Math.PI,
            onlyFor: { field: "sourceMode", values: ["sky"] },
            title: { "zh-CN": "反射更新角度" },
          },
          image: {
            ...texture,
            onlyFor: { field: "sourceMode", values: ["image"] },
            title: { "zh-CN": "环境贴图" },
          },
          intensity,
          exposure: { min: 0, title: { "zh-CN": "曝光" } },
          aoStrength: { min: 0, max: 1, title: { "zh-CN": "环境遮蔽强度" } },
          aoRadius: { min: 0.001, unit: "m", title: { "zh-CN": "环境遮蔽半径" } },
          toneMapping: {
            title: { "zh-CN": "色调映射" },
            enumTitles: {
              neutral: { en: "Khronos PBR Neutral", "zh-CN": "Khronos PBR 中性" },
              agx: { en: "AgX", "zh-CN": "AgX" },
              aces: { en: "ACES filmic", "zh-CN": "ACES 电影" },
              linear: { en: "Linear", "zh-CN": "线性" },
            },
          },
          shadows: { title: { "zh-CN": "阴影" } },
          shadowCache: { title: { en: "Cache stationary shadows", "zh-CN": "缓存静态阴影" } },
          localLights: {
            title: { en: "Local lighting", "zh-CN": "局部照明" },
            enumTitles: {
              auto: { en: "Auto", "zh-CN": "自动" },
              clustered: { en: "Clustered", "zh-CN": "分簇" },
              direct: { en: "All lights (reference)", "zh-CN": "逐灯对照" },
            },
          },
        },
      },
    ],
    [
      ModelAnimation3D,
      {
        title: { "zh-CN": "三维模型动画" },
        fields: {
          clip: { title: { "zh-CN": "动画片段" } },
          mode: { title: { "zh-CN": "播放模式" }, enumTitles: modes },
          speed: { title: { "zh-CN": "播放速度" } },
          seconds: { title: { "zh-CN": "本地时间" }, unit: "s" },
          clip2: { group: "secondClip", title: { en: "Clip", "zh-CN": "动画片段" } },
          mode2: {
            group: "secondClip",
            title: { en: "Mode", "zh-CN": "播放模式" },
            enumTitles: modes,
          },
          speed2: { group: "secondClip", title: { en: "Speed", "zh-CN": "播放速度" } },
          seconds2: {
            group: "secondClip",
            title: { en: "Seconds", "zh-CN": "本地时间" },
            unit: "s",
          },
          playing2: { group: "secondClip", title: { en: "Playing", "zh-CN": "播放" } },
          weight: { ...share, group: "secondClip", title: { "zh-CN": "混合权重" } },
        },
      },
    ],
  ],
  presets: [
    ...Object.entries(shapes).map(([kind, title]) =>
      definePreset({
        id: `graphics3d/${kind}`,
        category: "graphics3d",
        title,
        components: [
          [Transform3D, {}],
          [Primitive3D, { kind }],
          [Surface3D, {}],
        ],
      }),
    ),
    ...Object.entries(lights).map(([kind, title]) =>
      definePreset({
        id: `graphics3d/${kind === "rectArea" ? "rect-area" : kind}-light`,
        category: "graphics3d",
        title,
        components: [
          [Transform3D, {}],
          [Light3D, { kind }],
        ],
      }),
    ),
    definePreset({
      id: "graphics3d/billboard",
      category: "graphics3d",
      title: { "zh-CN": "公告板" },
      components: [
        [Transform3D, {}],
        [Billboard3D, {}],
      ],
    }),
    definePreset({
      id: "graphics3d/model",
      category: "graphics3d",
      title: { "zh-CN": "模型" },
      components: [
        [Transform3D, {}],
        [Model3D, {}],
      ],
    }),
    definePreset({
      id: "graphics3d/animated-model",
      category: "graphics3d",
      title: { "zh-CN": "动画模型" },
      components: [
        [Transform3D, {}],
        [Model3D, {}],
        [ModelAnimation3D, {}],
      ],
    }),
    definePreset({
      id: "graphics3d/environment-camera",
      category: "graphics3d",
      title: { "zh-CN": "带环境光的相机" },
      components: [
        [Transform3D, { z: 5 }],
        [Camera3D, {}],
        [Environment3D, {}],
      ],
    }),
  ],
});

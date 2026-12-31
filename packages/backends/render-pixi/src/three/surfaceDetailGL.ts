import {
  MeshBasicMaterial,
  MeshStandardMaterial,
  ShaderChunk,
  type Material,
  type Scene,
} from "three";
import { lightSlot } from "./bakedShadowGL";
import { lightingView } from "./lightingView";
import { detailShader } from "./detailShader";
import type { Deblock } from "./deblock";
import type { DetailView } from "./surfaceDetail";
import { spatialDepthGLSL } from "./depth";
import { decodeVisibilityNormalGL } from "./visibilityGL";

export function installDetailGL(
  material: Material,
  finish: DetailView,
  scene: Scene,
  deblock?: Deblock,
) {
  const lit = material instanceof MeshStandardMaterial;
  if (!lit && !(material instanceof MeshBasicMaterial)) return;
  const { code, maps, vectors, sampling, filter } = detailShader(true, material, finish, deblock);
  const { sun, contact } = finish;
  const key =
    material.customProgramCacheKey() +
    "/finish/" +
    [
      finish.tier,
      filter?.map.wrapS,
      filter?.map.wrapT,
      !!material.userData.tkAssociateMap,
      sampling?.channel,
      !!sun,
      !!contact,
      finish.tiling.x > 0,
      finish.terrain?.count,
      !!finish.terrain?.width,
      ...Object.keys(maps),
    ].join("/");
  material.customProgramCacheKey = () => key;
  const compile = material.onBeforeCompile;
  material.onBeforeCompile = function (stage, renderer) {
    compile.call(this, stage, renderer);
    const vertex = "varying vec2 tkDetailUV; varying vec3 tkDetailPoint, tkDetailLocal;\n";
    const channel = sampling?.channel ?? 0;
    const coord = channel ? "uv" + channel : "uv";
    const transform = sampling ? "(tkDetailTransform * vec3(" + coord + ", 1.0)).xy" : coord;
    if (sampling) {
      if (sampling.matrixAutoUpdate) sampling.updateMatrix();
      stage.uniforms.tkDetailTransform = { value: sampling.matrix };
    }
    stage.vertexShader =
      vertex +
      (sampling ? "uniform mat3 tkDetailTransform;\n" : "") +
      stage.vertexShader.replace(
        "#include <project_vertex>",
        `$&
          tkDetailUV = ${transform};
          tkDetailPoint = mvPosition.xyz;
          tkDetailLocal = transformed;`,
      );
    let header = code + "\n" + vertex;
    const args = [
      "tkDetailUV",
      "tkDetailPoint",
      "tkDetailGeo",
      "tkDetailEye",
      "tkDetailSun",
      "mat3(viewMatrix)",
      "cameraPosition + tkDetailPoint * mat3(viewMatrix)",
      "tkDetailLocal",
    ];
    if (filter) args.push("gl_FragCoord.x");
    for (const [name, vector] of Object.entries(vectors)) {
      const id = "tkParam_" + name;
      header += `uniform vec4 ${id};\n`;
      stage.uniforms[id] = { value: vector };
      args.push(id);
    }
    for (const [name, image] of Object.entries(maps)) {
      const id = "tkImage_" + name;
      const array = name === "layers" || name === "albedoLayers";
      header += `uniform highp sampler2D${array ? "Array" : ""} ${id};\n`;
      stage.uniforms[id] = { value: image };
      args.push(id);
    }
    let fragment = stage.fragmentShader;
    const shadow = sun && !stage.defines?.TK_SURFACE_PASS;
    if (shadow) {
      const lights = stage.uniforms.directionalLights!;
      const matrices = stage.uniforms.directionalShadowMatrix!;
      stage.uniforms.tkDetailSlot = {
        get value() {
          const view = lightingView(scene);
          return view
            ? lightSlot(
                scene,
                { light: sun, camera: view.camera },
                matrices.value,
                lights.value.length,
              )
            : -1;
        },
      };
      header += "uniform highp int tkDetailSlot;\n";
      fragment = fragment
        .replace("#include <lights_fragment_begin>", ShaderChunk.lights_fragment_begin)
        .replace(
          "getDirectionalLightInfo( directionalLight, directLight );",
          "$&\n if (tkDetailSlot == UNROLLED_LOOP_INDEX) directLight.color *= tkResult[1].w;",
        );
    }
    const color = maps.paint
      ? `diffuseColor *= vec4(tkResult[0].rgb, ${material.transparent || material.alphaTest || material.alphaHash ? "texture2D(map, vMapUv).a" : "tkResult[0].a"});`
      : "#include <map_fragment>\ndiffuseColor.rgb *= tkResult[0].rgb;";
    fragment = fragment.replace(
      "#include <map_fragment>",
      `
      vec3 tkDetailEye = isOrthographic ? vec3(0.0,0.0,1.0) : normalize(-tkDetailPoint);
      vec3 tkDetailGeo = ${lit ? "normalize(vNormal)" : "vec3(0.0,0.0,1.0)"};
      #ifdef DOUBLE_SIDED
        if (!gl_FrontFacing) tkDetailGeo = -tkDetailGeo;
      #endif
      vec3 tkDetailSun = vec3(0.0);
      ${
        shadow
          ? `#if NUM_DIR_LIGHTS > 0
        if (tkDetailSlot >= 0) tkDetailSun = directionalLights[tkDetailSlot].direction;
      #endif`
          : ""
      }
      mat4 tkResult = tkFinish(${args.join(", ")});
      ${color}`,
    );
    if (maps.rough || finish.terrain)
      fragment = fragment.replace(
        "#include <roughnessmap_fragment>",
        "float roughnessFactor = roughness * tkResult[2].x;",
      );
    if (maps.metal)
      fragment = fragment.replace(
        "#include <metalnessmap_fragment>",
        "float metalnessFactor = metalness * tkResult[2].y;",
      );
    if (maps.normals || maps.detailNormalMap || finish.terrain)
      fragment = fragment.replace("#include <normal_fragment_maps>", "normal = tkResult[1].xyz;");
    if (maps.occlusion || finish.terrain) {
      const ambient = ShaderChunk.aomap_fragment.replace("#ifdef USE_AOMAP", "#if 1");
      fragment = fragment
        .replace("#include <aomap_fragment>", ambient)
        .replace("texture2D( aoMap, vAoMapUv ).r", "tkResult[2].z")
        .replace("float ambientOcclusion = 1.0;", "float ambientOcclusion = tkResult[2].z;");
      if (!maps.occlusion)
        fragment = fragment.replace(
          "( tkResult[2].z - 1.0 ) * aoMapIntensity + 1.0",
          "tkResult[2].z",
        );
    }
    if (contact) {
      header +=
        spatialDepthGLSL +
        decodeVisibilityNormalGL +
        `
        uniform highp sampler2D tkTerrainDepth, tkTerrainNormal, tkTerrainPaint;
        uniform mat4 tkTerrainInverse;
      `;
      stage.uniforms.tkTerrainDepth = {
        get value() {
          return contact.target?.depthTexture;
        },
      };
      stage.uniforms.tkTerrainNormal = {
        get value() {
          return contact.target?.texture;
        },
      };
      stage.uniforms.tkTerrainPaint = {
        get value() {
          return contact.target?.textures[1];
        },
      };
      stage.uniforms.tkTerrainInverse = {
        get value() {
          return lightingView(scene)!.camera.projectionMatrixInverse;
        },
      };
      fragment = fragment.replace(
        "#include <emissivemap_fragment>",
        `
        #include <emissivemap_fragment>
        ivec2 tkCell = ivec2(gl_FragCoord.xy);
        float tkFloor = texelFetch(tkTerrainDepth, tkCell, 0).r;
        if (tkFloor != tkDepthClear) {
          vec2 tkNdc = gl_FragCoord.xy / vec2(textureSize(tkTerrainDepth, 0)) * 2.0 - 1.0;
          vec4 tkHit = tkTerrainInverse * vec4(tkNdc, tkDepthNdc(tkFloor), 1.0);
          vec3 tkGap = -vViewPosition - tkHit.xyz / tkHit.w;
          float tkHeight = abs((tkGap * mat3(viewMatrix)).y);
          float tkContact = 1.0 - smoothstep(0.0, tkParam_settings.w, tkHeight);
          vec4 tkSoil = texelFetch(tkTerrainNormal, tkCell, 0);
          vec3 tkGround = tkDecodeVisibilityNormal(tkSoil.xy);
          diffuseColor.rgb = mix(diffuseColor.rgb, texelFetch(tkTerrainPaint, tkCell, 0).rgb, tkContact);
          normal = normalize(mix(normal, tkGround, tkContact));
          roughnessFactor = mix(roughnessFactor, tkSoil.z, tkContact);
        }
      `,
      );
    }
    stage.fragmentShader = header + fragment;
  };
}

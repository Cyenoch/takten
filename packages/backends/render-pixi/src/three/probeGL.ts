import { probeDepthMax, probeFaceTolerance, probePlaneStart, probeRows } from "@takten/graphics3d";
import {
  probeOffsetError,
  probeViewRows,
  probeWidth,
  volumeRows,
} from "@takten/graphics3d/probe-bindings";
import { DynamicDrawUsage, type Material, Uniform, UniformsGroup, type Vector3 } from "three";
import type { ProbeField } from "./probes";

const block = "TkLightProbes";
const declarations = /* glsl */ `precision highp float;
precision highp int;
uniform highp sampler2D tkProbeField;
uniform highp mat4 modelMatrix;
uniform highp vec3 tkProbeResidual;
varying highp vec3 tkProbeOffset;
layout(std140) uniform ${block} {
  highp vec4 tkVolumes[${probeViewRows}];
};

vec4 tkProbeRead(int i) {
  return texelFetch(tkProbeField, ivec2(i % ${probeWidth}, i / ${probeWidth}), 0);
}

bool tkProbeSide(vec4 plane, vec3 d, vec3 contact, vec3 margin) {
  float distanceToPlane = dot(plane.xyz, d) - plane.w;
  float epsilon = max(1e-5, dot(abs(plane.xyz), margin));
  return distanceToPlane < -epsilon || (distanceToPlane <= epsilon && dot(plane.xyz, contact) < 0.0);
}

ivec2 tkProbeBin(vec3 d) {
  vec3 a = abs(d);
  float largest = max(a.x, max(a.y, a.z));
  float boundary = largest * ${1 - probeFaceTolerance};
  float axis = a.z;
  int face = d.z < 0.0 ? 5 : 4;
  vec2 uv = d.xy;
  if (a.x >= boundary) {
    axis = a.x;
    face = d.x < 0.0 ? 1 : 0;
    uv = d.yz;
  } else if (a.y >= boundary) {
    axis = a.y;
    face = d.y < 0.0 ? 3 : 2;
    uv = d.xz;
  }
  ivec2 bin = ivec2(clamp(uv * (8.0 / max(axis, 1e-8)) + 8.0, 0.0, 15.0));
  int row = face * 16 + (bin.y >> 2) * 4 + (bin.x >> 2);
  return ivec2(row, (bin.x & 3) + 4 * (bin.y & 3));
}

vec3 tkProbeSample(vec3 point, vec3 n, vec3 geometric, vec3 error, vec4 box, vec4 grid) {
  vec3 g = (point / box.xyz + 0.5) * grid.xyz - 0.5;
  vec3 p = clamp(g, vec3(0), grid.xyz - 1.0);
  ivec3 start = ivec3(p);
  ivec3 cells = ivec3(grid.xyz);
  vec3 contact = geometric * grid.xyz / box.xyz;
  vec3 margin = error * grid.xyz / box.xyz;
  float total = 0.0;
  vec4 s0 = vec4(0), s1 = vec4(0), s2 = vec4(0), s3 = vec4(0), s4 = vec4(0), s5 = vec4(0);
  vec3 s6 = vec3(0);
  for (int i = 0; i < 8; i++) {
    ivec3 cell = start + ivec3(i & 1, (i >> 1) & 1, i >> 2);
    vec3 weights = 1.0 - abs(vec3(cell) - p);
    float w = weights.x * weights.y * weights.z;
    if (w <= 0.0) continue;
    int address = cell.x + cells.x * (cell.y + cells.y * cell.z);
    int base = int(grid.w) + address * ${probeRows};
    vec4 last = tkProbeRead(base + 6);
    if (last.w == 0.0) continue;
    vec3 d = g - vec3(cell);
    ivec2 bin = tkProbeBin(d);
    vec4 plane = tkProbeRead(base + 7 + bin.x);
    if (plane.w >= 0.0) {
      if (!tkProbeSide(plane, d, contact, margin)) continue;
    } else if (plane.x < 0.0) {
      // Each subcell stores a depth, a shared plane index, or clear space.
      int word = int(-plane[bin.y >> 2] - 1.0);
      int depth = (word >> (6 * (bin.y & 3))) & 63;
      if (depth <= ${probeDepthMax}) {
        float major = max(abs(d.x), max(abs(d.y), abs(d.z)));
        if (major > float(depth) / ${probeDepthMax}.0) continue;
      } else if (depth != 63) {
        int row = base + ${probePlaneStart - probeDepthMax - 1} + depth;
        if (!tkProbeSide(tkProbeRead(row), d, contact, margin)) continue;
      }
    } else {
      int holes = int(-plane.w - 1.0);
      bool covered = (holes & (1 << bin.y)) == 0;
      if (plane.z < 0.0) {
        // The finite edge belongs to X. A distinct Y still occludes behind it.
        vec3 a = abs(d);
        float side = max(bin.x < 32 ? a.y : a.x, bin.x < 64 ? a.z : a.y);
        covered = covered && side >= -plane.z * max(a.x, max(a.y, a.z));
      }
      if (covered && !tkProbeSide(tkProbeRead(base + int(plane.x)), d, contact, margin)) continue;
      if ((covered || plane.z < 0.0) && plane.y != plane.x &&
          !tkProbeSide(tkProbeRead(base + int(plane.y)), d, contact, margin)) continue;
      if (covered && plane.z > 0.0 &&
          !tkProbeSide(tkProbeRead(base + int(plane.z)), d, contact, margin)) continue;
    }
    total += w;
    s0 += tkProbeRead(base) * w;
    s1 += tkProbeRead(base + 1) * w;
    s2 += tkProbeRead(base + 2) * w;
    s3 += tkProbeRead(base + 3) * w;
    s4 += tkProbeRead(base + 4) * w;
    s5 += tkProbeRead(base + 5) * w;
    s6 += last.xyz * w;
  }
  if (total <= 0.0) return vec3(0);
  vec3 linear = s0.xyz + vec3(s0.w, s1.xy) * n.y + vec3(s1.zw, s2.x) * n.z + s2.yzw * n.x;
  vec3 quadratic = s3.xyz * (n.x * n.y) + vec3(s3.w, s4.xy) * (n.y * n.z)
    + vec3(s4.zw, s5.x) * (3.0 * n.z * n.z - 1.0) + s5.yzw * (n.x * n.z)
    + s6 * (n.x * n.x - n.y * n.y);
  return max((linear + quadratic) / total, vec3(0)) * box.w;
}

vec3 tkProbeIrradiance(vec3 normal) {
  // Derivatives must be uniform and precede the first volume lookup.
  vec3 geometric = normalize(cross(dFdx(tkProbeOffset), dFdy(tkProbeOffset)));
  for (int i = 0; i < int(tkVolumes[0].x); i++) {
    int at = 1 + i * ${volumeRows};
    vec3 high = vec3(tkVolumes[at].w, tkVolumes[at + 1].w, tkVolumes[at + 2].w);
    vec3 low = vec3(tkVolumes[at + 3].w, tkVolumes[at + 4].w, tkVolumes[at + 5].w);
    // Round the integer difference before adding small offsets. Metal can
    // otherwise reassociate the sum and cancel the low parts at world scale.
    vec3 cells = floor(modelMatrix[3].xyz * 0.25) - high;
    vec3 delta = round(cells) * 4.0 + (tkProbeResidual - low) + tkProbeOffset;
    vec3 q = delta * mat3(tkVolumes[at].xyz, tkVolumes[at + 1].xyz, tkVolumes[at + 2].xyz);
    vec4 box = tkVolumes[at + 6];
    if (any(greaterThan(abs(q), 0.5 * box.xyz))) continue;
    mat3 basis = mat3(tkVolumes[at + 3].xyz, tkVolumes[at + 4].xyz, tkVolumes[at + 5].xyz);
    vec3 margin = abs(tkProbeOffset) * ${probeOffsetError};
    vec3 error = margin * mat3(abs(tkVolumes[at].xyz), abs(tkVolumes[at + 1].xyz), abs(tkVolumes[at + 2].xyz));
    return tkProbeSample(q, normalize(normal * basis), geometric * basis, error, box, tkVolumes[at + 7]);
  }
  return vec3(0);
}
`;

export function probeBlockGL(field: ProbeField) {
  return new UniformsGroup()
    .setName(block)
    .setUsage(DynamicDrawUsage)
    .add(new Uniform(field.table));
}

export function installProbesGL(
  material: Material & { uniformsGroups?: UniformsGroup[] },
  group: UniformsGroup,
  field: ProbeField,
  residual: Vector3,
) {
  material.uniformsGroups = [...(material.uniformsGroups ?? []), group];
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey();
  material.customProgramCacheKey = () => key + "/probes";
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    if (shader.defines?.TK_SURFACE_PASS) return;
    shader.uniforms.tkProbeResidual = { value: residual };
    shader.vertexShader =
      "varying highp vec3 tkProbeOffset;\n" +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        `#include <project_vertex>
        vec4 tkVertexOffset = vec4(transformed, 1.0);
        #ifdef USE_BATCHING
          tkVertexOffset = batchingMatrix * tkVertexOffset;
        #endif
        #ifdef USE_INSTANCING
          tkVertexOffset = instanceMatrix * tkVertexOffset;
        #endif
        tkProbeOffset = mat3(modelMatrix) * tkVertexOffset.xyz;`,
      );
    shader.uniforms.tkProbeField = {
      get value() {
        return field.texture;
      },
    };
    shader.fragmentShader =
      declarations +
      shader.fragmentShader.replace(
        "#include <lights_fragment_end>",
        `irradiance += tkProbeIrradiance(geometryNormal * mat3(viewMatrix));
       #include <lights_fragment_end>`,
      );
  };
}

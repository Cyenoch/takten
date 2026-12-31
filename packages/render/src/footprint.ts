export function footprintShader(target: "glsl" | "wgsl") {
  const out: string[] = [];
  const glsl = target === "glsl";
  const scalar = glsl ? "highp float" : "let";
  const vector = glsl ? "highp vec2" : "let";
  const result = glsl ? "vec3" : "vec3f";
  out.push(
    glsl
      ? "highp vec3 tkFootprint(highp vec2 dx, highp vec2 dy, highp vec2 dims, highp float aniso) {"
      : "fn tkFootprint(dx: vec2f, dy: vec2f, dims: vec2f, aniso: f32) -> vec3f {",
  );
  out.push(`  ${vector} jx = dx * dims;`);
  out.push(`  ${vector} jy = dy * dims;`);
  out.push(`  ${vector} extent = max(abs(jx), abs(jy));`);
  out.push(`  ${scalar} scale = max(extent.x, extent.y);`);
  out.push(`  if (scale <= 1e-8) { return ${result}(0.0); }`);
  out.push(`  ${vector} x = jx / scale;`);
  out.push(`  ${vector} y = jy / scale;`);
  out.push(`  ${scalar} e = dot(x, x);`);
  out.push(`  ${scalar} g = dot(y, y);`);
  out.push(`  ${scalar} f = dot(x, y);`);
  out.push(`  ${scalar} major = sqrt(0.5 * (e + g + sqrt((e - g) * (e - g) + 4.0 * f * f)));`);
  out.push(`  ${scalar} pMax = major * scale;`);
  out.push(`  ${scalar} pMin = abs(x.x * y.y - x.y * y.x) / major * scale;`);
  out.push(`  return ${result}(pMax, pMin, max(pMin, pMax / max(1.0, aniso)));`);
  out.push("}");
  return out.join("\n");
}

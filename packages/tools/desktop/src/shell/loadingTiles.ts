// The splash owns its canvas. The hidden editor keeps its GPU context for the viewport.
export const LOADING_TILES_STYLES = `
  #editor-loading {
    --accent: #4adace;
    background: radial-gradient(ellipse at 38% 22%, rgb(58 156 246 / 14%), transparent 74%), var(--paper);
    grid-template-columns: 54% minmax(0, 1fr);
  }
  @media (prefers-color-scheme: light) {
    #editor-loading { --accent: #00877f; }
  }
  #loading-tiles {
    position: absolute;
    inset: 0 auto 0 0;
    width: 53%;
    height: 100%;
    pointer-events: none;
  }
  #loading-identity {
    position: relative;
    grid-column: 2;
    justify-self: start;
    width: calc(100% - 24px);
    text-align: left;
    padding: 0;
  }
  #loading-mark { display: inline-block; width: 20px; height: 20px; vertical-align: middle; }
  #loading-mark rect { animation: none; }
  #loading-identity h1 {
    display: inline-block;
    vertical-align: middle;
    margin: 0 0 0 5px;
    color: var(--project);
    font-size: 15px;
    letter-spacing: -.025em;
  }
  #loading-project {
    margin: 12px 0 24px;
    color: var(--ink);
    text-align: left;
    font-size: clamp(20px, 5vw, 26px);
    font-weight: 650;
    letter-spacing: -.035em;
    line-height: 1.25;
  }
  #editor-loading:not(:has(#loading-tiles)) #loading-identity {
    grid-column: 1 / -1;
    justify-self: center;
    max-width: 230px;
  }
  #loading-reload { position: absolute; left: 0; margin-top: 10px; }
  #loading-status:has(+ ol) {
    position: absolute;
    clip-path: inset(50%);
    width: 1px;
    height: 1px;
    overflow: hidden;
  }
  #loading-stages {
    list-style: none;
    margin: 0;
    padding: 0;
    color: var(--muted);
  }
  #loading-stages li {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    line-height: 22px;
    font-weight: 500;
  }
  #loading-stages li + li { margin-top: 13px; }
  #loading-stages li::before {
    content: "";
    box-sizing: border-box;
    width: 10px;
    height: 10px;
    border-radius: 2px;
    border: 1.5px solid color-mix(in srgb, var(--muted) 65%, transparent);
  }
  #loading-stages li + li::after {
    content: "";
    position: absolute;
    left: 4px;
    bottom: calc(50% + 11px);
    width: 2px;
    height: 14px;
    background: repeating-linear-gradient(color-mix(in srgb, var(--muted) 45%, transparent) 0 2px, transparent 2px 6px);
  }
  #loading-status:not([data-stage]) + ol li:first-child,
  #loading-status[data-stage="workspace"] + ol li:nth-child(2) {
    color: var(--ink);
  }
  #loading-status:not([data-stage]) + ol li:first-child::before,
  #loading-status[data-stage="workspace"] + ol li:nth-child(2)::before {
    background: var(--accent);
    border-color: var(--accent);
    box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 13%, transparent);
  }
  #loading-status[data-stage="workspace"] + ol li:first-child::before {
    background: var(--accent);
    border-color: var(--accent);
    clip-path: polygon(0 50%, 15% 35%, 40% 60%, 85% 10%, 100% 25%, 40% 90%);
    border-radius: 0;
  }
  @media (prefers-reduced-motion: no-preference) {
    #loading-mark rect {
      transform-box: fill-box;
      transform-origin: center;
      animation: tile-hop 2.8s ease-in-out infinite;
    }
    #loading-stages li { transition: color .22s ease; }
    #loading-status:not([data-stage]) + ol li:first-child::before,
    #loading-status[data-stage="workspace"] + ol li:nth-child(2)::before {
      animation: tile-pulse 1.55s ease-in-out infinite;
    }
    #loading-status[data-stage="workspace"] + ol li:first-child::before {
      animation: tile-check .25s ease-out;
    }
    #loading-status[data-stage="workspace"] + ol li:nth-child(2)::after {
      background-image: linear-gradient(var(--accent), var(--accent)),
        repeating-linear-gradient(color-mix(in srgb, var(--muted) 45%, transparent) 0 2px, transparent 2px 6px);
      background-repeat: no-repeat;
      background-size: 100% 2px, 100% 100%;
      background-position: center -2px, center;
      animation: tile-relay .32s steps(3, end);
    }
  }
  @keyframes tile-hop {
    0%, 22%, 100% { transform: translateY(0); }
    10% { transform: translateY(-2px); }
  }
  @keyframes tile-pulse {
    0%, 100% { transform: scale(.9); }
    50% {
      transform: scale(1.08);
      box-shadow: 0 0 0 7px color-mix(in srgb, var(--accent) 5%, transparent);
    }
  }
  @keyframes tile-check {
    from { transform: scale(.55); }
    70% { transform: scale(1.2); }
  }
  @keyframes tile-relay {
    from { background-position: center top, center; }
    to { background-position: center calc(100% + 6px), center; }
  }
  @media (max-width: 430px) {
    #editor-loading { grid-template-columns: 43% minmax(0, 1fr); }
    #loading-tiles { width: 42%; }
    #loading-identity { width: calc(100% - 12px); }
  }
  @media (max-height: 255px) {
    #loading-project { margin: 5px 0 10px; font-size: 18px; }
    #loading-stages li + li { margin-top: 5px; }
    #loading-stages li + li::after { height: 8px; bottom: calc(50% + 9px); }
    #loading-reload { margin-top: 3px; padding: 3px 8px; }
  }
`;

const vertex = `#version 300 es
void main() {
  vec2 corner = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragment = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float time;
uniform float stage;
uniform bool running;
uniform bool sidebar;
out vec4 color;

float noiseAt(vec2 tile) {
  vec3 p = fract(tile.xyx * vec3(.1031, .1030, .0973));
  p += dot(p, p.yzx + 33.33);
  return fract((p.x + p.y) * p.z);
}

// Eight pixels per row, from the top of the hood to the boots.
const uint traveler[11] = uint[](
  0x00111100u, 0x01333310u, 0x13222221u, 0x12211111u,
  0x12114141u, 0x11211111u, 0x01555510u, 0x16233210u,
  0x01122110u, 0x00100100u, 0x00110110u
);
const vec3 ink[7] = vec3[](
  vec3(0.), vec3(.10,.13,.25), vec3(1.,.62,.09), vec3(1.,.87,.34),
  vec3(1.), vec3(.98,.20,.22), vec3(.63,.25,.13)
);

float cloud(vec2 p) {
  p.x = mod(p.x + 22., 44.) - 22.;
  float d = min(length(p - vec2(-3.,0.)) - 2.1, length(p - vec2(0.,1.)) - 3.4);
  return max(-p.y - 1.8, min(d, length(p - vec2(3.,.1)) - 2.4));
}

void main() {
  vec2 count = max(vec2(1.), round(size / min(size.x / 39., size.y / 45.)));
  vec2 grid = gl_FragCoord.xy / size * count;
  vec2 tile = floor(grid);
  vec2 local = fract(grid) - .5;
  vec2 uv = (tile + .5) / count;
  float seed = noiseAt(tile);
  float x = tile.x;
  float y = tile.y - floor(count.y * .20);
  vec3 scene = mix(vec3(.72,.94,1.), vec3(.13,.51,.97), smoothstep(.26,1.,uv.y));

  // Wind moves the cloud banks on a slower layer than the trail.
  float skyX = x + floor(time * 1.45);
  vec2 sky = vec2(skyX, tile.y - floor(count.y * .72));
  float clouds = min(cloud(sky - vec2(8.,3.)), cloud(sky - vec2(26.,-4.)) - 1.5);
  if (clouds < 0.) scene = clouds > -.9 ? vec3(.83,.93,1.) : vec3(1.);

  float ridge = 9. + 2.8 * sin(x * .22 + 1.) + 1.4 * sin(x * .48);
  if (y < ridge) scene = mix(vec3(.32,.76,.85), vec3(.52,.86,.93), y / 14.);
  if (y < 6. + 2.5 * sin(x * .28 - .5)) scene = vec3(.18,.69,.62);
  if (y < 2. + 2. * sin(x * .36 + .6) + seed) scene = vec3(.19,.56,.42);
  if (y == 1. && seed > .78) scene = vec3(1.,.87,.38);
  if (y == 0.) scene = vec3(.73,.93,.29);
  if (y < 0.) scene = vec3(.37,.74,.25);
  if (y < -1. - floor(seed * 2.)) scene = vec3(.48,.29,.27);
  if (y < -3.) scene = mix(vec3(.28,.19,.27), vec3(.59,.35,.28), seed * .75);

  if (sidebar) {
    // Let the hills recede into the same twilight blue as the navigation.
    vec3 dusk = mix(vec3(.14,.35,.55), vec3(.06,.13,.23), smoothstep(.18,.78,uv.y));
    if (y >= ridge) {
      scene = dusk;
      if (seed > .986) scene += vec3(.36,.48,.52);
    } else {
      scene = mix(dusk, scene * vec3(.42,.60,.78), .78);
    }
  }

  float runner = floor(mix(6., count.x - 11., stage));
  float distance = x - runner;
  if (y == 0. && abs(distance) < 4.) scene *= .68;
  int stride = running ? int(mod(floor(time * 9.), 4.)) : 0;
  int row = 11 - int(y);
  int col = int(distance) + 4;
  if (row == 6 && col >= -2 && col <= 0) scene = ink[5];
  if (row == 5 + int(mod(floor(time * 3.), 2.)) && col == -3) scene = ink[5];
  if (row >= 0 && row < 11 && col >= 0 && col < 8) {
    uint pixels = traveler[row];
    if (row == 4 && mod(time, 3.7) > 3.53) pixels = 0x12111111u;
    if (row == 10 && stride == 1) pixels = 0x01100011u;
    if (row == 10 && stride == 3) pixels = 0x00011000u;
    uint index = (pixels >> uint(4 * (7 - col))) & 15u;
    if (index != 0u) scene = ink[index];
  }

  float ripple = smoothstep(.25, 1., sin(time * 2.1 + uv.x * 6. - uv.y * 8. + seed));
  float lit = 1. - smoothstep(stage, stage + .13, uv.x);
  // Break the landscape into progressively smaller tiles near the timeline.
  float contour = .83 + .045 * sin(uv.y * 13.) + .09 * (seed - .5);

  float scatter = smoothstep(contour - .07, min(1., contour + .13), uv.x);
  if (sidebar) scatter = smoothstep(.45, .88, uv.y + .12 * (seed - .5));
  float radius = (.47 + .018 * ripple * lit) * (1. - scatter);
  vec2 edge = abs(local) - (radius - .09);
  float d = length(max(edge, 0.)) + min(max(edge.x, edge.y), 0.) - .09;
  float aa = .65 * count.y / size.y;
  float shape = 1. - smoothstep(-aa, aa, d);
  scene *= .96 + .07 * seed + .05 * local.y + .07 * lit * ripple;
  float grout = .78 * (1. - smoothstep(0., .32, scatter));
  float alpha = mix(grout, 1., shape) * (1. - scatter * scatter);
  if (sidebar) alpha *= 1. - smoothstep(.38, .83, uv.y);
  color = vec4(scene, alpha);
}`;

// Served with the existing same-origin script. The HTML remains usable without WebGL.
export const LOADING_TILES_SCRIPT = `
;(() => {
  const root = document.getElementById("editor-loading");
  const status = document.getElementById("loading-status");
  const stages = document.createElement("ol");
  stages.id = "loading-stages";
  stages.setAttribute("aria-hidden", "true");
  for (const label of ["Open project", "Prepare workspace", "Editor ready"]) {
    const item = document.createElement("li");
    item.textContent = label;
    stages.append(item);
  }
  status.after(stages);
  ${landscapeScript("loading")}
})();
`;

export function landscapeScript(surface: "loading" | "launcher"): string {
  return `
  const sidebar = ${surface === "launcher"};
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false, premultipliedAlpha: false });
  if (!gl) return;
  const program = gl.createProgram();
  if (!program) return;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, ${JSON.stringify(vertex)}],
    [gl.FRAGMENT_SHADER, ${JSON.stringify(fragment)}],
  ]) {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  canvas.id = sidebar ? "launcher-tiles" : "loading-tiles";
  canvas.setAttribute("aria-hidden", "true");
  if (sidebar) root.append(canvas);
  else root.prepend(canvas);
  gl.uniform1i(gl.getUniformLocation(program, "sidebar"), sidebar ? 1 : 0);
  const size = gl.getUniformLocation(program, "size");
  const time = gl.getUniformLocation(program, "time");
  const stage = gl.getUniformLocation(program, "stage");
  const running = gl.getUniformLocation(program, "running");
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let frame;
  let last = 0;
  let progress = 0;
  function draw(now) {
    if (sidebar) {
      gl.uniform1f(stage, .52);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return;
    }
    const target = status.dataset.stage === "workspace" ? .89 : .44;
    if (!reduced.matches) frame = requestAnimationFrame(draw);
    if (last && now - last < 1000 / 30) return;
    progress = reduced.matches ? target : Math.min(target, progress + Math.min(now - last, 70) / 1650);
    last = now;
    gl.uniform1f(time, reduced.matches ? 0 : now / 1000);
    gl.uniform1f(stage, progress);
    gl.uniform1i(running, progress < target ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  function refresh() {
    if (!canvas.isConnected) return;
    cancelAnimationFrame(frame);
    const scale = Math.min(devicePixelRatio, 2);
    canvas.width = Math.round(canvas.clientWidth * scale);
    canvas.height = Math.round(canvas.clientHeight * scale);
    if (!canvas.width || !canvas.height) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(size, canvas.width, canvas.height);
    last = 0;
    draw(performance.now());
  }
  new ResizeObserver(refresh).observe(canvas);
  if (!sidebar) {
    new MutationObserver(() => {
      if (reduced.matches) refresh();
    }).observe(status, { attributeFilter: ["data-stage"] });
    reduced.addEventListener("change", refresh);
  }
  canvas.addEventListener("webglcontextlost", () => {
    cancelAnimationFrame(frame);
    canvas.remove();
  });
`;
}

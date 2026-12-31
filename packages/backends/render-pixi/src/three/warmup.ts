import {
  Mesh,
  Line,
  Points,
  Sprite,
  type Object3D,
  type Camera,
  type Scene,
  type WebGLRenderer,
} from "three";
import { glCompiler } from "../gpuCaps";
import { yieldWarmupTask } from "../warmupTask";

/** The owner rebinds the scratch target and restores shared renderer state for every slice. */
export async function warmupGL(
  renderer: WebGLRenderer,
  scene: Scene,
  camera: Camera,
  current: () => boolean,
  submit: (compile: () => void) => void,
  budgetMs = 4,
) {
  const gl = renderer.getContext();
  const parallel = glCompiler(gl);
  if (parallel) {
    submit(() => renderer.compile(scene, camera));
    // Three r188 compileAsync polls by timer and cannot cancel a poll after context loss.
    // Use the public program list and yield to a host task between readiness checks.
    while (current() && !gl.isContextLost()) {
      const pending = renderer.info.programs?.some(
        ({ program }) =>
          !gl.getProgramParameter(program as WebGLProgram, parallel.COMPLETION_STATUS_KHR),
      );
      if (!pending) return;
      await yieldWarmupTask();
    }
    return;
  }

  // Compile borrowed objects against the full scene's lighting, without reparenting its meshes.
  const roots: Object3D[] = [];
  function collect(node: Object3D) {
    if (
      node instanceof Mesh ||
      node instanceof Line ||
      node instanceof Points ||
      node instanceof Sprite
    ) {
      // Three compiles the entire subtree, including renderable descendants.
      roots.push(node);
      return;
    }
    for (const child of node.children) collect(child);
  }
  collect(scene);
  if (!roots.length) {
    submit(() => renderer.compile(scene, camera));
    return;
  }
  let next = 0;
  while (current() && !gl.isContextLost()) {
    const start = performance.now();
    submit(() => {
      do {
        renderer.compile(roots[next++]!, camera, scene);
      } while (next < roots.length && performance.now() - start < budgetMs);
    });
    if (next === roots.length) return;
    await yieldWarmupTask();
  }
}

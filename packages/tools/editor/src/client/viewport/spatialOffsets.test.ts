import { expect, test } from "bun:test";
import { EditSession, type CommandCall } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Model3D, sampleDrawable3D } from "@takten/graphics3d";
import type { PixiRender } from "@takten/render-pixi";
import {
  ComponentRegistry,
  compileScene,
  decodeDocument,
  resolveDocument,
  spawnScene,
} from "@takten/scene";
import { currentTransform3D, Transform3D, transform3D } from "@takten/transform";
import { Scene, Vector3 } from "three";
import type { TransformControls } from "three/addons/controls/TransformControls.js";

import { installTestDom } from "../../ui/testDomHarness";
import type { EditView } from "./editView";
import { SpatialView, type SpatialPlace } from "./spatialView";
import type { ViewportOffsets3D } from "./types";

const file = "slope.scene";
const author = "user:author";

function openViewport(place?: SpatialPlace) {
  const registry = new ComponentRegistry().register(Transform3D);
  const scene = decodeDocument(
    {
      entities: {
        base: { Transform3D: { y: 0.5, qy: Math.SQRT1_2, qw: Math.SQRT1_2, scaleZ: 2 } },
        box: { parent: "base", Transform3D: { y: 0.125 } },
      },
    },
    file,
    registry,
  );
  const session = new EditSession({ registry, documents: new Map([[file, scene]]) });
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transform3D())
      .component(Model3D)
      .includePresentationComponentsInPreview(),
  );
  const { world } = app;
  const empty = world.snapshot();
  function spawn() {
    world.restore(empty);
    const options = {
      registry,
      documents: session.documents,
      mergedPreview: true,
      resolveAsset: () => 0,
    };
    const { entities } = spawnScene(world, compileScene(file, options));
    const resolved = resolveDocument(session.documents, registry, file);
    return { entities, resolved };
  }
  let current = spawn();
  const box = () => current.entities.get("box")!;
  const display = () => sampleDrawable3D(world, box(), 1)!;
  const local = () => world.get(box(), Transform3D);
  const provider = {
    owner: "slope",
    apply: (({ offset }) => {
      offset("base", 0, 1 + currentTransform3D(world, box()).m03 / 2, 0);
    }) satisfies ViewportOffsets3D,
  };
  const extensions: { offsets3D?: { owner: string; apply: ViewportOffsets3D } } = {};
  const errors: Error[] = [];
  let pending: Promise<void> | undefined;
  let overlay: (scene: Scene) => () => void;
  const render = {
    size: { width: 640, height: 360 },
    views: [],
    setSpatialOverlay(draw: typeof overlay) {
      overlay = draw;
    },
    setViews() {},
  } as unknown as PixiRender;
  const view = {
    app,
    get spatial() {
      return spatial;
    },
    entity: (id: string) => current.entities.get(id),
    shapes: { isEligible: (id: string) => id === "box", isVisible: () => true },
    cancelGesture() {
      spatial.cancel();
    },
    editor: {
      registry,
      get document() {
        return { kind: "ok", resolved: current.resolved };
      },
      get view() {
        return { state: { current: view } };
      },
      ui: { state: { file, selection: ["box"] } },
      viewport: { state: { tool: "move" } },
      running: { state: { resolved: null } },
      extensions: { state: extensions },
      connection: {
        get state() {
          return { documents: session.documents, status: { revision: session.history.length } };
        },
        request: async () => ({ revision: String(session.history.length) }),
      },
      lockOf: () => null,
      attempt(work: Promise<void>) {
        pending = work;
      },
      report(error: Error) {
        errors.push(error);
      },
      async sendAll(_label: string, commands: readonly CommandCall[], expected: string) {
        expect(expected).toBe(String(session.history.length));
        session.runBatch(commands, author);
      },
    },
  } as unknown as EditView;
  const dom = installTestDom();
  const spatial = new SpatialView(
    view,
    render,
    document.createElement("div"),
    () => {},
    undefined,
    place,
  );
  const first = spatial.open(file, "3d");
  function draw() {
    spatial.syncGesture(current.resolved, current.entities);
    spatial.setView();
    const rendered = new Scene();
    const remove = overlay(rendered);
    rendered.updateMatrixWorld(true);
    const root = rendered.getObjectByProperty("isTransformControlsRoot", true) as ReturnType<
      TransformControls["getHelper"]
    >;
    remove();
    return root.controls;
  }
  return {
    first,
    session,
    provider,
    extensions,
    errors,
    spatial,
    display,
    local,
    draw,
    rebuild() {
      current = spawn();
    },
    commit: () => pending,
    dispose() {
      spatial.dispose();
      dom.cleanup();
    },
  };
}

test.each(["authored", "grounded"])(
  "%s handles follow the display and commit only local displacement",
  async (mode) => {
    const view = openViewport();
    const { display, local, draw, session, spatial } = view;
    const height = (x: number) => (mode === "grounded" ? 1.625 + x / 2 : 0.625);
    try {
      if (mode === "grounded") view.extensions.offsets3D = view.provider;
      const control = draw();
      expect(control.object.position.y).toBe(height(0));
      const pointer = (x: number, button: number) => {
        const point = new Vector3(x, height(0), 0).project(control.camera);
        return { x: point.x, y: point.y, button } as PointerEvent;
      };
      function drag() {
        control.axis = "XZ";
        control.pointerDown(pointer(0, 0));
        for (const x of [0.5, 1, 1, 1]) {
          control.pointerMove(pointer(x, -1));
          draw();
          expect(local().z).toBeCloseTo(x / 2, 9);
          expect(local().y).toBeCloseTo(0.125, 9);
          expect(display().m13).toBeCloseTo(height(x), 9);
          expect(control.object.position.y).toBeCloseTo(display().m13, 9);
        }
      }
      drag();
      expect(spatial.cancel()).toBeTrue();
      draw();
      expect(display().m13).toBe(height(0));
      expect(session.history).toHaveLength(0);
      drag();
      control.pointerUp(null);
      await view.commit();
      expect(session.history).toHaveLength(1);
      for (const state of ["commit", "undo", "redo"] as const) {
        if (state !== "commit") session[state](author);
        view.rebuild();
        draw();
        expect(local().y).toBe(0.125);
        expect(local().z).toBeCloseTo(state === "undo" ? 0 : 0.5, 9);
        expect(display().m13).toBeCloseTo(height(state === "undo" ? 0 : 1), 9);
      }
      expect(view.errors).toEqual([]);
    } finally {
      view.dispose();
    }
  },
);

test("unregistered, failing and unloaded policies leave the ordinary edit viewport usable", () => {
  const view = openViewport();
  const { display, draw, extensions, provider, spatial } = view;
  try {
    const control = draw();
    const pick = (y: number) => {
      const ndc = new Vector3(0, y, 0).project(control.camera);
      return spatial.handleAt((ndc.x + 1) * 320, (1 - ndc.y) * 180);
    };
    expect(control.object.position.y).toBe(0.625);
    expect(pick(0.625)).toBe("box");
    extensions.offsets3D = provider;
    expect(draw().object.position.y).toBe(1.625);
    expect(pick(0.625)).toBeUndefined();
    expect(pick(1.625)).toBe("box");
    const collecting: number[] = [];
    let late: Parameters<ViewportOffsets3D>[0]["offset"];
    extensions.offsets3D = {
      owner: "broken",
      apply({ offset }) {
        late = offset;
        offset("box", 0, 3, 0);
        collecting.push(display().m13);
        offset("missing", 0, 4, 0);
      },
    };
    for (let i = 0; i < 2; i++) expect(draw().object.position.y).toBe(0.625);
    expect(collecting).toEqual([0.625, 0.625]);
    expect(view.errors).toHaveLength(1);
    expect(view.errors[0]!.message).toMatch(/broken.*slope.scene.*missing/);
    extensions.offsets3D = provider;
    expect(draw().object.position.y).toBe(1.625);
    expect(() => late("box", 0, 9, 0)).toThrow(/synchronous/);
    expect(display().m13).toBe(1.625);
    extensions.offsets3D = { owner: "empty", apply() {} };
    expect(draw().object.position.y).toBe(0.625);
    extensions.offsets3D = provider;
    draw();
    delete extensions.offsets3D;
    expect(draw().object.position.y).toBe(0.625);
    expect(display().m13).toBe(0.625);
    expect(pick(0.625)).toBe("box");
  } finally {
    view.dispose();
  }
});

test("an in-flight drag cannot restore its starting pose over a replacement document", () => {
  const view = openViewport();
  try {
    view.extensions.offsets3D = view.provider;
    const control = view.draw();
    control.axis = "Y";
    control.pointerDown({ x: 0, y: 0, button: 0 } as PointerEvent);
    control.pointerMove({ x: 0, y: 0.1, button: -1 } as PointerEvent);
    expect(view.local().y).not.toBe(0.125);
    view.session.run(
      "component.set",
      { file, entity: "box", component: "Transform3D", fields: { y: 1.5 } },
      author,
    );
    view.rebuild();
    view.draw();
    expect(control.dragging).toBeFalse();
    expect(view.local().y).toBe(1.5);
    expect(view.display().m13).toBe(3);
    expect(view.session.history).toHaveLength(1);
  } finally {
    view.dispose();
  }
});

test("the inspection camera follows the debug selector without editing the scene", () => {
  const view = openViewport();
  try {
    view.draw();
    expect(view.spatial.cameraView?.debugView).toBe("none");
    for (const debugView of ["normal", "ssr", "none"] as const) {
      view.spatial.settings.set({ debugView });
      view.draw();
      expect(view.spatial.cameraView?.debugView).toBe(debugView);
    }
    expect(view.session.history).toHaveLength(0);
  } finally {
    view.dispose();
  }
});

test("reopening the same document keeps the inspection pose until the author reframes", () => {
  const before = openViewport();
  const saved = (() => {
    try {
      expect(before.first).toBeTrue();
      before.spatial.switchProjection();
      before.spatial.frame(["box"]);
      before.draw();
      const view = before.spatial.cameraView!;
      return { view, place: before.spatial.remember(file) };
    } finally {
      before.dispose();
    }
  })();
  const after = openViewport(saved.place);
  try {
    expect(after.first).toBeFalse();
    after.draw();
    expect(after.spatial.cameraView?.pose).toEqual(saved.view.pose);
    expect(after.spatial.cameraView?.projection).toEqual(saved.view.projection);
    after.spatial.frame([]);
    after.draw();
    expect(after.spatial.cameraView?.pose).not.toEqual(saved.view.pose);
    after.spatial.remember(file);
    expect(after.spatial.open("other.scene", "3d")).toBeTrue();
    after.draw();
    expect(after.spatial.cameraView?.projection.kind).toBe("perspective");
  } finally {
    after.dispose();
  }
});

test("leaving a missing camera shows offsets on the first inspection frame", () => {
  const view = openViewport();
  try {
    view.extensions.offsets3D = view.provider;
    view.spatial.setMode("camera");
    view.draw();
    expect(view.spatial.settings.state.mode).toBe("3d");
    expect(view.display().m13).toBe(1.625);
  } finally {
    view.dispose();
  }
});

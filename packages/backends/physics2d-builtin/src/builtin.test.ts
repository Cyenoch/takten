import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Collider2D, RigidBody2D, Velocity2D, circle, physics2dPlugin } from "@takten/physics2d";
import { runPhysics2dContractTests } from "@takten/physics2d/testing";
import { addTransform, transformPlugin } from "@takten/transform";

import { builtinPhysics2d } from "./index";

runPhysics2dContractTests(() => builtinPhysics2d());

test("more contacts than maxContacts is an error that names the option, not a silently dropped contact", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 16, rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(physics2dPlugin({ backend: builtinPhysics2d({ maxContacts: 2 }) })),
  );
  for (let i = 0; i < 3; i++) {
    const e = app.world.spawn();
    addTransform(app.world, e, { x: i });
    app.world.add(e, Collider2D, circle(10));
    app.world.add(e, RigidBody2D);
    app.world.add(e, Velocity2D);
  }
  expect(() => app.step()).toThrow("maxContacts");
});

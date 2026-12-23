import type { App } from "@takten/core";
import { PhysicsTransition3D, type PhysicsEvent3D } from "@takten/physics3d";

export function recordContacts(
  app: App,
  emit: (line: string, event: Readonly<PhysicsEvent3D>) => void,
) {
  return app.onStepEvent(PhysicsTransition3D, (event) => {
    const { kind, ...pair } = event;
    emit(JSON.stringify([app.stepIndex, kind, pair]), event);
  });
}

export function observeContacts(app: App) {
  const events: string[] = [];
  recordContacts(app, (line) => events.push(line));
  return events;
}

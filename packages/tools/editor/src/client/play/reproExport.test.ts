import { defineComponent, defineRawResource, f32, shortString } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  provideScenes,
  sceneEntity,
  scenesPlugin,
} from "@takten/scene";
import { ReplayPlayer } from "@takten/replay";
import { Transform2D, transformPlugin } from "@takten/transform";
import { describe, expect, test } from "bun:test";

import { createLiveDevGuard } from "./liveDevGuard";
import {
  buildTaktenRepro,
  decodeTaktenReproRecording,
  DEFAULT_MAX_REPRO_BYTES,
  parseTaktenRepro,
  redactReproValue,
  serializeTaktenRepro,
} from "./reproExport";
import { Timeline, type Write } from "./timeline";

const Input = defineRawResource("ReproInput", 2);
const Mover = defineComponent("Mover", { speed: f32(3) });

const AuthToken = defineComponent("AuthToken", { value: shortString(128, ""), expiresAt: f32(0) });
const SecretConfig = defineComponent("SecretConfig", { endpoint: shortString(128, "") });

function createReproHarness() {
  const registry = new ComponentRegistry()
    .register(Transform2D)
    .register(Mover)
    .register(AuthToken)
    .register(SecretConfig);
  const doc = parseDocument(
    JSON.stringify({
      entities: {
        hero: { Transform2D: { x: 1, y: 2 }, Mover: { speed: 3 } },
      },
    }),
    "scenes/main.scene",
    registry,
  );
  const documents = new Map([["scenes/main.scene", doc]]);
  const builtScene = buildScene("scenes/main.scene", { documents, registry });
  const timeline = new Timeline({
    inputs: [Input],
    contentHash: "content-hash-1",
    codeHash: "code-hash-1",
    registry,
    resolveAsset: () => 0,
  });

  const builder = createApp({ seed: 99, stepRate: 60, deterministic: true, rollback: true })
    .use(scenesPlugin)
    .use(transformPlugin)
    .component(Mover)
    .component(AuthToken)
    .component(SecretConfig)
    .resource(Input)
    .beforeStep("input.sample", ({ world }) => {
      return ({ stepIndex }) => {
        const bytes = world.rawResource(Input);
        bytes[0] = stepIndex & 0xff;
        bytes[1] = 1;
      };
    })
    .system("update", "move", ({ world }) => () => {
      const dx = world.readRawResource(Input)[0] ?? 0;
      world.query(Mover, Transform2D).each((eid) => {
        const { speed } = world.get(eid, Mover);
        const { x } = world.get(eid, Transform2D);
        world.setField(eid, Transform2D, "x", x + speed + dx);
      });
    });
  for (const p of timeline.plugins) builder.use(p);

  const app = buildTestApp(builder);
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  enterScene(app.world, "scenes/main.scene");
  app.world.flush();
  timeline.begin(app);

  return { app, timeline, hero: sceneEntity(app.world, "hero")! };
}

describe("Deliverable 5: Deterministic redacted .takten-repro export", () => {
  test("exports deterministic Effect Schema validated .takten-repro JSON with seed, masterInputs, initialScenePatch, stepOverrides, env, and diagnostics", () => {
    const { app, timeline, hero } = createReproHarness();
    for (let i = 0; i < 12; i++) timeline.next();

    timeline.seek(5);
    timeline.write(
      [
        {
          entity: hero,
          component: Mover,
          field: "speed",
          value: 9,
          scope: { kind: "retroactive-initial" },
        } as unknown as Write,
      ],
      { paused: true },
    );
    timeline.write(
      [
        {
          entity: hero,
          component: Transform2D,
          field: "y",
          value: 42,
          scope: { kind: "step-override", step: 5 },
        } as unknown as Write,
      ],
      { paused: true },
    );

    const guard = createLiveDevGuard({
      initialState: { mode: "sandbox", rpcBackend: "inproc-fullstack" },
      currentStep: () => timeline.step,
      currentEpoch: () => app.timelineEpoch,
    });

    const bundle1 = buildTaktenRepro({
      app,
      timeline,
      sceneFile: "scenes/main.scene",
      runEnv: guard.getState(),
      multiplayerMode: "solo",
      networkCalls: guard.records(),
      logs: [{ level: "info", step: 5, category: "game", message: "checkpoint reached" }],
    });
    const json1 = serializeTaktenRepro(bundle1);
    const json2 = serializeTaktenRepro(
      buildTaktenRepro({
        app,
        timeline,
        sceneFile: "scenes/main.scene",
        runEnv: guard.getState(),
        multiplayerMode: "solo",
        networkCalls: guard.records(),
        logs: [{ level: "info", step: 5, category: "game", message: "checkpoint reached" }],
      }),
    );

    // Strictly deterministic output.
    expect(json1).toBe(json2);

    // Bidirectional Effect Schema decode validation.
    const decoded = parseTaktenRepro(json1);
    expect(decoded.formatVersion).toBe(2);
    expect(decoded.kind).toBe("takten-repro");
    expect(decoded.seed).toBe(99);
    expect(decoded.sceneFile).toBe("scenes/main.scene");
    expect(decoded.masterInputs.stepCount).toBe(12);
    expect(decoded.masterInputs.truncated).toBe(false);
    expect(decodeTaktenReproRecording(decoded).steps).toHaveLength(12);
    expect(decoded.initialScenePatch.fieldEdits).toEqual([
      expect.objectContaining({ entity: "hero", component: "Mover", field: "speed", value: 9 }),
    ]);
    expect(decoded.stepOverrides).toEqual([
      expect.objectContaining({
        step: 5,
        entity: "hero",
        component: "Transform2D",
        field: "y",
        value: 42,
      }),
    ]);

    // Rejects invalid schema / unsupported version.
    expect(() => parseTaktenRepro('{"formatVersion":99,"kind":"takten-repro"}')).toThrow();
  });

  test("security red line: strips Authorization/Bearer tokens, authToken, WS subprotocols, cookies, and local host paths", () => {
    const { app, timeline } = createReproHarness();
    for (let i = 0; i < 4; i++) timeline.next();

    const secretBearer = "Bearer super-secret-jwt-token-xyz";
    const secretAuthToken = "auth_secret_987654321";
    const secretWsSubprotocol = "token.ws-secret-subprotocol-555";
    const secretCookie = "takten_sid=cookie-secret-abc; HttpOnly";
    const secretMacPath = "/Users/alice/Private/keys/prod.pem";
    const secretWinPath = "C:\\Users\\bob\\AppData\\Local\\secret.json";

    const guard = createLiveDevGuard({
      initialState: { mode: "live-dev", sync: "live-attached" },
      currentStep: () => timeline.step,
      currentEpoch: () => app.timelineEpoch,
    });
    guard.recordCall({
      channel: "HttpApi",
      tag: `POST https://api.example.com/login?authToken=${secretAuthToken}`,
      method: "POST",
      payload: {
        headers: {
          Authorization: secretBearer,
          Cookie: secretCookie,
          "Sec-WebSocket-Protocol": `takten-sandbox-rpc, ${secretWsSubprotocol}`,
        },
        authToken: secretAuthToken,
        privateKeyPath: secretMacPath,
      },
      response: { token: "resp-token-leak", homeDir: secretWinPath },
      ok: false,
      dryRun: false,
      durationMs: 12,
      errorTag: "AuthFailed",
      errorMessage: `Failed reading ${secretMacPath} with ${secretBearer} and ${secretWsSubprotocol}`,
    });

    const leakyFaultError = new Error(
      `Crash at ${secretMacPath} (${secretWinPath}) Authorization: ${secretBearer} cookie=${secretCookie}`,
    );
    leakyFaultError.stack = `Error: boom\n    at load (${secretMacPath}:12:4)\n    at run (${secretWinPath}:8:1)`;

    const bundle = buildTaktenRepro({
      app,
      timeline,
      sceneFile: "scenes/main.scene",
      runEnv: guard.getState(),
      multiplayerMode: "remote-room-replay",
      networkCalls: guard.records(),
      fault: { step: 5, restoredStep: 4, error: leakyFaultError },
      logs: [
        {
          level: "error",
          step: 4,
          category: "net",
          message: `WS failed Authorization: ${secretBearer} subprotocol ${secretWsSubprotocol} authToken=${secretAuthToken} Cookie: ${secretCookie} path=${secretMacPath}`,
        },
      ],
    });

    const json = serializeTaktenRepro(bundle);
    expect(json).not.toContain("super-secret-jwt-token-xyz");
    expect(json).not.toContain(secretAuthToken);
    expect(json).not.toContain("ws-secret-subprotocol-555");
    expect(json).not.toContain("cookie-secret-abc");
    expect(json).not.toContain("/Users/alice");
    expect(json).not.toContain("C:\\Users\\bob");
    expect(json).not.toContain("resp-token-leak");
    // Relative project scene paths must remain intact!
    expect(json).toContain("scenes/main.scene");

    // Also verify redactReproValue directly on nested WS protocols / cookies.
    const cleaned = redactReproValue({
      authToken: "secret",
      protocols: ["takten-sandbox-rpc", "token.abc123"],
      cookie: "sid=123",
    }) as Record<string, unknown>;
    expect(cleaned.authToken).toBe("[redacted]");
    expect(cleaned.cookie).toBe("[redacted]");
    expect(JSON.stringify(cleaned.protocols)).not.toContain("abc123");
  });

  test("bounds artifact byte size strictly under maxBytes when logs/steps/network calls exceed limits", () => {
    const { app, timeline } = createReproHarness();
    for (let i = 0; i < 100; i++) timeline.next();

    const manyLogs = Array.from({ length: 500 }, (_, i) => ({
      level: "info",
      step: i,
      category: "spam",
      message: `entry-${i}-${"x".repeat(400)}`,
    }));

    const bundle = buildTaktenRepro({
      app,
      timeline,
      sceneFile: "scenes/main.scene",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      multiplayerMode: "2p-rollback",
      logs: manyLogs,
      maxBytes: 32 * 1024,
    });

    const json = serializeTaktenRepro(bundle);
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(32 * 1024);
    expect(DEFAULT_MAX_REPRO_BYTES).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(bundle.diagnostics.truncated).toBe(true);
    expect(() => parseTaktenRepro(json)).not.toThrow();
  });

  test("MF-1: strips WS ticket subprotocols/queries, URL credentials, JSON-stringified secrets, extra headers/queries, Windows/POSIX temp paths, DAG shared refs, __proto__, throwing getters, and sensitive component names without Schema crash", () => {
    const { app, timeline } = createReproHarness();
    for (let i = 0; i < 3; i++) timeline.next();

    // Create an initial entity whose component name matches isSensitiveKey (AuthToken / SecretConfig).
    timeline.createInitialEntity(
      {
        file: "scenes/main.scene",
        entity: "secretHolder",
        components: {
          Transform2D: { x: 1, y: 2 },
          AuthToken: { value: "raw-component-secret-999", expiresAt: 12345 },
          SecretConfig: { endpoint: "wss://admin:s3cr3t@relay.example.com/room?ticket=qs-tkt-1" },
        },
      },
      { paused: true },
    );

    const jsonStringPayload = JSON.stringify({
      authorization: "Bearer json-bearer-leak-111",
      authToken: "json-auth-leak-222",
      password: "json-password-leak-333",
      apiKey: "sk_live_json_444",
      ticket: "json-ticket-leak-555",
      sig: "json-sig-leak-666",
    });

    const sharedNode = { id: 7, label: "shared-node" };
    const cyclicNode: Record<string, unknown> = { name: "cycle-root" };
    cyclicNode.self = cyclicNode;
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<
      string,
      unknown
    >;
    const throwingGetterObj = {
      ok: "yes",
      get boom(): string {
        throw new Error("getter exploded");
      },
    };

    const sanitizedValue = redactReproValue({
      dagPair: [sharedNode, sharedNode],
      cycle: cyclicNode,
      protoPayload,
      throwingGetterObj,
      ticket: "top-level-ticket-val",
      bearer: "top-level-bearer-val",
      jwt: "top-level-jwt-val",
      "x-api-key": "top-x-api-key",
      "x-auth-token": "top-x-auth-token",
    }) as Record<string, unknown>;

    // DAG shared object must NOT be mislabeled [circular], whereas real cycles ARE.
    expect(sanitizedValue.dagPair).toEqual([sharedNode, sharedNode]);
    expect((sanitizedValue.cycle as Record<string, unknown>).self).toBe("[circular]");
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect((sanitizedValue.throwingGetterObj as Record<string, unknown>).ok).toBe("yes");
    expect(sanitizedValue.ticket).toBe("[redacted]");
    expect(sanitizedValue.bearer).toBe("[redacted]");
    expect(sanitizedValue.jwt).toBe("[redacted]");
    expect(sanitizedValue["x-api-key"]).toBe("[redacted]");
    expect(sanitizedValue["x-auth-token"]).toBe("[redacted]");

    const leakyMessage = [
      "proto=ticket.ws-ticket-secret-001",
      "proto2=takten.auth.ws-takten-auth-002",
      "proto3=bearer.ws-bearer-secret-003",
      "url=wss://admin:s3cr3t@relay.example.com/room?ticket=q-ticket-004&key=q-key-005&api-key=q-apikey-006&sig=q-sig-007&signature=q-signature-008&jwt=q-jwt-009",
      "X-Api-Key: hdr-api-key-010",
      "X-Auth-Token: hdr-auth-token-011",
      `json=${jsonStringPayload}`,
      "winFwd=C:/Users/alice/AppData/secret.json",
      "fileWin=file:///C:/Users/alice/project/key.pem",
      "tmpPosix=/tmp/takten-dev-123/secret.db",
      "varFolders=/var/folders/xx/abc/T/token.txt",
      "rootHome=/root/.ssh/id_ed25519",
    ].join(" | ");

    const bundle = buildTaktenRepro({
      app,
      timeline,
      sceneFile: "scenes/main.scene",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      logs: [{ level: "error", step: 1, category: "net", message: leakyMessage }],
    });

    const json = serializeTaktenRepro(bundle);
    expect(() => parseTaktenRepro(json)).not.toThrow();

    for (const secret of [
      "raw-component-secret-999",
      "ws-ticket-secret-001",
      "ws-takten-auth-002",
      "ws-bearer-secret-003",
      "s3cr3t",
      "q-ticket-004",
      "q-key-005",
      "q-apikey-006",
      "q-sig-007",
      "q-signature-008",
      "q-jwt-009",
      "hdr-api-key-010",
      "hdr-auth-token-011",
      "json-bearer-leak-111",
      "json-auth-leak-222",
      "json-password-leak-333",
      "sk_live_json_444",
      "json-ticket-leak-555",
      "json-sig-leak-666",
      "C:/Users/alice",
      "/tmp/takten-dev-123",
      "/var/folders/xx",
      "/root/.ssh",
    ]) {
      expect(json).not.toContain(secret);
    }
    expect(json).not.toContain("wss://admin:");
    expect(bundle.evidence.gaps).toContainEqual({
      step: 0,
      reason: "protected initial entity omitted",
    });
  });

  test("C-02: compact binary+delta encoding keeps minutes of gameplay under 1 MiB, round-trips through the shared reader, and includes starting snapshot if truncated", () => {
    // 1. Round-trip clean unedited run through buildTaktenRepro -> shared reader -> ReplayPlayer.
    const h = createReproHarness();
    for (let i = 0; i < 60; i++) h.timeline.next();
    const expectedHash = h.app.world.stateHash();

    const bundle = buildTaktenRepro({
      app: h.app,
      timeline: h.timeline,
      sceneFile: "scenes/main.scene",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
    });
    const jsonText = serializeTaktenRepro(bundle);
    const cliRecording = decodeTaktenReproRecording(parseTaktenRepro(jsonText));
    expect(cliRecording.steps).toHaveLength(60);

    // Replay into a fresh App with matching world/scene setup -> exact same stateHash.
    const fresh = createReproHarness();
    expect(
      new ReplayPlayer(fresh.app, cliRecording, {
        inputs: [Input],
        contentHash: "content-hash-1",
        codeHash: "code-hash-1",
      }).run(),
    ).toBeNull();
    expect(fresh.app.world.stateHash()).toBe(expectedHash);

    // 2. Minutes of 60Hz gameplay with changing input stay compact and well under 1 MiB.
    for (let i = 60; i < 10_800; i++) h.timeline.next();
    const longBundle = buildTaktenRepro({
      app: h.app,
      timeline: h.timeline,
      sceneFile: "scenes/main.scene",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
    });
    const longJson = serializeTaktenRepro(longBundle);
    expect(longBundle.masterInputs.stepCount).toBe(10_800);
    expect(longBundle.masterInputs.truncated).toBe(false);
    expect(Buffer.byteLength(longJson, "utf8")).toBeLessThan(256 * 1024);

    // 3. Forced truncation preserves a packed starting snapshot at the trimmed firstStep so the retained recording remains valid.
    const truncatedBundle = buildTaktenRepro({
      app: h.app,
      timeline: h.timeline,
      sceneFile: "scenes/main.scene",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      maxBytes: 16 * 1024,
    });
    expect(truncatedBundle.masterInputs.truncated).toBe(true);
    expect(truncatedBundle.firstStep).toBeGreaterThan(0);
    const truncatedRec = decodeTaktenReproRecording(
      parseTaktenRepro(serializeTaktenRepro(truncatedBundle)),
    );
    expect(truncatedRec.firstStep).toBe(truncatedBundle.firstStep);
    expect(truncatedRec.state).not.toBeNull();
    expect(truncatedRec.steps.length).toBeGreaterThan(0);

    // 4. Sparse-checkpoint bisect when snapshotAtOrBefore(targetStart) aligns back to firstStep
    //    while a late checkpoint exists at step 10_000: must bisect forward instead of breaking early.
    const snap0 = h.timeline.snapshotAtOrBefore(0)!;
    const snap10k = h.timeline.snapshotAtOrBefore(10_000)!;
    expect(snap10k.step).toBeGreaterThan(5400);
    const sparseTimeline = Object.create(h.timeline) as Timeline;
    sparseTimeline.snapshotAtOrBefore = (targetStep: number) =>
      targetStep >= snap10k.step ? snap10k : snap0;

    const sparseMaxBytes = 24 * 1024;
    const sparseTight = buildTaktenRepro({
      app: h.app,
      timeline: sparseTimeline,
      sceneFile: "scenes/main.scene",
      runEnv: { mode: "sandbox", rpcBackend: "schema-mock" },
      maxBytes: sparseMaxBytes,
    });
    const sparseJson = serializeTaktenRepro(sparseTight);
    expect(sparseTight.masterInputs.truncated).toBe(true);
    expect(sparseTight.firstStep).toBe(snap10k.step);
    expect(sparseTight.firstStep + (sparseTight.masterInputs.stepCount ?? 0)).toBe(
      sparseTight.endStep,
    );
    expect(Buffer.byteLength(sparseJson, "utf8")).toBeLessThanOrEqual(sparseMaxBytes);
  });
});

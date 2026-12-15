import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { Config, Effect, Layer, Redacted } from "effect";

import { loadProject } from "../project";
import { dockerExec } from "./docker";
import { DevServicesLive } from "./index";
import {
  servicesConfigLayer,
  servicesDown,
  servicesReset,
  servicesStatus,
  servicesUp,
} from "./manager";
import { signS3Request } from "./probes";
import type { InspectedContainer } from "./security";

const RUN_DOCKER_INTEGRATION = process.env.TAKTEN_DOCKER_INTEGRATION === "1";

const liveLayer = DevServicesLive.pipe(Layer.provideMerge(BunServices.layer));

async function createTempProject(
  prefix: string,
  services: Record<string, unknown>,
): Promise<{ readonly dir: string; readonly approvalFile: string }> {
  const dir = await mkdtemp(join(tmpdir(), `takten-rustfs-int-${prefix}-`));
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "src/main.ts"), "export {};\n", "utf8");
  await writeFile(
    join(dir, "takten.json"),
    `${JSON.stringify({ name: "rustfs-int-game", services }, null, 2)}\n`,
    "utf8",
  );
  const approvalDir = await mkdtemp(join(tmpdir(), `takten-rustfs-approval-${prefix}-`));
  return { dir, approvalFile: join(approvalDir, "approvals.json") };
}

describe.skipIf(!RUN_DOCKER_INTEGRATION)("Docker RustFS integration gate", () => {
  test("starts non-root cap-drop=ALL RustFS with buckets: [], verifies three-stage probe, bucket persistence across down/up, and reset --volume", async () => {
    const { dir, approvalFile } = await createTempProject("lifecycle", {
      rustfs: { version: "1.0.4", buckets: [] },
    });
    const approvalDir = join(approvalFile, "..");

    let project = await loadProject(dir);
    try {
      // 1) Start RustFS with buckets: [] (stages: /health -> /health/ready -> SigV4 ListBuckets)
      const upEmpty = await Effect.runPromise(
        servicesUp(project, {
          approve: true,
          approvalFile,
          probeTimeoutMs: 60_000,
        }).pipe(Effect.provide(liveLayer)),
      );
      expect(upEmpty.configured).toBe(true);
      expect(upEmpty.services).toHaveLength(1);
      const rustfsSummary = upEmpty.services[0]!;
      expect(rustfsSummary.name).toBe("rustfs");
      expect(rustfsSummary.kind).toBe("rustfs");
      expect(rustfsSummary.image).toBe("rustfs/rustfs:1.0.4");
      expect(rustfsSummary.ports.api).toBeGreaterThanOrEqual(20_000);
      expect(rustfsSummary.ports.console).toBeGreaterThanOrEqual(20_000);
      expect(rustfsSummary.envKeys).toEqual([
        "S3_ENDPOINT",
        "S3_REGION",
        "S3_ACCESS_KEY",
        "S3_SECRET_KEY",
        "S3_FORCE_PATH_STYLE",
      ]);

      // 2) Inspect real Docker container security posture: non-root 10001:10001 + cap-drop=ALL + zero cap-add.
      const inspectRes = await Effect.runPromise(
        dockerExec(upEmpty.approvedEndpoint!, [
          "inspect",
          "--type",
          "container",
          rustfsSummary.containerName,
        ]).pipe(Effect.provide(liveLayer)),
      );
      expect(inspectRes.exitCode).toBe(0);
      const inspected = (JSON.parse(inspectRes.stdout) as InspectedContainer[])[0]!;
      expect(inspected.Config?.User).toBe("10001:10001");
      expect(inspected.HostConfig?.Privileged).toBe(false);
      expect(inspected.HostConfig?.CapDrop).toContain("ALL");
      expect(inspected.HostConfig?.CapAdd ?? []).toEqual([]);
      expect(inspected.HostConfig?.SecurityOpt).toContain("no-new-privileges:true");
      for (const binding of Object.values(inspected.HostConfig?.PortBindings ?? {})) {
        expect(binding?.[0]?.HostIp).toBe("127.0.0.1");
      }

      // Verify live process inside container actually runs as UID 10001 (non-root).
      const uidRes = await Effect.runPromise(
        dockerExec(upEmpty.approvedEndpoint!, [
          "exec",
          rustfsSummary.containerName,
          "id",
          "-u",
        ]).pipe(Effect.provide(liveLayer)),
      );
      expect(uidRes.exitCode).toBe(0);
      expect(uidRes.stdout.trim()).toBe("10001");

      // 3) Reconfigure with non-empty buckets -> recreates via config_drifted, creates buckets, and passes write->stat->delete probe.
      await writeFile(
        join(dir, "takten.json"),
        `${JSON.stringify(
          {
            name: "rustfs-int-game",
            services: { rustfs: { version: "1.0.4", buckets: ["replays", "ugc"] } },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      project = await loadProject(dir);
      const upBuckets = await Effect.runPromise(
        servicesUp(project, {
          approve: true,
          approvalFile,
          probeTimeoutMs: 60_000,
        }).pipe(Effect.provide(liveLayer)),
      );
      expect(upBuckets.services[0]?.action).toBe("recreated");
      expect(upBuckets.services[0]?.envKeys).toContain("S3_BUCKETS");

      // 4) Load S3 credentials via ConfigProvider / Config.Redacted and write a test object into `replays`.
      const cfgLayer = servicesConfigLayer(project);
      const s3 = await Effect.runPromise(
        Effect.gen(function* () {
          const endpoint = yield* Config.String("S3_ENDPOINT");
          const region = yield* Config.String("S3_REGION");
          const accessKey = yield* Config.Redacted("S3_ACCESS_KEY");
          const secretKey = yield* Config.Redacted("S3_SECRET_KEY");
          const buckets = yield* Config.String("S3_BUCKETS");
          const forcePathStyle = yield* Config.String("S3_FORCE_PATH_STYLE");
          return {
            endpoint,
            region,
            accessKey: Redacted.value(accessKey),
            secretKey: Redacted.value(secretKey),
            buckets,
            forcePathStyle,
          };
        }).pipe(Effect.provide(cfgLayer)),
      );
      expect(s3.buckets).toBe("replays,ugc");
      expect(s3.forcePathStyle).toBe("true");

      const host = new URL(s3.endpoint).host;
      const objectPath = "/replays/persist-check.txt";
      const payload = "persisted-across-down";
      const putHeaders = signS3Request({
        method: "PUT",
        host,
        path: objectPath,
        payload,
        extraHeaders: { "content-type": "text/plain" },
        accessKey: s3.accessKey,
        secretKey: s3.secretKey,
        region: s3.region,
        now: new Date(),
      });
      const putRes = await fetch(`${s3.endpoint}${objectPath}`, {
        method: "PUT",
        headers: putHeaders,
        body: payload,
      });
      expect(putRes.status).toBe(200);

      // 4b) Negative auth checks: wrong secretKey and missing Authorization MUST both return HTTP 403.
      const badSigHeaders = signS3Request({
        method: "GET",
        host,
        path: objectPath,
        accessKey: s3.accessKey,
        secretKey: "wrong-secret-key-for-403-check",
        region: s3.region,
        now: new Date(),
      });
      const badSigRes = await fetch(`${s3.endpoint}${objectPath}`, {
        method: "GET",
        headers: badSigHeaders,
      });
      expect(badSigRes.status).toBe(403);

      const unauthRes = await fetch(`${s3.endpoint}${objectPath}`, { method: "GET" });
      expect(unauthRes.status).toBe(403);

      // 5) `down` removes container & network while preserving the volume and persisted object.
      const downReport = await Effect.runPromise(
        servicesDown(project).pipe(Effect.provide(liveLayer)),
      );
      expect(downReport.removedContainers).toEqual([rustfsSummary.containerName]);
      expect(downReport.networkRemoved).toBe(true);

      const statusAfterDown = await Effect.runPromise(
        servicesStatus(project).pipe(Effect.provide(liveLayer)),
      );
      expect(statusAfterDown.services[0]?.status).toBe("missing");
      expect(statusAfterDown.services[0]?.volumePresent).toBe(true);

      // Bring back up and verify object survived in the preserved named volume.
      await Effect.runPromise(
        servicesUp(project, {
          approvalFile,
          probeTimeoutMs: 60_000,
        }).pipe(Effect.provide(liveLayer)),
      );
      const s3AfterUp = await Effect.runPromise(
        Effect.gen(function* () {
          const endpoint = yield* Config.String("S3_ENDPOINT");
          const region = yield* Config.String("S3_REGION");
          const accessKey = yield* Config.Redacted("S3_ACCESS_KEY");
          const secretKey = yield* Config.Redacted("S3_SECRET_KEY");
          return {
            endpoint,
            region,
            accessKey: Redacted.value(accessKey),
            secretKey: Redacted.value(secretKey),
          };
        }).pipe(Effect.provide(servicesConfigLayer(project))),
      );
      const getHost = new URL(s3AfterUp.endpoint).host;
      const getHeaders = signS3Request({
        method: "GET",
        host: getHost,
        path: objectPath,
        accessKey: s3AfterUp.accessKey,
        secretKey: s3AfterUp.secretKey,
        region: s3AfterUp.region,
        now: new Date(),
      });
      const getRes = await fetch(`${s3AfterUp.endpoint}${objectPath}`, {
        method: "GET",
        headers: getHeaders,
      });
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).toBe(payload);

      // 6) `reset --volume --yes` removes container, volume, network, and local secrets/state files.
      const resetReport = await Effect.runPromise(
        servicesReset(project, { volume: true, yes: true }).pipe(Effect.provide(liveLayer)),
      );
      expect(resetReport.removedContainers).toEqual([rustfsSummary.containerName]);
      expect(resetReport.removedVolumes).toEqual([rustfsSummary.volumeName!]);
      expect(resetReport.networkRemoved).toBe(true);

      const statusAfterReset = await Effect.runPromise(
        servicesStatus(project).pipe(Effect.provide(liveLayer)),
      );
      expect(statusAfterReset.services[0]?.status).toBe("missing");
      expect(statusAfterReset.services[0]?.volumePresent).toBe(false);
    } finally {
      await Effect.runPromise(
        servicesReset(project, { volume: true, yes: true }).pipe(
          Effect.provide(liveLayer),
          Effect.catch(() => Effect.void),
        ),
      );
      await rm(dir, { recursive: true, force: true });
      await rm(approvalDir, { recursive: true, force: true });
    }
  }, 120_000);
});

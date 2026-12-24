import { ProblemError, type Problem, type Project } from "@takten/tools-host";
import { Host } from "effect/net";
import { Result } from "effect";

function canonical(raw: string, scheme: "https" | "wss") {
  const parts = /^(https|wss):\/\/(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/i.exec(raw);
  if (!parts || parts[1]?.toLowerCase() !== scheme || parts[2]?.endsWith(".")) return;
  if (Result.isFailure(Host.hostPortFromString(parts[2] + ":" + (parts[3] ?? "443")))) return;
  return URL.parse(raw);
}

/** Select only public data from the captured project, before staging or publishing any module. */
export function compileRoomManifest(project: Project, target: string, findings?: Problem[]) {
  const server = project.config.server;
  if (!server?.regions) return;
  const seen = new Set<string>();
  const owners = new Map<string, string>();
  const issues: Problem[] = [];
  const report = (path: string, message: string, severity: Problem["severity"] = "error") =>
    issues.push({
      file: "takten.json",
      code: "room-region",
      target,
      path: "/server/regions" + path,
      message,
      severity,
    });
  if (!server.regions.length) report("", "Select at least one region");
  const regions = server.regions.map(
    ({ region, apiOrigin, allowedRoomOrigins, registration }, index) => {
      const path = "/" + index + "/";
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(region))
        report(path + "region", "Invalid region identifier");
      else if (seen.has(region)) report(path + "region", "Duplicate region " + region);
      seen.add(region);
      const label = /^[a-z][a-z0-9-]{0,31}$/.test(region) ? region : "region #" + index;
      const origins = new Set<string>();
      function add(raw: string, scheme: "https" | "wss", field: string) {
        const parsed = canonical(raw, scheme);
        if (!parsed) {
          report(path + field, label + " requires a bare " + scheme + " origin");
          return;
        }
        const { origin, hostname: host } = parsed;
        if (origins.has(origin) || (owners.has(host) && owners.get(host) !== region))
          report(path + field, label + " has a duplicate or ambiguous origin");
        origins.add(origin);
        owners.set(host, region);
        if (
          findings &&
          (target === "wechat" || target === "douyin") &&
          !registration?.[target]?.[scheme]?.some(
            (value) => canonical(value, scheme)?.origin === origin,
          )
        )
          report(
            path + "registration/" + target + "/" + scheme,
            label +
              " missing " +
              scheme.toUpperCase() +
              " registration evidence for " +
              origin +
              ". Host approval and protocol negotiation are unverified.",
            "warning",
          );
        return origin;
      }
      if (!allowedRoomOrigins?.length)
        report(path + "allowedRoomOrigins", label + " requires at least one WSS origin");
      return {
        region,
        apiOrigin: add(apiOrigin ?? "", "https", "apiOrigin"),
        allowedRoomOrigins: allowedRoomOrigins?.map((origin, i) =>
          add(origin, "wss", "allowedRoomOrigins/" + i),
        ),
      };
    },
  );
  if (findings) findings.push(...issues);
  else if (issues.length) throw new ProblemError(issues[0]!.message, issues);
  return (
    "export const roomManifest = " +
    JSON.stringify({ regions, apiPrefix: server.apiPrefix, wsPrefix: server.wsPrefix }) +
    " as const;\n"
  );
}

import { Schema as S } from "effect";
import type { EditorService } from "../../client/api";

export const modelFailure = S.Struct({ message: S.String, path: S.optionalKey(S.String) });

export async function voxelRequest(
  editor: EditorService,
  operation: "inspect" | "preview" | "export",
  input: { file: string; expectedRevision: string; [key: string]: unknown },
  signal?: AbortSignal,
) {
  const response = await editor.service.requestJson(
    "POST",
    "/api/models/voxel/" + operation,
    { ...input, source: "session" },
    signal,
  );
  if (response.ok) return response.data;
  if (S.is(modelFailure)(response.data)) {
    const { message, path } = response.data;
    throw new Error(path ? path + " · " + message : message);
  }
  throw new Error(response.text);
}

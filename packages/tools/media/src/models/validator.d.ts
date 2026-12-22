declare module "gltf-validator" {
  export function validateBytes(
    data: Uint8Array,
    options: {
      format: "glb" | "gltf";
      maxIssues: number;
      ignoredIssues: string[];
      externalResourceFunction?: (uri: string) => Promise<Uint8Array>;
    },
  ): Promise<{
    issues: {
      truncated: boolean;
      messages: { severity: number; pointer?: string; offset?: number; message: string }[];
    };
  }>;
}

export const WECHAT_KEY_ENV = "WECHAT_UPLOAD_KEY";
export const WECHAT_KEY_FILE_ENV = "WECHAT_UPLOAD_KEY_FILE";

export const S3_ACCESS_KEY_ID_ENV = "S3_ACCESS_KEY_ID";
export const S3_SECRET_ACCESS_KEY_ENV = "S3_SECRET_ACCESS_KEY";
export const S3_SESSION_TOKEN_ENV = "S3_SESSION_TOKEN";
export const AWS_ACCESS_KEY_ID_ENV = "AWS_ACCESS_KEY_ID";
export const AWS_SECRET_ACCESS_KEY_ENV = "AWS_SECRET_ACCESS_KEY";
export const AWS_SESSION_TOKEN_ENV = "AWS_SESSION_TOKEN";

export const COS_SECRET_ID_ENV = "COS_SECRET_ID";
export const COS_SECRET_KEY_ENV = "COS_SECRET_KEY";
export const COS_SESSION_TOKEN_ENV = "COS_SESSION_TOKEN";

/** Environment variables holding release/upload credentials stripped before spawning external tools. */
export const RELEASE_SECRET_ENV_KEYS: readonly string[] = [
  WECHAT_KEY_ENV,
  WECHAT_KEY_FILE_ENV,
  S3_ACCESS_KEY_ID_ENV,
  S3_SECRET_ACCESS_KEY_ENV,
  S3_SESSION_TOKEN_ENV,
  AWS_ACCESS_KEY_ID_ENV,
  AWS_SECRET_ACCESS_KEY_ENV,
  AWS_SESSION_TOKEN_ENV,
  COS_SECRET_ID_ENV,
  COS_SECRET_KEY_ENV,
  COS_SESSION_TOKEN_ENV,
];

const RELEASE_SECRET_ENV_SET: ReadonlySet<string> = new Set(RELEASE_SECRET_ENV_KEYS);

/**
 * Returns a copy of `source` with release upload secret variables stripped so helper subprocesses
 * (`git`, `ps`, host runners) never inherit them through their environment.
 */
export function sanitizedEnv(
  source: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (!RELEASE_SECRET_ENV_SET.has(key)) {
      result[key] = value;
    }
  }
  return result;
}

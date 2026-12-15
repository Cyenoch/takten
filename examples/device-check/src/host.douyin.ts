interface Callbacks {
  success(): void;
  fail(error: { readonly errMsg?: string }): void;
}

interface SystemInfo {
  readonly appName?: string;
  readonly version?: string;
  readonly SDKVersion?: string;
  readonly brand?: string;
  readonly model?: string;
  readonly system?: string;
}

declare const tt: {
  getSystemInfoSync(): SystemInfo;
  setClipboardData(options: Callbacks & { readonly data: string }): void;
};

export function describeHost(): string {
  const info = tt.getSystemInfoSync();
  return `${info.appName ?? "Douyin"} ${info.version}, base library ${info.SDKVersion}, ${info.brand} ${info.model}, ${info.system}`;
}

export const copyText = (text: string): Promise<void> =>
  new Promise((resolve, reject) =>
    tt.setClipboardData({
      data: text,
      success: () => resolve(),
      fail: ({ errMsg }) => reject(new Error(errMsg)),
    }),
  );

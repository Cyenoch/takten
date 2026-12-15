interface Callbacks {
  success(): void;
  fail(error: { readonly errMsg?: string }): void;
}

declare const wx: {
  getDeviceInfo?(): { readonly brand: string; readonly model: string; readonly system: string };
  getAppBaseInfo?(): { readonly version: string; readonly SDKVersion: string };
  setClipboardData(options: Callbacks & { readonly data: string }): void;
};

export function describeHost(): string {
  const { brand = "?", model = "?", system = "?" } = wx.getDeviceInfo?.() ?? {};
  const { version = "?", SDKVersion = "?" } = wx.getAppBaseInfo?.() ?? {};
  return `WeChat ${version}, base library ${SDKVersion}, ${brand} ${model}, ${system}`;
}

export const copyText = (text: string): Promise<void> =>
  new Promise((resolve, reject) =>
    wx.setClipboardData({
      data: text,
      success: () => resolve(),
      fail: ({ errMsg }) => reject(new Error(errMsg)),
    }),
  );

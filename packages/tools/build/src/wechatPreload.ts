import type { WechatConfig } from "@takten/tools-host";

/**
 * The fields of `game.json` that let WeChat download subpackages before or while the game starts:
 * https://developers.weixin.qq.com/minigame/dev/guide/performance/predownload-of-minigame-packages.html
 */
export function preloadFields(preload: WechatConfig["preload"]): object {
  const packages = Object.entries(preload).map(([name, { platforms, query }]) => {
    const queryRules = Object.entries(query).map(([field, value]) => ({
      source: "query",
      field,
      operator: "equal",
      value,
    }));
    return {
      name,
      staticRules: {
        logic: "all",
        rules: [{ source: "system", field: "platform", operator: "in", value: platforms }],
      },
      ...(queryRules.length > 0 ? { dynamicRules: { logic: "all", rules: queryRules } } : {}),
    };
  });
  return packages.length > 0 ? { preloadPackages: { version: "1.0.0", packages } } : {};
}

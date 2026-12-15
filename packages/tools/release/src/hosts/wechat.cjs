"use strict";
// https://developers.weixin.qq.com/minigame/dev/devtools/ci.html
const run = require("./run.cjs");

run(async (request) => {
  const ci = require(request.package);
  const project = new ci.Project({
    appid: request.appid,
    type: "miniGame",
    projectPath: request.dir,
    privateKey: request.secret,
    ignores: [],
  });
  const options = {
    project,
    version: request.version,
    desc: request.description,
    robot: request.robot,
    // The build is already minified ES2018, and says so in project.config.json.
    setting: { useProjectConfig: true },
    onProgressUpdate() {},
  };
  const result =
    request.action === "upload"
      ? await ci.upload(options)
      : await ci.preview({
          ...options,
          qrcodeFormat: "image",
          qrcodeOutputDest: request.qrcode,
        });
  if (!result || !Array.isArray(result.subPackageInfo)) {
    throw new Error("miniprogram-ci returned no package sizes, so nothing shows that it worked");
  }
  return {
    packages: Object.fromEntries(result.subPackageInfo.map(({ name, size }) => [name, size])),
  };
});

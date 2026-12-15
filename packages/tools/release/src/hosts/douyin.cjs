"use strict";
// https://www.npmjs.com/package/tt-minigame-ide-cli
const run = require("./run.cjs");

run(async (request) => {
  const { upload, preview } = require(request.package);
  const options = {
    project: { path: request.dir },
    qrcode: { format: "imageFile", output: request.qrcode },
    copyToClipboard: false,
  };
  const result =
    request.action === "upload"
      ? await upload({
          ...options,
          version: request.version,
          changeLog: request.description,
          needUploadSourcemap: false,
        })
      : await preview({ ...options, cache: false });
  if (!result || !result.shortUrl) {
    throw new Error("tt-minigame-ide-cli returned no address, so nothing shows that it worked");
  }
  const sizes = (result.passJson && result.passJson.packageSize) || {};
  return { packages: { ...sizes }, url: result.shortUrl };
});

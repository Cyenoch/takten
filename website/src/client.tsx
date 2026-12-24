import { hydrateRoot } from "react-dom/client";
import { Site } from "./site";
hydrateRoot(
  document.getElementById("root")!,
  <Site zh={document.documentElement.lang === "zh-CN"} />,
);

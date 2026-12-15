import { createRoot } from "react-dom/client";

import { DataRepairView } from "../plugins/repair";
import { applyTheme, TooltipProvider } from "../ui";
import { readSavedLook } from "./look";
import { takeToken } from "./token";

/**
 * Mounts the standalone `DataRepairView` when the editor starts in `!workbenchReady`
 * `data-repair` mode (without `loadAuthoring`, `EditSession`, or game code).
 * Project data is never embedded in public JS; `DataRepairView` loads & saves exclusively
 * via Bearer-authenticated `/api/repair/state` and `/api/repair/save`.
 */
export async function startRepairMode(options: { readonly name: string }): Promise<void> {
  document.title = `${options.name} — Data Repair Mode`;
  const saved = readSavedLook();
  applyTheme(saved.scheme, saved.density, document, saved.darkFlavor);

  const token = (await takeToken()) ?? "";
  const root = document.getElementById("editor") as HTMLElement;

  createRoot(root).render(
    <TooltipProvider>
      <DataRepairView
        token={token}
        onRecovered={(redirectUrl?: string) => {
          if (typeof redirectUrl === "string" && redirectUrl.length > 0) {
            location.href = redirectUrl;
          } else {
            location.reload();
          }
        }}
      />
    </TooltipProvider>,
  );
}

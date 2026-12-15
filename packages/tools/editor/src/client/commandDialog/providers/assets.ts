import { compareAscii } from "../../code/searchModel";
import { COMMAND_DIALOG_MESSAGES, revealInOsLabel } from "../messages";
import type {
  CommandAssetSnapshot,
  CommandDialogDataSource,
  CommandDialogHostActions,
  CommandItem,
} from "../types";
import { runWithVisualMode } from "./documents";

function parentDirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(0, idx) : "";
}

function buildAssetSecondaryAction(
  asset: CommandAssetSnapshot,
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): CommandItem["secondaryAction"] {
  const m = COMMAND_DIALOG_MESSAGES;
  if (asset.assetKind === "texture" && source.canAssignSpriteTexture) {
    return {
      label: m.actions.assignTexture,
      run: () => actions.assignSpriteTexture(asset.path),
    };
  }
  if (asset.canPlace) {
    return {
      label: m.actions.placeInScene,
      run: () => actions.placeAsset(asset.file),
    };
  }
  if (source.isDesktop) {
    return {
      label: revealInOsLabel(source.platform),
      run: () => actions.revealPath(asset.file),
    };
  }
  return undefined;
}

/** Builds CommandItems for project assets grouped by FileKind title in stable ASCII order. */
export function buildAssetsItems(
  source: CommandDialogDataSource,
  actions: CommandDialogHostActions,
): readonly CommandItem[] {
  const m = COMMAND_DIALOG_MESSAGES;
  const sorted = [...source.assets].sort(
    (a, b) =>
      compareAscii(a.kindTitle || m.sections.otherAssets, b.kindTitle || m.sections.otherAssets) ||
      compareAscii(a.path, b.path),
  );

  return sorted.map((asset): CommandItem => {
    const section = asset.kindTitle || m.sections.otherAssets;
    const dir = parentDirOf(asset.path);
    const secondary = buildAssetSecondaryAction(asset, source, actions);
    return {
      id: `asset:${asset.path}`,
      domain: "asset",
      title: asset.name,
      ...(dir !== "" ? { subtitle: dir } : {}),
      path: asset.path,
      keywords: `${asset.path} ${section} ${asset.assetKind ?? ""} asset`,
      section,
      ...(asset.isPicture && asset.thumbnailUrl !== undefined
        ? { thumbnailUrl: asset.thumbnailUrl }
        : { icon: asset.icon, fileIconPath: asset.file }),
      primaryAction: asset.canOpen
        ? {
            label: m.actions.openEdit,
            transfersFocus: true,
            run: (ctx) =>
              runWithVisualMode(actions, () =>
                actions.openDocument(asset.file, ctx?.signal ? { signal: ctx.signal } : undefined),
              ),
          }
        : {
            label: m.actions.revealInAssets,
            run: () => actions.focusAsset(asset.file),
          },
      ...(secondary ? { secondaryAction: secondary } : {}),
    };
  });
}

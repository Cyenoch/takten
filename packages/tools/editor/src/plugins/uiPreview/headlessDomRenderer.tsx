import * as stylex from "@stylexjs/stylex";
import type { InspectedNode, ResolvedGradient, ResolvedShadow, UiNode } from "@takten/ui";
import type { CSSProperties, ReactNode } from "react";

import { assetPreviewUrl } from "../../client/platform";
import type { TsxUiPreviewSession } from "./model";

type RgbaTuple = readonly [number, number, number, number];

const styles = stylex.create({
  nodeBox: {
    position: "absolute",
    boxSizing: "border-box",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  },
  nodeText: {
    whiteSpace: "pre-wrap",
    overflow: "hidden",
    width: "100%",
  },
  nodeImage: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    pointerEvents: "none",
  },
});

function rgbaToCss(rgba: RgbaTuple): string {
  const [r, g, b, a] = rgba;
  return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
}

function formatGradientCss(gradient: ResolvedGradient): string {
  const stops = gradient.stops
    .map((stop) => `${rgbaToCss(stop.color)} ${Math.round(stop.at * 1000) / 10}%`)
    .join(", ");
  if (gradient.kind === "radial") {
    return `radial-gradient(circle at ${gradient.centerX * 100}% ${gradient.centerY * 100}%, ${stops})`;
  }
  if (gradient.kind === "conic") {
    const deg = Math.round((gradient.angle * 180) / Math.PI);
    return `conic-gradient(from ${deg}deg at ${gradient.centerX * 100}% ${gradient.centerY * 100}%, ${stops})`;
  }
  const deg = Math.round((gradient.angle * 180) / Math.PI);
  return `linear-gradient(${deg}deg, ${stops})`;
}

function formatShadowsCss(shadows: readonly ResolvedShadow[] | undefined): string | undefined {
  if (!shadows || shadows.length === 0) return undefined;
  return shadows
    .map(
      (s) =>
        `${s.inset ? "inset " : ""}${s.x}px ${s.y}px ${s.blur}px ${s.spread}px ${rgbaToCss(s.color)}`,
    )
    .join(", ");
}

/** Lightweight DOM fallback renderer used only when WebGL2/PixiJS is unavailable (e.g., jsdom tests). */
export function renderInspectedNode(
  node: InspectedNode,
  liveNodes: ReadonlyMap<number, UiNode>,
  session: TsxUiPreviewSession | null,
  pickActive: boolean,
  onPickSelect: (id: number) => void,
  onPickHover: (id: number | null) => void,
): ReactNode {
  if (
    node.paint.opacity <= 0 ||
    node.paint.scale === 0 ||
    node.paint.scaleX === 0 ||
    node.paint.scaleY === 0
  ) {
    return null;
  }

  const liveNode = liveNodes.get(node.id);
  const hasBg = node.paint.background[3] > 0;
  const bt = node.paint.borderTopWidth;
  const br = node.paint.borderRightWidth;
  const bb = node.paint.borderBottomWidth;
  const bl = node.paint.borderLeftWidth;
  const hasBorder = (bt > 0 || br > 0 || bb > 0 || bl > 0) && node.paint.borderColor[3] > 0;

  const paintColor = node.paint.color;
  const styleTextColor = node.style.color as RgbaTuple | string | undefined;
  const inherited = liveNode?.inherited;
  const textColor =
    paintColor[3] > 0
      ? rgbaToCss(paintColor)
      : inherited && inherited.color[3] > 0
        ? rgbaToCss(inherited.color)
        : Array.isArray(styleTextColor) && styleTextColor.length === 4
          ? rgbaToCss(styleTextColor as RgbaTuple)
          : typeof styleTextColor === "string"
            ? styleTextColor
            : "inherit";

  const tl = node.paint.radiusTopLeft || node.paint.radius;
  const tr = node.paint.radiusTopRight || node.paint.radius;
  const brr = node.paint.radiusBottomRight || node.paint.radius;
  const blr = node.paint.radiusBottomLeft || node.paint.radius;
  const borderRadius =
    tl > 0 || tr > 0 || brr > 0 || blr > 0 ? `${tl}px ${tr}px ${brr}px ${blr}px` : undefined;

  const textStyle = inherited?.text;
  const textAlign =
    inherited?.textAlign === "center"
      ? "center"
      : inherited?.textAlign === "end"
        ? "right"
        : "left";

  const textShadows: string[] = [];
  if (inherited?.outline && inherited.outline.width > 0) {
    const oc = rgbaToCss(inherited.outline.color);
    const ow = inherited.outline.width;
    textShadows.push(
      `${ow}px 0 0 ${oc}`,
      `-${ow}px 0 0 ${oc}`,
      `0 ${ow}px 0 ${oc}`,
      `0 -${ow}px 0 ${oc}`,
    );
  }
  if (inherited?.shadow) {
    const sh = inherited.shadow;
    textShadows.push(`${sh.x}px ${sh.y}px 2px ${rgbaToCss(sh.color)}`);
  }

  const rawTexturePath =
    liveNode?.image && liveNode.image.texture > 0
      ? session?.resolveTexturePath(liveNode.image.texture)
      : undefined;
  const assetBasePath = rawTexturePath ? rawTexturePath.split("#")[0] : undefined;
  const objectFit: CSSProperties["objectFit"] =
    liveNode?.image?.fit === "cover"
      ? "cover"
      : liveNode?.image?.fit === "fill"
        ? "fill"
        : liveNode?.image?.fit === "none"
          ? "none"
          : "contain";

  const canInteract = node.hit !== "ignoreAll";

  return (
    <div key={node.id}>
      <div
        data-ui-preview-node={node.id}
        data-ui-source-id={node.sourceId ?? ""}
        data-ui-debug-source={
          node.debugSource
            ? `${node.debugSource.file}:${node.debugSource.line}:${node.debugSource.column}`
            : ""
        }
        onClick={
          canInteract
            ? (e) => {
                e.stopPropagation();
                onPickSelect(node.id);
              }
            : undefined
        }
        onMouseEnter={
          canInteract && pickActive
            ? (e) => {
                e.stopPropagation();
                onPickHover(node.id);
              }
            : undefined
        }
        {...stylex.props(styles.nodeBox)}
        style={{
          left: node.rect.x,
          top: node.rect.y,
          width: node.rect.width,
          height: node.rect.height,
          opacity: node.paint.opacity,
          overflow: node.clipMode !== "nothing" ? "hidden" : "visible",
          pointerEvents: canInteract ? "auto" : "none",
          backgroundColor: hasBg ? rgbaToCss(node.paint.background) : "transparent",
          backgroundImage: liveNode?.gradient ? formatGradientCss(liveNode.gradient) : undefined,
          borderRadius,
          borderStyle: hasBorder ? "solid" : undefined,
          borderColor: hasBorder ? rgbaToCss(node.paint.borderColor) : undefined,
          borderTopWidth: hasBorder ? bt : undefined,
          borderRightWidth: hasBorder ? br : undefined,
          borderBottomWidth: hasBorder ? bb : undefined,
          borderLeftWidth: hasBorder ? bl : undefined,
          boxShadow: formatShadowsCss(liveNode?.shadows),
          transform: `translate(${node.paint.x}px, ${node.paint.y}px) rotate(${node.paint.rotate}rad) scale(${node.paint.scale * node.paint.scaleX}, ${node.paint.scale * node.paint.scaleY})`,
          color: textColor,
        }}
      >
        {assetBasePath && (
          <img
            src={assetPreviewUrl(assetBasePath)}
            alt=""
            {...stylex.props(styles.nodeImage)}
            style={{
              objectFit,
              transform:
                liveNode?.image?.flipX || liveNode?.image?.flipY
                  ? `scale(${liveNode.image.flipX ? -1 : 1}, ${liveNode.image.flipY ? -1 : 1})`
                  : undefined,
            }}
          />
        )}
        {liveNode?.icon && (
          <svg
            viewBox="0 0 24 24"
            width="100%"
            height="100%"
            fill="none"
            stroke={textColor}
            strokeWidth={liveNode.icon.width}
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ pointerEvents: "none" }}
          >
            {liveNode.icon.strokes.map((pts, idx) => {
              const pairs: string[] = [];
              for (let i = 0; i + 1 < pts.length; i += 2) {
                pairs.push(`${pts[i]},${pts[i + 1]}`);
              }
              return <polyline key={idx} points={pairs.join(" ")} />;
            })}
          </svg>
        )}
        {liveNode?.vector && (
          <svg
            width={Math.max(1, node.rect.width)}
            height={Math.max(1, node.rect.height)}
            viewBox={`0 0 ${Math.max(1, node.rect.width)} ${Math.max(1, node.rect.height)}`}
            style={{ position: "absolute", inset: 0, overflow: "visible", pointerEvents: "none" }}
          >
            {(() => {
              const v = liveNode.vector;
              const fill = `rgba(${(v.rgb >>> 16) & 255}, ${(v.rgb >>> 8) & 255}, ${v.rgb & 255}, ${v.alpha})`;
              if (v.kind === "arc" || v.kind === "sector") {
                const absSweep = Math.abs(v.sweep);
                if (absSweep <= 1e-6) return null;
                const rIn =
                  v.strokeWidth > 0
                    ? Math.max(0, (v.inner + v.outer) * 0.5 - v.strokeWidth * 0.5)
                    : v.inner;
                const rOut =
                  v.strokeWidth > 0 ? (v.inner + v.outer) * 0.5 + v.strokeWidth * 0.5 : v.outer;
                const a0 = v.sweep >= 0 ? v.start : v.start + v.sweep;
                const radius = (rIn + rOut) / 2;
                const sweep = Math.min(absSweep, Math.PI * 2);
                const point = (angle: number) =>
                  [v.cx + radius * Math.cos(angle), v.cy + radius * Math.sin(angle)].join(" ");
                const arc = " A " + radius + " " + radius + " 0 0 1 ";
                const path =
                  "M " + point(a0) + arc + point(a0 + sweep / 2) + arc + point(a0 + sweep);
                return (
                  <path
                    d={path}
                    fill="none"
                    stroke={fill}
                    strokeWidth={rOut - rIn}
                    strokeDasharray={v.dash?.join(" ")}
                    strokeDashoffset={v.dashOffset}
                  />
                );
              }
              return v.chunks.map((chunk, chunkIdx) => {
                const parts: string[] = [];
                for (let i = 0; i + 2 < chunk.indices.length; i += 3) {
                  const i0 = chunk.indices[i]! * 2;
                  const i1 = chunk.indices[i + 1]! * 2;
                  const i2 = chunk.indices[i + 2]! * 2;
                  parts.push(
                    `M ${chunk.positions[i0]} ${chunk.positions[i0 + 1]} L ${chunk.positions[i1]} ${chunk.positions[i1 + 1]} L ${chunk.positions[i2]} ${chunk.positions[i2 + 1]} Z`,
                  );
                }
                return <path key={chunkIdx} d={parts.join(" ")} fill={fill} />;
              });
            })()}
          </svg>
        )}
        {node.text !== undefined && node.text.length > 0 && (
          <span
            {...stylex.props(styles.nodeText)}
            style={{
              fontSize: textStyle?.size ?? 14,
              fontWeight: textStyle?.weight === "bold" ? 700 : 400,
              fontStyle: textStyle?.italic ? "italic" : "normal",
              lineHeight: textStyle?.lineHeight ?? 1.2,
              letterSpacing: textStyle?.letterSpacing ? `${textStyle.letterSpacing}px` : undefined,
              textAlign,
              textShadow: textShadows.length > 0 ? textShadows.join(", ") : undefined,
            }}
          >
            {node.text}
          </span>
        )}
      </div>
      {node.children.map((child) =>
        renderInspectedNode(child, liveNodes, session, pickActive, onPickSelect, onPickHover),
      )}
    </div>
  );
}

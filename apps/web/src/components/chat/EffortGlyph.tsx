import { effortBarHeights } from "@t3tools/client-runtime/sidebar-row-model";
export { effortBarHeights, resolveEffortGlyph } from "@t3tools/client-runtime/sidebar-row-model";
import { ZapIcon } from "lucide-react";

import type { ComposerControlSize } from "./ComposerControl";

const GLYPH_HEIGHT_SM = 14;
const GLYPH_HEIGHT_XS = 12;
// Bars stop this far above the box's bottom, which puts their flat base on the text baseline.
const BASELINE_INSET = 2;
const BAR_STEP = 4;
const BAR_WIDTH = 2;

export function effortGlyphMetrics(count: number, size?: ComposerControlSize) {
  const viewBoxWidth = BAR_STEP * count - 2;
  const viewBoxHeight = GLYPH_HEIGHT_SM;
  const height = size === "xs" ? GLYPH_HEIGHT_XS : GLYPH_HEIGHT_SM;
  const width = (viewBoxWidth * height) / viewBoxHeight;
  const maxBar = viewBoxHeight - BASELINE_INSET;
  return {
    width,
    height,
    viewBoxWidth,
    viewBoxHeight,
    maxBar,
    barHeights: effortBarHeights(count, maxBar),
  };
}

export function EffortGlyph(props: { count: number; filled: number; size?: ComposerControlSize }) {
  const { width, height, viewBoxWidth, viewBoxHeight, maxBar, barHeights } = effortGlyphMetrics(
    props.count,
    props.size,
  );
  return (
    <svg
      aria-hidden="true"
      width={width}
      height={height}
      viewBox={`0 0 ${viewBoxWidth} ${viewBoxHeight}`}
      // Inline size: the composer control CSS forces unsized SVGs to 16px.
      style={{ width, height }}
      className="shrink-0 text-current"
      data-composer-effort-glyph
      // Opts out of the control's negative icon margins, so the row's gaps stay true.
      data-composer-control-icon
    >
      {barHeights.map((barHeight, index) => {
        const x = index * BAR_STEP;
        return (
          <rect
            key={x}
            x={x}
            y={maxBar - barHeight}
            width={BAR_WIDTH}
            height={barHeight}
            fill="currentColor"
            opacity={index < props.filled ? 1 : 0.4}
          />
        );
      })}
    </svg>
  );
}

/** One bolt for Fast. Ultrafast adds an outlined echo behind it, cut away by the surface color. */
export function FastBolt(props: { ultra: boolean }) {
  if (!props.ultra) {
    return (
      <ZapIcon aria-hidden="true" data-composer-control-icon className="size-3 fill-current" />
    );
  }
  return (
    <span aria-hidden="true" className="relative h-3 w-3.75 shrink-0">
      <ZapIcon className="absolute top-0 left-0.75 size-3" />
      <ZapIcon
        strokeWidth={4}
        className="absolute top-0 left-0 size-3 fill-current stroke-(--chat-composer-glass-surface) [paint-order:stroke]"
      />
    </span>
  );
}

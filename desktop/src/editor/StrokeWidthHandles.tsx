import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { useI18n } from "@/i18n";
import type { Shape } from "@/lib/document";
import { strokeFrame } from "@/lib/stroke";

type Side = "left" | "right" | "center";

export default function StrokeWidthHandles({ shape, selected, radius, focusSide, onDown, onKey, onFocus }: {
  shape: Extract<Shape, { kind: "Path" }>;
  selected: number | null;
  radius: number;
  focusSide: Side | null;
  onDown: (position: number, side: Side, event: PointerEvent) => void;
  onKey: (index: number, side: Side, event: KeyboardEvent) => void;
  onFocus: (index: number) => void;
}) {
  const { t } = useI18n();
  const root = useRef<SVGGElement | null>(null);
  const focusedSide = useRef<Side | null>(null);
  useLayoutEffect(() => {
    if (focusSide) focusedSide.current = focusSide;
    if (selected !== null && focusedSide.current) root.current?.querySelector<SVGElement>(`[data-width-marker="${selected}"] [data-width-handle="${focusedSide.current}"]`)?.focus();
  }, [shape, selected, focusSide]);
  const markers = shape.strokeStyle?.widths.length ? shape.strokeStyle.widths : [0, .5, 1].map(position => ({ position, left: .5, right: .5 }));
  const key = (index: number, side: Side, event: KeyboardEvent) => {
    onKey(index, side, event);
    if (event.key === "Delete" || event.key === "Backspace") { focusedSide.current = null; root.current?.focus(); }
  };
  return <g ref={root} tabIndex={-1} data-width-handles onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) focusedSide.current = null; }}
    onKeyDown={event => { if (event.target === event.currentTarget && ["Delete", "Backspace"].includes(event.key)) { event.preventDefault(); event.stopPropagation(); } }}>
    {markers.map((marker, index) => {
      if (shape.closed && index === markers.length - 1 && marker.position === 1 && markers[0].position === 0 && marker.left === markers[0].left && marker.right === markers[0].right) return null;
      const frame = strokeFrame(shape, marker.position);
      if (!frame) return null;
      const left = { x: frame.point.x + frame.left.x * shape.width * marker.left, y: frame.point.y + frame.left.y * shape.width * marker.left };
      const right = { x: frame.point.x - frame.left.x * shape.width * marker.right, y: frame.point.y - frame.left.y * shape.width * marker.right };
      return <g key={index} data-width-marker={index}>
        <line x1={left.x} y1={left.y} x2={right.x} y2={right.y} stroke="#3b82f6" strokeWidth={1} vectorEffect="non-scaling-stroke" pointerEvents="none" />
        {(["left", "right"] as const).map(side => {
          const point = side === "left" ? left : right;
          return <circle key={side} data-width-handle={side} cx={point.x} cy={point.y} r={radius} fill={selected === index ? "#3b82f6" : "#ffffff"} stroke="#3b82f6" strokeWidth={1} vectorEffect="non-scaling-stroke"
            role="slider" tabIndex={0} aria-label={`${t(side === "left" ? "editor.widthHandleLeft" : "editor.widthHandleRight")} ${index + 1}`} aria-valuenow={marker[side] * 100} aria-valuemin={0} aria-valuemax={3200}
            style={{ cursor: "crosshair" }} onFocus={() => { focusedSide.current = side; onFocus(index); }} onPointerDown={event => onDown(marker.position, side, event)} onKeyDown={event => key(index, side, event)} />;
        })}
        <rect data-width-handle="center" x={frame.point.x - radius * .65} y={frame.point.y - radius * .65} width={radius * 1.3} height={radius * 1.3} fill="#ffffff" stroke="#3b82f6" strokeWidth={1} vectorEffect="non-scaling-stroke"
          role="slider" tabIndex={0} aria-label={`${t("editor.widthHandleCenter")} ${index + 1}`} aria-valuenow={marker.position * 100} aria-valuemin={0} aria-valuemax={100}
          style={{ cursor: "move" }} onFocus={() => { focusedSide.current = "center"; onFocus(index); }} onPointerDown={event => onDown(marker.position, "center", event)} onKeyDown={event => key(index, "center", event)} />
      </g>;
    })}
  </g>;
}

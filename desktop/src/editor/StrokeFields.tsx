import { useI18n } from "@/i18n";
import type { Shape, StrokeStyle, WidthMarker } from "@/lib/document";
import NumberField from "./NumberField";

type Stroked = Extract<Shape, { kind: "Path" | "Stroke" }>;

export default function StrokeFields({ shape, onChange }: { shape: Stroked; onChange: (shape: Shape) => void }) {
  const { t } = useI18n();
  const path: Extract<Shape, { kind: "Path" }> = shape.kind === "Path" ? shape : {
    kind: "Path", nodes: shape.points.map(point => ({ point, handle_in: null, handle_out: null })),
    closed: false, fill: "none", stroke: shape.color, width: shape.width, gradient: null
  };
  const style: StrokeStyle = path.strokeStyle ?? {
    cap: "round", join: "round", miterLimit: 3, scaleMode: "none",
    matrix: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }, widths: []
  };
  const commit = (patch: Partial<StrokeStyle>) => onChange({ ...path, strokeStyle: { ...style, ...patch } });
  const marker = (index: number, patch: Partial<WidthMarker>) => commit({ widths: style.widths.map((m, i) => i === index ? { ...m, ...patch } : m) });
  const preset = (name: string) => {
    const positions = name === "taper" ? [[0, 0], [.5, .5], [1, 0]] : name === "start" ? [[0, 0], [1, .5]] : name === "end" ? [[0, .5], [1, 0]] : [];
    commit({ widths: positions.map(([position, width]) => ({ position, left: width, right: width, corner: position === 0 || position === 1 })) });
  };
  const add = () => {
    const knots = [0, ...style.widths.map(m => m.position), 1];
    let position = .5, gap = 0;
    for (let i = 1; i < knots.length; i++) if (knots[i] - knots[i - 1] > gap) { gap = knots[i] - knots[i - 1]; position = (knots[i] + knots[i - 1]) / 2; }
    if (gap > 1e-6) commit({ widths: [...style.widths, { position, left: .5, right: .5, corner: false }].sort((a, b) => a.position - b.position) });
  };
  return <details className="border-t border-border pt-2">
    <summary className="cursor-pointer text-xs">{t("editor.strokeShape")}</summary>
    <div className="mt-2 flex flex-col gap-2">
      <label className="flex items-center gap-2 text-xs"><span className="w-20 shrink-0 text-muted-foreground">{t("editor.strokeCap")}</span>
        <select aria-label={t("editor.strokeCap")} value={style.cap} onChange={e => commit({ cap: e.target.value as StrokeStyle["cap"] })} className="h-7 w-full border border-border bg-background">
          {["round", "butt", "square"].map(value => <option key={value} value={value}>{t(`editor.cap_${value}`)}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-2 text-xs"><span className="w-20 shrink-0 text-muted-foreground">{t("editor.strokeJoin")}</span>
        <select aria-label={t("editor.strokeJoin")} value={style.join} onChange={e => commit({ join: e.target.value as StrokeStyle["join"] })} className="h-7 w-full border border-border bg-background">
          {["round", "miter", "bevel"].map(value => <option key={value} value={value}>{t(`editor.join_${value}`)}</option>)}
        </select>
      </label>
      {style.join === "miter" && <NumberField label={t("editor.miterLimit")} value={style.miterLimit} min={1} max={1000} onCommit={miterLimit => commit({ miterLimit })} />}
      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={style.scaleMode === "normal"} onChange={e => commit({ scaleMode: e.target.checked ? "normal" : "none" })} />{t("editor.scaleStroke")}</label>
      <label className="flex items-center gap-2 text-xs"><span className="w-20 shrink-0 text-muted-foreground">{t("editor.widthProfile")}</span>
        <select aria-label={t("editor.widthProfile")} value={style.widths.length ? "custom" : "uniform"} onChange={e => preset(e.target.value)} className="h-7 w-full border border-border bg-background">
          {["uniform", "taper", "start", "end", "custom"].map(value => <option key={value} value={value} disabled={value === "custom"}>{t(`editor.profile_${value}`)}</option>)}
        </select>
      </label>
      {style.widths.map((m, i) => <fieldset key={i} className="flex flex-col gap-1 border border-border p-2">
        <legend className="px-1 text-xs">{t("editor.widthMarker")} {i + 1}</legend>
        <NumberField label={t("editor.markerPosition")} value={m.position * 100} step={1} min={i ? style.widths[i - 1].position * 100 + .0001 : 0} max={i + 1 < style.widths.length ? style.widths[i + 1].position * 100 - .0001 : 100} onCommit={position => marker(i, { position: position / 100 })} />
        <NumberField label={t("editor.markerLeft")} value={m.left * 100} step={5} min={0} max={3200} onCommit={left => marker(i, { left: left / 100 })} />
        <NumberField label={t("editor.markerRight")} value={m.right * 100} step={5} min={0} max={3200} onCommit={right => marker(i, { right: right / 100 })} />
        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={m.corner} onChange={e => marker(i, { corner: e.target.checked })} />{t("editor.markerCorner")}</label>
        <button type="button" className="h-7 border border-border text-xs" onClick={() => commit({ widths: style.widths.filter((_, n) => i !== n) })}>{t("editor.removeMarker")}</button>
      </fieldset>)}
      <button type="button" className="h-7 border border-border text-xs" disabled={style.widths.length >= 128} onClick={add}>{t("editor.addMarker")}</button>
    </div>
  </details>;
}

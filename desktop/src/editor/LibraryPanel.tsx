import { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/i18n";
import { useConfirm } from "@/lib/confirm";
import { docEvaluate, shapeBounds, sceneLength } from "@/lib/document";
import type { Bounds, EvalLayer, SymbolDef } from "@/lib/document";
import { canPlaceSymbol, symbolTimeline, timelineReferences } from "@/lib/symbols";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { LayerContent } from "./Canvas";
import { useWorkspace } from "./workspace";

function previewBounds(layers: EvalLayer[]): Bounds {
  const points: { x: number; y: number }[] = [];
  const visit = (items: EvalLayer[], parent: (x: number, y: number) => { x: number; y: number }) => {
    for (const layer of items) {
      const t = layer.transform;
      const angle = t.rotation * Math.PI / 180;
      const map = (x: number, y: number) => parent(t.x + t.scale * (x * Math.cos(angle) - y * Math.sin(angle)),
        t.y + t.scale * (x * Math.sin(angle) + y * Math.cos(angle)));
      for (const shape of layer.shapes) {
        const b = shapeBounds(shape);
        points.push(map(b.x, b.y), map(b.x + b.w, b.y), map(b.x, b.y + b.h), map(b.x + b.w, b.y + b.h));
      }
      visit(layer.children, map);
    }
  };
  visit(layers, (x, y) => ({ x, y }));
  if (!points.length) return { x: -50, y: -50, w: 100, h: 100 };
  const x = points.reduce((min, point) => Math.min(min, point.x), Infinity);
  const y = points.reduce((min, point) => Math.min(min, point.y), Infinity);
  const w = points.reduce((max, point) => Math.max(max, point.x), -Infinity) - x;
  const h = points.reduce((max, point) => Math.max(max, point.y), -Infinity) - y;
  const pad = Math.max(10, Math.max(w, h) * 0.12);
  return { x: x - pad, y: y - pad, w: Math.max(1, w + pad * 2), h: Math.max(1, h + pad * 2) };
}

function PreviewLayers({ layers }: { layers: EvalLayer[] }) {
  return [...layers].reverse().map((layer) => <LayerContent key={layer.id} evaluated={layer} transform={layer.transform}
    interactive={false} cursor="default" selected={[]} onDown={() => undefined}>
    <PreviewLayers layers={layer.children} />
  </LayerContent>);
}

export default function LibraryPanel() {
  const { doc, tab, layer, actions } = useWorkspace();
  const { t } = useI18n();
  const confirm = useConfirm();
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<EvalLayer[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [name, setName] = useState("");
  const [kind, setKind] = useState<SymbolDef["kind"]>("graphic");
  const [creating, setCreating] = useState(false);
  const [convert, setConvert] = useState(false);
  const [newName, setNewName] = useState("");
  const [newKind, setNewKind] = useState<SymbolDef["kind"]>("graphic");
  const [busy, setBusy] = useState(false);
  const symbol = doc?.symbols?.find((symbol) => symbol.id === selected);
  const usage = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of [...(doc?.scenes ?? []), ...(doc?.symbols ?? [])]) {
      for (const ref of timelineReferences(item.layers)) if (ref !== item.id) counts.set(ref, (counts.get(ref) ?? 0) + 1);
    }
    return counts;
  }, [doc]);
  useEffect(() => { setSelected(null); setQuery(""); setCreating(false); }, [doc?.id]);
  useEffect(() => { setName(symbol?.name ?? ""); setKind(symbol?.kind ?? "graphic"); }, [symbol?.id, symbol?.name, symbol?.kind]);
  useEffect(() => {
    setPreview([]); setPreviewError("");
    if (!doc || !symbol) return;
    let cancelled = false;
    const prefix = (layers: EvalLayer[]): EvalLayer[] => layers.map((layer) => ({ ...layer, id: `library-${layer.id}`, children: prefix(layer.children) }));
    docEvaluate(doc.id, symbolTimeline(symbol.id), 0, 0).then((frames) => {
      if (!cancelled) setPreview(prefix(frames[0]?.layers ?? []));
    }).catch((error) => { if (!cancelled) setPreviewError(String(error)); });
    return () => { cancelled = true; };
  }, [doc, symbol?.id]);
  const bounds = useMemo(() => previewBounds(preview), [preview]);
  if (!doc || !tab) return null;
  const perform = async (operation: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    try { await operation(); } finally { setBusy(false); }
  };
  const startCreate = (convert: boolean) => {
    let count = 1;
    while (doc.symbols?.some((symbol) => symbol.name.toLowerCase() === `${t("library.symbol")} ${count}`.toLowerCase())) count++;
    setNewName(`${t("library.symbol")} ${count}`); setNewKind("graphic"); setConvert(convert); setCreating(true);
  };
  const button = "border border-border px-2 py-1 text-xs hover:bg-accent disabled:opacity-40";
  const input = "w-full border border-border bg-background px-2 py-1 text-xs";
  const canConvert = Boolean(tab.selected.length && layer && !layer.folder && !layer.locked);
  return <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-2" data-library>
    <input aria-label={t("library.search")} placeholder={t("library.search")} value={query} onChange={(event) => setQuery(event.target.value)} className={input} />
    <div className="flex gap-1">
      <button type="button" className={button} disabled={busy} onClick={() => startCreate(false)}>{t("library.new")}</button>
      <button type="button" className={button} disabled={busy || !canConvert} onClick={() => startCreate(true)}>{t("library.convert")}</button>
    </div>
    <div role="listbox" aria-label={t("panel.library")} className="min-h-20 max-h-64 overflow-auto border border-border">
      {(doc.symbols ?? []).filter((symbol) => symbol.name.toLowerCase().includes(query.toLowerCase())).map((symbol) =>
        <button key={symbol.id} type="button" role="option" aria-selected={selected === symbol.id} disabled={busy}
          className={`flex w-full items-center justify-between gap-2 px-2 py-1 text-left text-xs ${selected === symbol.id ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
          onClick={() => setSelected(symbol.id)} onDoubleClick={() => actions.editSymbol(symbol.id)}>
          <span className="truncate" title={symbol.name}>{symbol.name}</span><span className="shrink-0 text-muted-foreground">{usage.get(symbol.id) ?? 0}</span>
        </button>)}
      {!doc.symbols?.length && <p className="p-2 text-xs text-muted-foreground">{t("library.empty")}</p>}
    </div>
    {symbol && <>
      <svg aria-label={t("library.preview")} className="h-36 w-full shrink-0 border border-border bg-white" viewBox={`${bounds.x} ${bounds.y} ${bounds.w} ${bounds.h}`}>
        <PreviewLayers layers={preview} />
      </svg>
      {previewError && <p role="alert" className="text-xs text-destructive">{previewError}</p>}
      <p className="text-xs text-muted-foreground">{t(`library.${symbol.kind ?? "graphic"}`)} · {sceneLength({ id: symbol.id, name: symbol.name, layers: symbol.layers })} {t("library.frames")} · {usage.get(symbol.id) ?? 0} {t("library.uses")}</p>
      <div className="flex gap-1">
        <button type="button" className={button} disabled={busy} onClick={() => actions.editSymbol(symbol.id)}>{t("library.edit")}</button>
        <button type="button" className={button} disabled={busy || !layer || layer.folder || layer.locked || !canPlaceSymbol(doc, tab.sceneId, symbol.id)}
          onClick={() => void perform(() => actions.placeSymbol(symbol.id))}>{t("library.place")}</button>
        <button type="button" className={button} disabled={busy} onClick={() => void perform(() => actions.duplicateSymbol(symbol.id))}>{t("library.duplicate")}</button>
      </div>
      <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void perform(() => actions.setSymbol(symbol.id, name, kind)); }}>
        <label className="text-xs">{t("library.name")}<input className={input} value={name} maxLength={512} onChange={(event) => setName(event.target.value)} /></label>
        <label className="text-xs">{t("library.kind")}<select className={input} value={kind} onChange={(event) => setKind(event.target.value as SymbolDef["kind"])}>
          <option value="graphic">{t("library.graphic")}</option><option value="movieClip">{t("library.movieClip")}</option>
          {symbol.kind === "button" && <option value="button">{t("library.button")}</option>}
        </select></label>
        <div className="flex gap-1">
          <button type="submit" className={button} disabled={busy || !name.trim() || name === symbol.name && kind === (symbol.kind ?? "graphic")}>{t("library.save")}</button>
          <button type="button" className={button} disabled={busy} onClick={() => void perform(async () => {
            if (!await confirm({ title: t("library.deleteTitle"), description: t("library.deleteDescription"), confirmLabel: t("library.delete"), cancelLabel: t("editor.cancel"), destructive: true })) return false;
            return actions.deleteSymbol(symbol.id, true);
          })}>{t("library.delete")}</button>
        </div>
      </form>
    </>}
    <Dialog open={creating} onOpenChange={setCreating}>
      <DialogContent className="sm:rounded-none">
        <DialogHeader><DialogTitle>{t(convert ? "library.convert" : "library.new")}</DialogTitle></DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={(event) => {
          event.preventDefault(); void perform(async () => {
            const result = await actions.createSymbol(newName, newKind, convert);
            if (result) setCreating(false);
            return result;
          });
        }}>
          <label className="text-xs">{t("library.name")}<input autoFocus required maxLength={512} className={input} value={newName} onChange={(event) => setNewName(event.target.value)} /></label>
          <label className="text-xs">{t("library.kind")}<select className={input} value={newKind} onChange={(event) => setNewKind(event.target.value as SymbolDef["kind"])}>
            <option value="graphic">{t("library.graphic")}</option><option value="movieClip">{t("library.movieClip")}</option>
          </select></label>
          <button type="submit" className={button} disabled={busy || !newName.trim()}>{t(convert ? "library.convert" : "library.new")}</button>
        </form>
      </DialogContent>
    </Dialog>
  </div>;
}

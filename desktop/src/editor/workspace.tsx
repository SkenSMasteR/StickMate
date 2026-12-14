import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useMemo,
  useState
} from "react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { createTimelineAudio } from "@/lib/timeline-audio";
import type { TimelineAudio } from "@/lib/timeline-audio";
import { FrameBuffer, PlaybackClock, playbackWindow } from "@/lib/playback";
import { parentMatrixForLayer, stageMatrixForLayer } from "@/lib/layer-parenting";
import { useI18n } from "@/i18n";
import { useConfirm } from "@/lib/confirm";
import { usePrefs } from "@/lib/prefs";
import type { ViewPrefs } from "@/lib/view";
import { askGifOpen, askImageOpen, mediaGif, mediaRead, mediaSequence } from "@/lib/media";
import type { AnimationFrame, MediaInfo } from "@/lib/media";
import {
  docAddFolder,
  docAddFigure,
  docAddLayer,
  docAddScene,
  docAlignShapes,
  docAttachArt,
  docClose,
  docDelete,
  docDeleteShapes,
  docDetachArt,
  docDrawUpdate,
  docDuplicateScene,
  docErase,
  docEvaluate,
  docSetLayerGuide,
  docMeasureShapes,
  docFlipShapes,
  docGet,
  docGroupShapes,
  docInsertFrame,
  docKeyframe,
  docMoveLayer,
  docMoveScene,
  docNew,
  docPaintShape,
  docPoseFigure,
  docRemoveFrame,
  docRemoveFolder,
  docRemoveLayer,
  docRemoveScene,
  docRename,
  docRenameScene,
  docReorderShapes,
  docReachFigure,
  docReplaceShape,
  docSetFrames,
  docSetKeyframes,
  docSetLabel,
  docSetLayer,
  docSetTransform,
  docSetTween,
  docShapeBool,
  docTransformShapes,
  docUndo,
  docUngroupShape,
  docRedo,
  findLayer,
  heldKey,
  identityTransform,
  sceneLength,
  unionBounds,
  unionBoxes
} from "@/lib/document";
import type {
  AlignMode,
  AlignReference,
  Affine,
  Blend,
  BoolOp,
  Bounds,
  Document,
  Effect,
  Easing,
  EvalFrame,
  Layer,
  Point,
  Scene,
  Shape,
  Transform
} from "@/lib/document";
import {
  docCopyFrames,
  docDuplicateFrames,
  docInsertFrames,
  docMoveFrames,
  docPasteFrames,
  docRemoveFrames,
  frameClipboard,
  setFrameClipboard
} from "@/lib/frames";
import { docDuplicateLayer } from "@/lib/tauri";
import { docCopyShapes, docPasteShapes } from "@/lib/shapes";
import type { ShapeClip } from "@/lib/shapes";
import { docCreateSymbol, docSetSymbol, docDuplicateSymbol, docDeleteSymbol, docPlaceSymbol, docConvertSymbol, resolveTimeline, symbolTimeline } from "@/lib/symbols";
import type { SymbolDef } from "@/lib/document";

export type Tool =
  | "select"
  | "pencil"
  | "brush"
  | "eraser"
  | "line"
  | "rect"
  | "ellipse"
  | "polygon"
  | "fill"
  | "eyedropper"
  | "text"
  | "pen"
  | "node"
  | "width"
  | "figure";

export interface TimelineLocation {
  sceneId: string;
  layerId: string;
  frame: number;
  selected: number[];
}

export interface TabState {
  sceneId: string;
  layerId: string;
  editStack: TimelineLocation[];
  collapsedFolders: string[];
  frame: number;
  selectedFrames: number[];
  loopStart: number | null;
  loopEnd: number | null;
  tool: Tool;
  playing: boolean;
  muted: boolean;
  loop: boolean;
  onion: boolean;
  onionRange: number;
  futureOnion: boolean;
  selected: number[];
  pivot: Point | null;
  selectedNode: number | null;
  selectedBone: number | null;
  alignReference: AlignReference;
  stroke: string;
  fill: string;
  strokeWidth: number;
  smoothing: number;
  brushWeight: boolean;
  stabilize: boolean;
  stabilization: number;
  sides: number;
  eraserWidth: number;
  fontSize: number;
  fontFamily: string;
  zoom: number;
}

export interface NewDocument {
  name: string;
  width: number;
  height: number;
  fps: number;
  background: string;
}

function firstTab(doc: Document): TabState {
  const scene = doc.scenes[0];
  return {
    sceneId: scene.id,
    layerId: scene.layers[0].id,
    editStack: [],
    collapsedFolders: [],
    frame: 0,
    selectedFrames: [],
    loopStart: null,
    loopEnd: null,
    tool: "pencil",
    playing: false,
    muted: false,
    loop: true,
    onion: false,
    onionRange: 2,
    futureOnion: true,
    selected: [],
    pivot: null,
    selectedNode: null,
    selectedBone: null,
    alignReference: "selection",
    stroke: "#000000",
    fill: "#3b82f6",
    strokeWidth: 3,
    smoothing: 30,
    brushWeight: true,
    stabilize: false,
    stabilization: 50,
    sides: 5,
    eraserWidth: 20,
    fontSize: 32,
    fontFamily: "Segoe UI",
    zoom: 1
  };
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high);
}

function bitmapAt(
  stageWidth: number,
  stageHeight: number,
  image: { source: string; width: number; height: number }
): Shape {
  const scale = Math.min(1, stageWidth / image.width, stageHeight / image.height);
  const w = image.width * scale;
  const h = image.height * scale;
  return {
    kind: "Bitmap",
    x: (stageWidth - w) / 2,
    y: (stageHeight - h) / 2,
    w,
    h,
    source: image.source
  };
}

function firstIn(doc: Document, sceneId: string, parentId: string | null): Layer | null {
  const target = resolveTimeline(doc, sceneId);
  if (!target) {
    return null;
  }
  const list = parentId ? findLayer(target.layers, parentId)?.children ?? [] : target.layers;
  return list[0] ?? null;
}

function frameRange(start: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => start + index);
}

interface PendingInk {
  docId: string;
  sceneId: string;
  layerId: string;
  frame: number;
  shape: Shape;
}

interface WorkspaceValue {
  ids: string[];
  activeId: string | null;
  docs: Record<string, Document>;
  doc: Document | null;
  scene: Scene | null;
  layer: Layer | null;
  tab: TabState | null;
  frame: number;
  total: number;
  frames: EvalFrame[];
  pendingInk: PendingInk[];
  transform: Transform;
  parentMatrix: Affine | null;
  selectedBounds: Bounds | null;
  create: (input: NewDocument) => Promise<string | null>;
  open: (id: string) => Promise<boolean>;
  close: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  activate: (id: string) => void;
  setTab: (patch: Partial<TabState>) => void;
  actions: Actions;
}

export interface Actions {
  createSymbol: (name: string, kind: SymbolDef["kind"], convert: boolean) => Promise<boolean>;
  setSymbol: (id: string, name: string, kind: SymbolDef["kind"]) => Promise<boolean>;
  duplicateSymbol: (id: string) => Promise<boolean>;
  deleteSymbol: (id: string, removeInstances: boolean) => Promise<boolean>;
  placeSymbol: (id: string) => Promise<boolean>;
  editSymbol: (id: string) => void;
  exitSymbol: () => void;
  setTool: (tool: Tool) => void;
  select: (index: number | null) => void;
  selectMany: (indices: number[]) => void;
  toggleSelect: (index: number) => void;
  transformShapes: (
    pivot: Point,
    dx: number,
    dy: number,
    sx: number,
    sy: number,
    rotation: number
  ) => void;
  flipSelected: (horizontal: boolean) => void;
  rotateSelected: (degrees: number) => void;
  reorderSelected: (toFront: boolean) => void;
  nudgeSelected: (dx: number, dy: number) => void;
  alignSelected: (mode: AlignMode) => void;
  groupSelected: () => void;
  ungroupSelected: () => void;
  shapeBool: (op: BoolOp) => void;
  copySelected: () => Promise<void>;
  pasteSelected: () => Promise<void>;
  selectLayer: (layerId: string) => void;
  selectScene: (sceneId: string) => void;
  seek: (frame: number) => void;
  step: (delta: number) => void;
  stepKeyframe: (direction: number) => void;
  togglePlay: () => void;
  toggleMute: () => void;
  toggleLoop: () => void;
  toggleOnion: () => void;
  setOnionRange: (range: number) => void;
  setView: (patch: Partial<ViewPrefs>) => void;
  zoomBy: (factor: number) => void;
  zoomFit: () => void;
  draw: (shape: Shape) => void;
  drawFigure: (x: number, y: number) => void;
  importImage: () => void;
  importSequence: () => void;
  importGif: () => void;
  poseFigure: (index: number, bone: number, target: Point) => void;
  reachFigure: (index: number, bone: number, target: Point) => void;
  attachArt: () => void;
  detachArt: () => void;
  erase: (path: Point[]) => void;
  paintShape: (index: number, color: string) => void;
  replaceShape: (index: number, shape: Shape) => Promise<boolean>;
  deleteSelected: () => void;
  setTransform: (patch: Partial<Transform>) => void;
  insertFrame: () => void;
  keyframe: (blank: boolean) => void;
  removeFrame: () => void;
  insertFrames: (count: number) => void;
  removeFrames: (count: number) => void;
  copyFrames: () => void;
  pasteFrames: () => void;
  duplicateFrames: () => void;
  moveFrames: (target: number) => void;
  setSelectedFrames: (frames: number[]) => void;
  setLoopRange: (start: number | null, end: number | null) => void;
  toggleTween: () => void;
  setEasing: (easing: Easing) => void;
  setLabel: (label: string) => void;
  addLayer: (parentId?: string | null) => void;
  addFolder: (parentId?: string | null) => void;
  unwrapFolder: (folderId: string) => void;
  toggleFolder: (folderId: string) => void;
  renameLayer: (layerId: string, name: string) => void;
  setLayerFlags: (
    layerId: string,
    patch: {
      visible?: boolean;
      locked?: boolean;
      opacity?: number;
      blend?: Blend;
      effects?: Effect[];
      masked?: boolean;
    }
  ) => void;
  setLayerGuide: (layerId: string, guide: boolean) => void;
  moveLayer: (layerId: string, index: number, parentId?: string | null) => void;
  removeLayer: (layerId: string) => void;
  duplicateLayer: (layerId: string) => void;
  addScene: () => void;
  renameScene: (sceneId: string, name: string) => void;
  moveScene: (sceneId: string, index: number) => void;
  duplicateScene: (sceneId: string) => void;
  removeScene: (sceneId: string) => void;
  renameDoc: (name: string) => void;
  undo: () => void;
  redo: () => void;
}

const WorkspaceContext = createContext<WorkspaceValue | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const confirm = useConfirm();
  const prefs = usePrefs();
  const [docs, setDocs] = useState<Record<string, Document>>({});
  const [ids, setIds] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [tabs, setTabs] = useState<Record<string, TabState>>({});
  const [pendingInk, setPendingInk] = useState<PendingInk[]>([]);
  const acceptedInk = useRef(new WeakSet<PendingInk>());
  const inkRef = useRef<PendingInk[]>([]);
  const removeInk = useCallback((finished: Set<PendingInk>) => {
    inkRef.current = inkRef.current.filter((entry) => !finished.has(entry));
    setPendingInk(inkRef.current);
  }, []);
  const [evaluation, setEvaluation] = useState<{ docId: string; sceneId: string; frames: EvalFrame[] } | null>(null);
  const evaluationBuffer = useRef<{ doc: Document; sceneId: string; buffer: FrameBuffer } | null>(null);
  const playbackClock = useRef<{ doc: Document; sceneId: string; clock: PlaybackClock } | null>(null);
  const shapeClipboard = useRef<Promise<ShapeClip | null>>(Promise.resolve(null));

  const doc = activeId ? docs[activeId] ?? null : null;
  const tab = activeId ? tabs[activeId] ?? null : null;
  const scene = useMemo(() => doc && tab
    ? resolveTimeline(doc, tab.sceneId) ?? doc.scenes[0] : null, [doc, tab?.sceneId]);
  const layer =
    scene && tab
      ? findLayer(scene.layers, tab.layerId) ?? scene.layers[0]
      : null;
  const total = scene ? sceneLength(scene) : 1;
  const frame = tab ? clamp(tab.frame, 0, total - 1) : 0;
  const frames = evaluation?.docId === doc?.id && evaluation?.sceneId === scene?.id ? evaluation?.frames ?? [] : [];
  const currentFrame = frames.find((item) => item.frame === frame);
  const evaluated = currentFrame && layer ? findLayer(currentFrame.layers, layer.id) : undefined;
  const parentMatrix = evaluated ? evaluated.parentMatrix ?? null : (scene && layer
    ? stageMatrixForLayer(scene, layer.id, frame, heldKey(layer, frame)?.parentLayer
      ? parentMatrixForLayer(scene.layers, layer.id, frame) : null) : null);
  const transform =
    evaluated?.transform ??
    (layer
      ? heldKey(layer, frame)?.transform ?? identityTransform
      : identityTransform);

  const [measurement, setMeasurement] = useState<{ doc: Document; sceneId: string; layerId: string; frame: number; indices: string; bounds: Bounds | null } | null>(null);
  const selectionKey = (tab?.selected ?? []).join(",");
  const selectedBounds = measurement?.doc === doc && measurement?.sceneId === scene?.id
    && measurement?.layerId === layer?.id && measurement?.frame === frame && measurement?.indices === selectionKey
    ? measurement.bounds : unionBounds(evaluated?.shapes ?? (layer && frame < layer.length ? heldKey(layer, frame)?.shapes : []) ?? [], tab?.selected ?? []);
  useEffect(() => {
    if (!doc || !scene || !layer || layer.folder || frame >= layer.length || !tab?.selected.length || tab.playing) {
      setMeasurement(null);
      return;
    }
    let cancelled = false;
    docMeasureShapes(doc.id, scene.id, layer.id, frame, tab.selected).then((bounds) => {
      if (!cancelled) setMeasurement({ doc, sceneId: scene.id, layerId: layer.id, frame, indices: selectionKey, bounds: unionBoxes(bounds) });
    }).catch((error) => { if (!cancelled) toast.error(String(error)); });
    return () => { cancelled = true; };
  }, [doc, scene?.id, layer?.id, frame, selectionKey, tab?.playing]);

  const setTab = useCallback(
    (patch: Partial<TabState>) => {
      setTabs((prev) => {
        if (!activeId || !prev[activeId]) {
          return prev;
        }
        return { ...prev, [activeId]: { ...prev[activeId], ...patch } };
      });
    },
    [activeId]
  );

  useEffect(() => {
    if (!doc || !tab || resolveTimeline(doc, tab.sceneId)) return;
    const stack = [...(tab.editStack ?? [])];
    let location = stack.pop();
    while (location && !resolveTimeline(doc, location.sceneId)) location = stack.pop();
    const target = location ? resolveTimeline(doc, location.sceneId)! : doc.scenes[0];
    setTab({ sceneId: target.id, layerId: location?.layerId ?? target.layers[0].id,
      frame: location?.frame ?? 0, selected: [], selectedFrames: [], editStack: stack, playing: false });
  }, [doc, tab?.sceneId, setTab]);

  const adopt = useCallback((next: Document) => {
    setDocs((prev) => ({ ...prev, [next.id]: next }));
    setIds((prev) => (prev.includes(next.id) ? prev : [...prev, next.id]));
    setTabs((prev) => (prev[next.id] ? prev : { ...prev, [next.id]: firstTab(next) }));
    setActiveId(next.id);
  }, []);

  const create = useCallback(
    async (input: NewDocument) => {
      try {
        const next = await docNew(input.name, input.width, input.height, input.fps, input.background);
        adopt(next);
        return next.id;
      } catch (error) {
        toast.error(String(error));
        return null;
      }
    },
    [adopt]
  );

  const open = useCallback(
    async (id: string) => {
      try {
        adopt(await docGet(id));
        return true;
      } catch (error) {
        toast.error(String(error));
        return false;
      }
    },
    [adopt]
  );

  const forget = useCallback((id: string) => {
    setIds((prev) => {
      const next = prev.filter((item) => item !== id);
      setActiveId((current) => (current === id ? next[next.length - 1] ?? null : current));
      return next;
    });
    setDocs((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setTabs((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const close = useCallback(
    async (id: string) => {
      try {
        await docClose(id);
        forget(id);
      } catch (error) {
        toast.error(String(error));
      }
    },
    [forget]
  );

  const remove = useCallback(
    async (id: string) => {
      const name = docs[id]?.name ?? id;
      const accepted = await confirm({
        title: t("editor.deleteProject"),
        description: name,
        confirmLabel: t("editor.delete"),
        cancelLabel: t("editor.cancel"),
        destructive: true
      });
      if (!accepted) {
        return;
      }
      try {
        await docDelete(id);
        forget(id);
        toast.success(`${t("editor.projectDeleted")} ${name}`);
      } catch (error) {
        toast.error(String(error));
      }
    },
    [confirm, docs, forget, t]
  );

  const run = useCallback(
    (promise: Promise<Document>): Promise<boolean> => {
      const id = activeId;
      if (!id) {
        return Promise.resolve(false);
      }
      return promise
        .then((next) => {
          setDocs((prev) => ({ ...prev, [id]: next }));
          return true;
        })
        .catch((error) => {
          toast.error(String(error));
          return false;
        });
    },
    [activeId]
  );

  const edit = useCallback(
    (change: (doc: Document, scene: Scene, layer: Layer) => Promise<Document>) => {
      if (!doc || !scene || !layer) {
        return Promise.resolve(false);
      }
      return run(change(doc, scene, layer));
    },
    [doc, layer, run, scene]
  );

  const onion = tab?.onion ?? false;
  const onionRange = tab?.onionRange ?? 2;
  const futureOnion = tab?.futureOnion ?? true;
  const playing = tab?.playing ?? false;
  const audioRef = useRef<TimelineAudio | null>(null);
  const reusableAudioRef = useRef<TimelineAudio | null>(null);
  const audioRequestRef = useRef(0);
  const pendingAudioRef = useRef<number | null>(null);
  const audioFrameRef = useRef(frame);
  useEffect(() => {
    if (!doc || !scene) { reusableAudioRef.current = null; return; }
    const previous = reusableAudioRef.current;
    reusableAudioRef.current = null;
    const audio = createTimelineAudio(scene.id.startsWith("symbol:") ? { ...doc, scenes: [scene] } : doc, scene.id, previous ?? undefined);
    audioRef.current = audio;
    audio.ready().catch((error) => toast.error(String(error)));
    return () => { reusableAudioRef.current = audio; audio.dispose(); if (audioRef.current === audio) audioRef.current = null; };
  }, [doc, scene]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const previous = audioFrameRef.current;
    audioFrameRef.current = frame;
    audio.setMuted(tab?.muted ?? false);
    if (!playing) { audio.stop(); return; }
    if (audio.hasSounds) {
      const position = audio.position();
      if (position === null || frame < previous) {
        audio.start(frame / (doc?.fps ?? 24)).catch((error) => { toast.error(String(error)); setTab({ playing: false }); });
      }
    }
  }, [playing, tab?.muted, frame, doc, scene]);
  const playback = playing ? playbackWindow(frame, total, tab?.loopStart ?? null, tab?.loopEnd ?? null, tab?.loop ?? false) : null;
  const start = playback?.start ?? (onion ? Math.max(0, frame - onionRange) : frame);
  const end = playback?.end ?? (onion && futureOnion ? Math.min(total - 1, frame + onionRange) : frame);

  useEffect(() => {
    if (!doc || !scene) {
      setEvaluation(null);
      evaluationBuffer.current = null;
      return;
    }
    let cancelled = false;
    const finished = new Set(inkRef.current.filter((entry) =>
      entry.docId === doc.id && acceptedInk.current.has(entry)
    ));
    if (evaluationBuffer.current?.doc !== doc || evaluationBuffer.current.sceneId !== scene.id) {
      evaluationBuffer.current = { doc, sceneId: scene.id, buffer: new FrameBuffer((from, to) => docEvaluate(doc.id, scene.id, from, to, true)) };
    }
    const buffer = evaluationBuffer.current.buffer;
    const retained = playback?.retained ?? [{ start, end }];
    buffer.retain(retained);
    const publish = () => {
      setEvaluation({ docId: doc.id, sceneId: scene.id, frames: buffer.read() });
    };
    buffer.load(start, end)
      .then(async () => {
        if (cancelled) return;
        publish();
        if (finished.size) removeInk(finished);
        for (const range of playback?.prefetch ?? []) {
          if (cancelled) break;
          await buffer.load(range.start, range.end);
          if (!cancelled) publish();
        }
      })
      .catch((error) => {
        if (!cancelled) {
          toast.error(String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [doc, scene, start, end, playing, tab?.loop, tab?.loopStart, tab?.loopEnd, total, removeInk]);

  useEffect(() => {
    if (!doc || !scene || !tab?.playing) {
      playbackClock.current = null;
      return;
    }
    if (!currentFrame) return;
    const now = performance.now();
    if (playbackClock.current?.doc !== doc || playbackClock.current.sceneId !== scene.id) {
      playbackClock.current = { doc, sceneId: scene.id, clock: new PlaybackClock(frame, now, doc.fps) };
    }
    const clock = playbackClock.current.clock;
    const { loopStart: rangeStart, loopEnd: rangeEnd } = tab;
    const ranged = rangeStart !== null && rangeEnd !== null;
    const loopEnd = ranged ? Math.min(rangeEnd, total - 1) : total - 1;
    const loopStart = ranged ? Math.min(rangeStart, loopEnd) : 0;
    clock.observe(frame, now, tab.loop ? loopStart : undefined, tab.loop ? loopEnd : undefined);
    const timer = window.setTimeout(() => {
      const next = clock.next(frame, performance.now(), audioRef.current?.position());
      setTabs((prev) => {
        const current = prev[doc.id];
        if (!current?.playing || current.sceneId !== scene.id || clamp(current.frame, 0, total - 1) !== frame) {
          return prev;
        }
        const loopStart = current.loopStart;
        const loopEnd = current.loopEnd;
        const ranged = loopStart !== null && loopEnd !== null;
        const end = ranged ? Math.min(loopEnd, total - 1) : total - 1;
        const resume = ranged ? Math.min(loopStart, end) : 0;
        if (next < total && next <= end) {
          return { ...prev, [doc.id]: { ...current, frame: next } };
        }
        if (current.loop) {
          return { ...prev, [doc.id]: { ...current, frame: resume + (next - end - 1) % (end - resume + 1) } };
        }
        if (ranged) {
          return { ...prev, [doc.id]: { ...current, frame: end, playing: false } };
        }
        const index = doc.scenes.findIndex((item) => item.id === current.sceneId);
        const following = index >= 0 ? doc.scenes[index + 1] : undefined;
        if (!following) {
          return { ...prev, [doc.id]: { ...current, frame: total - 1, playing: false } };
        }
        return {
          ...prev,
          [doc.id]: {
            ...current,
            sceneId: following.id,
            layerId: following.layers[0].id,
            frame: 0,
            selected: [],
            pivot: null,
            selectedFrames: []
          }
        };
      });
    }, clock.delay(frame, now));
    return () => window.clearTimeout(timer);
  }, [doc, scene, tab?.playing, tab?.loop, tab?.loopStart, tab?.loopEnd, total, currentFrame, frame]);

  const selectionStart = (): number => {
    const selected = tab?.selectedFrames ?? [];
    return selected.length > 0 ? selected[0] : frame;
  };

  const selectionCount = (): number => {
    const selected = tab?.selectedFrames ?? [];
    return selected.length > 0 ? selected[selected.length - 1] - selected[0] + 1 : 1;
  };

  const actions: Actions = {
    createSymbol: async (name, kind, convert) => {
      if (!doc || !scene || !layer || !tab) return false;
      const origin = unionBounds(heldKey(layer, frame)?.shapes ?? [], tab.selected);
      const point = origin ? { x: origin.x + origin.w / 2, y: origin.y + origin.h / 2 } : { x: 0, y: 0 };
      const result = await run(convert
        ? docConvertSymbol(doc.id, scene.id, layer.id, frame, tab.selected, name, kind, point)
        : docCreateSymbol(doc.id, name, kind));
      if (result && convert) setTab({ selected: [Math.min(...tab.selected)], pivot: null, selectedNode: null });
      return result;
    },
    setSymbol: (id, name, kind) => doc ? run(docSetSymbol(doc.id, id, name, kind)) : Promise.resolve(false),
    duplicateSymbol: (id) => doc ? run(docDuplicateSymbol(doc.id, id)) : Promise.resolve(false),
    deleteSymbol: (id, removeInstances) => doc ? run(docDeleteSymbol(doc.id, id, removeInstances)) : Promise.resolve(false),
    placeSymbol: async (id) => {
      if (!doc || !scene || !layer) return false;
      const index = heldKey(layer, frame)?.shapes.length ?? 0;
      const center = scene.id.startsWith("symbol:") ? { x: 0, y: 0 } : { x: doc.width / 2, y: doc.height / 2 };
      const dx = center.x - transform.x;
      const dy = center.y - transform.y;
      const angle = -transform.rotation * Math.PI / 180;
      const origin = { x: (dx * Math.cos(angle) - dy * Math.sin(angle)) / transform.scale,
        y: (dx * Math.sin(angle) + dy * Math.cos(angle)) / transform.scale };
      const result = await run(docPlaceSymbol(doc.id, scene.id, layer.id, frame, id, origin));
      if (result) setTab({ selected: [index], pivot: null, selectedNode: null, tool: "select" });
      return result;
    },
    editSymbol: (id) => {
      if (!doc || !tab || tab.sceneId === symbolTimeline(id)) return;
      const target = resolveTimeline(doc, symbolTimeline(id));
      if (!target) return;
      setTab({ sceneId: target.id, layerId: target.layers[0].id, frame: 0, selected: [], selectedFrames: [],
        editStack: [...(tab.editStack ?? []), { sceneId: tab.sceneId, layerId: tab.layerId, frame, selected: tab.selected }],
        playing: false, loopStart: null, loopEnd: null, pivot: null, selectedNode: null });
    },
    exitSymbol: () => {
      if (!doc || !tab) return;
      const stack = [...(tab.editStack ?? [])];
      let location = stack.pop();
      while (location && !resolveTimeline(doc, location.sceneId)) location = stack.pop();
      const target = location ? resolveTimeline(doc, location.sceneId)! : doc.scenes[0];
      setTab({ sceneId: target.id, layerId: location?.layerId ?? target.layers[0].id, frame: location?.frame ?? 0,
        selected: location?.selected ?? [], selectedFrames: [], editStack: stack, playing: false,
        loopStart: null, loopEnd: null, pivot: null, selectedNode: null });
    },
    setTool: (tool) => setTab({ tool, selected: [], pivot: null, selectedNode: null }),
    select: (index) =>
      setTab({ selected: index === null ? [] : [index], pivot: null, selectedNode: null }),
    selectMany: (indices) =>
      setTab({
        selected: [...new Set(indices)].sort((a, b) => a - b),
        pivot: null,
        selectedNode: null
      }),
    toggleSelect: (index) => {
      const current = tab?.selected ?? [];
      setTab({
        selected: current.includes(index)
          ? current.filter((item) => item !== index)
          : [...current, index],
        pivot: null,
        selectedNode: null
      });
    },
    transformShapes: (pivot, dx, dy, sx, sy, rotation) => {
      const indices = tab?.selected ?? [];
      if (indices.length === 0) {
        return;
      }
      edit((d, s, l) =>
        docTransformShapes(d.id, s.id, l.id, frame, indices, pivot, dx, dy, sx, sy, rotation)
      );
    },
    flipSelected: (horizontal) => {
      if (!tab?.selected.length || !selectedBounds || tab.playing) return;
      const pivot = tab.pivot ?? { x: selectedBounds.x + selectedBounds.w / 2, y: selectedBounds.y + selectedBounds.h / 2 };
      void edit((d, s, l) => docFlipShapes(d.id, s.id, l.id, frame, tab.selected, pivot, horizontal));
    },
    rotateSelected: (degrees) => {
      if (!tab?.selected.length || !selectedBounds || tab.playing || !Number.isFinite(degrees)) return;
      const pivot = tab.pivot ?? { x: selectedBounds.x + selectedBounds.w / 2, y: selectedBounds.y + selectedBounds.h / 2 };
      actions.transformShapes(pivot, 0, 0, 1, 1, degrees);
    },
    reorderSelected: (toFront) => {
      const indices = tab?.selected ?? [];
      if (indices.length === 0 || !layer) {
        return;
      }
      const count = heldKey(layer, frame)?.shapes.length ?? 0;
      void edit((d, s, l) =>
        docReorderShapes(d.id, s.id, l.id, frame, indices, toFront)
      ).then((ok) => {
        if (ok) {
          const start = toFront ? count - indices.length : 0;
          setTab({ selected: frameRange(start, indices.length), pivot: null });
        }
      });
    },
    nudgeSelected: (dx, dy) => {
      if (tab?.tool !== "select" || tab.playing || layer?.locked || !tab.selected.length) {
        return;
      }
      const angle = (transform.rotation * Math.PI) / 180;
      const x = (dx * Math.cos(angle) + dy * Math.sin(angle)) / transform.scale;
      const y = (-dx * Math.sin(angle) + dy * Math.cos(angle)) / transform.scale;
      actions.transformShapes({ x: 0, y: 0 }, x, y, 1, 1, 0);
    },
    alignSelected: (mode) => {
      const indices = tab?.selected ?? [];
      if (indices.length === 0) {
        return;
      }
      const reference = tab?.alignReference ?? "selection";
      edit((d, s, l) =>
        docAlignShapes(d.id, s.id, l.id, frame, indices, mode, reference)
      );
    },
    groupSelected: () => {
      const indices = tab?.selected ?? [];
      if (indices.length < 2 || tab?.playing || layer?.locked) {
        return;
      }
      const sorted = [...new Set(indices)].sort((a, b) => a - b);
      void edit((d, s, l) => docGroupShapes(d.id, s.id, l.id, frame, sorted)).then((ok) => {
        if (ok) {
          setTab({ selected: [sorted[0]], pivot: null, selectedNode: null });
        }
      });
    },
    ungroupSelected: () => {
      const indices = tab?.selected ?? [];
      if (indices.length !== 1 || tab?.playing || !layer || layer.locked) {
        return;
      }
      const index = indices[0];
      const shape = heldKey(layer, frame)?.shapes[index];
      if (shape?.kind !== "Group") {
        return;
      }
      const count = shape.children.length;
      void edit((d, s, l) => docUngroupShape(d.id, s.id, l.id, frame, index)).then((ok) => {
        if (ok) {
          setTab({ selected: frameRange(index, count), pivot: null, selectedNode: null });
        }
      });
    },
    shapeBool: (op) => {
      if (!doc || !scene || !layer || !tab || tab.playing || layer.locked) {
        return;
      }
      const sorted = [...new Set(tab.selected)].sort((a, b) => a - b);
      if (sorted.length < 2) {
        return;
      }
      const before = heldKey(layer, frame)?.shapes.length ?? 0;
      void docShapeBool(doc.id, scene.id, layer.id, frame, sorted, op)
        .then((next) => {
          const nextScene = next.scenes.find((item) => item.id === scene.id);
          const nextLayer = nextScene ? findLayer(nextScene.layers, layer.id) : undefined;
          const after = nextLayer ? heldKey(nextLayer, frame)?.shapes.length ?? 0 : before;
          setDocs((prev) => (prev[doc.id] ? { ...prev, [doc.id]: next } : prev));
          setTab({
            selected: frameRange(sorted[0], Math.max(1, after - before + sorted.length)),
            pivot: null,
            selectedNode: null
          });
        })
        .catch((error) => {
          toast.error(String(error));
        });
    },
    copySelected: async () => {
      if (!doc || !scene || !layer || !tab || tab.playing || !tab.selected.length) {
        return;
      }
      const previous = shapeClipboard.current;
      const pending = docCopyShapes(doc.id, scene.id, layer.id, frame, tab.selected)
        .catch((error) => {
          toast.error(String(error));
          return previous;
        });
      shapeClipboard.current = pending;
      await pending;
    },
    pasteSelected: async () => {
      if (!doc || !scene || !layer || !tab || tab.playing || layer.locked) {
        return;
      }
      const clip = await shapeClipboard.current;
      if (!clip?.shapes.length) {
        return;
      }
      try {
        const result = await docPasteShapes(doc.id, scene.id, layer.id, frame, clip);
        setDocs((prev) => prev[doc.id] ? { ...prev, [doc.id]: result.document } : prev);
        setTabs((prev) => {
          const current = prev[doc.id];
          if (!current || current.sceneId !== scene.id || current.layerId !== layer.id
            || current.frame !== tab.frame) {
            return prev;
          }
          return {
            ...prev,
            [doc.id]: { ...current, selected: result.indices, pivot: null, selectedNode: null }
          };
        });
      } catch (error) {
        toast.error(String(error));
      }
    },
    selectLayer: (layerId) => setTab({ layerId, selected: [], pivot: null, selectedFrames: [] }),
    selectScene: (sceneId) => {
      const next = doc?.scenes.find((item) => item.id === sceneId);
      if (!next) {
        return;
      }
      setTab({
        sceneId,
        editStack: [],
        layerId: next.layers[0].id,
        frame: 0,
        selected: [],
        pivot: null,
        selectedFrames: [],
        playing: false
      });
    },
    stepKeyframe: (direction) => {
      const keys = layer?.keys ?? [];
      const target = direction < 0
        ? [...keys].reverse().find((key) => key.frame < frame)
        : keys.find((key) => key.frame > frame);
      if (target) {
        setTab({ frame: target.frame, playing: false, selectedFrames: [] });
      }
    },
    seek: (next) => setTab({ frame: clamp(next, 0, total - 1), playing: false }),
    step: (delta) =>
      setTab({ frame: clamp(frame + delta, 0, total - 1), playing: false }),
    togglePlay: () => {
      if (tab?.playing || pendingAudioRef.current !== null) {
        audioRequestRef.current += 1;
        pendingAudioRef.current = null;
        audioRef.current?.stop();
        setTab({ playing: false });
        return;
      }
      const audio = audioRef.current;
      if (!audio?.hasSounds) { setTab({ playing: true }); return; }
      audio.setMuted(tab?.muted ?? false);
      const request = ++audioRequestRef.current;
      pendingAudioRef.current = request;
      void audio.start(frame / (doc?.fps ?? 24)).then(() => {
        if (audioRequestRef.current === request && audioRef.current === audio && audio.position() !== null) setTab({ playing: true });
      }).catch((error) => { if (audioRequestRef.current === request) toast.error(String(error)); })
        .finally(() => { if (pendingAudioRef.current === request) pendingAudioRef.current = null; });
    },
    toggleMute: () => setTab({ muted: !tab?.muted }),
    toggleLoop: () => setTab({ loop: !tab?.loop }),
    toggleOnion: () => setTab({ onion: !tab?.onion }),
    setOnionRange: (range) => setTab({ onionRange: clamp(range, 1, 5) }),
    setView: (patch) => {
      void prefs.update({ view: { ...prefs.prefs.view, ...patch } });
    },
    zoomBy: (factor) => setTab({ zoom: clamp((tab?.zoom ?? 1) * factor, 0.1, 8) }),
    zoomFit: () => setTab({ zoom: 1 }),
    draw: (shape) => edit((d, s, l) => {
      const entry = { docId: d.id, sceneId: s.id, layerId: l.id, frame, shape };
      inkRef.current = [...inkRef.current, entry];
      setPendingInk(inkRef.current);
      return docDrawUpdate(d, s.id, l.id, frame, shape).then((next) => {
        acceptedInk.current.add(entry);
        return next;
      }).catch((error) => {
        removeInk(new Set([entry]));
        throw error;
      });
    }),
    drawFigure: (x, y) => {
      if (!doc || !layer || layer.locked) {
        return;
      }
      const count = heldKey(layer, frame)?.shapes.length ?? 0;
      void edit((d, s, l) =>
        docAddFigure(d.id, s.id, l.id, frame, x, y, Math.round(doc.height * 0.6))
      ).then((ok) => {
        if (ok) {
          setTab({ selected: [count], selectedBone: 0, selectedNode: null, pivot: null });
        }
      });
    },
    importImage: () => {
      if (!doc || !layer || layer.locked) {
        return;
      }
      const count = heldKey(layer, frame)?.shapes.length ?? 0;
      const place = (image: MediaInfo) =>
        edit((d, s, l) => docDrawUpdate(d, s.id, l.id, frame, bitmapAt(d.width, d.height, image)));
      void askImageOpen()
        .then((path) => (path === null ? null : mediaRead(path)))
        .then((image) => (image === null ? Promise.resolve(false) : place(image)))
        .then((ok) => {
          if (ok) {
            setTab({ selected: [count], selectedBone: null, selectedNode: null, pivot: null });
          }
        })
        .catch((error) => {
          toast.error(String(error));
        });
    },
    importSequence: () => {
      if (!doc || !layer || layer.locked) {
        return;
      }
      const place = (images: MediaInfo[]) =>
        edit((d, s, l) =>
          docSetKeyframes(
            d.id,
            s.id,
            l.id,
            frame,
            images.map((image) => [bitmapAt(d.width, d.height, image)])
          )
        );
      void askImageOpen()
        .then((path) => (path === null ? null : mediaSequence(path)))
        .then((images) => (images === null ? Promise.resolve(false) : place(images)))
        .then((ok) => {
          if (ok) {
            setTab({ selected: [0], selectedBone: null, selectedNode: null, pivot: null });
          }
        })
        .catch((error) => {
          toast.error(String(error));
        });
    },
    importGif: () => {
      if (!doc || !layer || layer.locked) {
        return;
      }
      const place = (frames: AnimationFrame[]) =>
        edit((d, s, l) =>
          docSetFrames(
            d.id,
            s.id,
            l.id,
            frame,
            frames.map((image) => ({
              shapes: [bitmapAt(d.width, d.height, image)],
              span: Math.max(1, Math.round((image.delay * d.fps) / 1000))
            }))
          )
        );
      void askGifOpen()
        .then((path) => (path === null ? null : mediaGif(path)))
        .then((frames) => (frames === null ? Promise.resolve(false) : place(frames)))
        .then((ok) => {
          if (ok) {
            setTab({ selected: [0], selectedBone: null, selectedNode: null, pivot: null });
          }
        })
        .catch((error) => {
          toast.error(String(error));
        });
    },
    poseFigure: (index, bone, target) =>
      edit((d, s, l) => docPoseFigure(d.id, s.id, l.id, frame, index, bone, target)),
    reachFigure: (index, bone, target) =>
      edit((d, s, l) => docReachFigure(d.id, s.id, l.id, frame, index, bone, target)),
    attachArt: () => {
      const shapes = layer ? heldKey(layer, frame)?.shapes ?? [] : [];
      const indices = [...new Set(tab?.selected ?? [])].sort((a, b) => a - b);
      const figures = indices.filter((index) => shapes[index]?.kind === "Figure");
      const [index] = figures;
      const bone = tab?.selectedBone ?? null;
      const art =
        figures.length === 1 && index !== undefined
          ? indices.filter((item) => item !== index)
          : [];
      if (index === undefined || bone === null || art.length === 0 || !layer || layer.locked) {
        toast.error(t("editor.pickBoneArt"));
        return;
      }
      void edit((d, s, l) => docAttachArt(d.id, s.id, l.id, frame, index, bone, art)).then(
        (ok) => {
          if (ok) {
            setTab({ selected: [index - art.filter((item) => item < index).length] });
          }
        }
      );
    },
    detachArt: () => {
      const shapes = layer ? heldKey(layer, frame)?.shapes ?? [] : [];
      const indices = [...new Set(tab?.selected ?? [])].sort((a, b) => a - b);
      const figures = indices.filter((index) => shapes[index]?.kind === "Figure");
      const [index] = figures;
      const bone = tab?.selectedBone ?? null;
      if (
        figures.length !== 1 ||
        index === undefined ||
        bone === null ||
        !layer ||
        layer.locked
      ) {
        toast.error(t("editor.pickBoneArt"));
        return;
      }
      void edit((d, s, l) => docDetachArt(d.id, s.id, l.id, frame, index, bone));
    },
    erase: (path) => {
      if (path.length === 0) {
        return;
      }
      edit((d, s, l) =>
        docErase(d.id, s.id, l.id, frame, path, (tab?.eraserWidth ?? 20) / 2)
      );
    },
    paintShape: (index, color) =>
      edit((d, s, l) => docPaintShape(d.id, s.id, l.id, frame, index, color)),
    replaceShape: (index, shape) =>
      edit((d, s, l) => docReplaceShape(d.id, s.id, l.id, frame, index, shape)),
    deleteSelected: () => {
      const indices = tab?.selected ?? [];
      if (indices.length === 0) {
        return;
      }
      setTab({ selected: [], pivot: null });
      edit((d, s, l) => docDeleteShapes(d.id, s.id, l.id, frame, indices));
    },
    setTransform: (patch) =>
      edit((d, s, l) => docSetTransform(d.id, s.id, l.id, frame, { ...transform, ...patch })),
    insertFrame: () => {
      const target = frame + 1;
      void edit((d, s, l) => docInsertFrame(d.id, s.id, l.id, frame)).then((ok) => {
        if (ok) {
          setTab({ frame: target });
        }
      });
    },
    keyframe: (blank) => edit((d, s, l) => docKeyframe(d.id, s.id, l.id, frame, blank)),
    removeFrame: () => edit((d, s, l) => docRemoveFrame(d.id, s.id, l.id, frame)),
    insertFrames: (count) => {
      const start = selectionStart();
      void edit((d, s, l) => docInsertFrames(d.id, s.id, l.id, start, count)).then((ok) => {
        if (ok) {
          setTab({ frame: start, selectedFrames: frameRange(start, count) });
        }
      });
    },
    removeFrames: (count) => {
      const start = selectionStart();
      const span = tab?.selectedFrames.length ? selectionCount() : count;
      void edit((d, s, l) => docRemoveFrames(d.id, s.id, l.id, start, span)).then((ok) => {
        if (ok) {
          setTab({ frame: start, selectedFrames: [] });
        }
      });
    },
    copyFrames: () => {
      if (!doc || !scene || !layer) {
        return;
      }
      docCopyFrames(doc.id, scene.id, layer.id, selectionStart(), selectionCount())
        .then((clip) => setFrameClipboard(clip))
        .catch((error) => toast.error(String(error)));
    },
    pasteFrames: () => {
      const clip = frameClipboard();
      if (!clip || clip.keys.length === 0) {
        toast.error(t("editor.clipboardEmpty"));
        return;
      }
      const start = selectionStart();
      void edit((d, s, l) => docPasteFrames(d.id, s.id, l.id, start, clip)).then((ok) => {
        if (ok) {
          setTab({ frame: start, selectedFrames: frameRange(start, clip.span) });
        }
      });
    },
    duplicateFrames: () => {
      const start = selectionStart();
      const count = selectionCount();
      void edit((d, s, l) => docDuplicateFrames(d.id, s.id, l.id, start, count)).then((ok) => {
        if (ok) {
          setTab({ frame: start + count, selectedFrames: frameRange(start + count, count) });
        }
      });
    },
    moveFrames: (target) => {
      const start = selectionStart();
      const count = selectionCount();
      const at = target > start ? Math.max(0, target - count) : target;
      void edit((d, s, l) => docMoveFrames(d.id, s.id, l.id, start, count, target)).then((ok) => {
        if (ok) {
          setTab({ frame: at, selectedFrames: frameRange(at, count) });
        }
      });
    },
    setSelectedFrames: (frames) => {
      const unique = [...new Set(frames.map((value) => clamp(value, 0, total - 1)))].sort(
        (a, b) => a - b
      );
      setTab({ selectedFrames: unique });
    },
    setLoopRange: (start, end) => {
      if (start === null || end === null) {
        setTab({ loopStart: null, loopEnd: null });
        return;
      }
      setTab({
        loopStart: clamp(Math.min(start, end), 0, total - 1),
        loopEnd: clamp(Math.max(start, end), 0, total - 1)
      });
    },
    toggleTween: () =>
      edit((d, s, l) => {
        const key = heldKey(l, frame);
        return docSetTween(d.id, s.id, l.id, key?.frame ?? frame, !key?.tween);
      }),
    setEasing: (easing) =>
      edit((d, s, l) => {
        const key = heldKey(l, frame);
        return docSetTween(
          d.id,
          s.id,
          l.id,
          key?.frame ?? frame,
          key?.tween ?? false,
          easing
        );
      }),
    setLabel: (label) =>
      edit((d, s, l) => {
        const key = heldKey(l, frame);
        return docSetLabel(d.id, s.id, l.id, key?.frame ?? frame, label);
      }),
    addLayer: (parentId) =>
      edit(async (d, s) => {
        const next = await docAddLayer(d.id, s.id, "", parentId ?? null);
        const added = firstIn(next, s.id, parentId ?? null);
        if (added) {
          setTab({ layerId: added.id, selected: [], pivot: null, selectedFrames: [] });
        }
        return next;
      }),
    addFolder: (parentId) =>
      edit(async (d, s) => {
        const next = await docAddFolder(d.id, s.id, "", parentId ?? null);
        const added = firstIn(next, s.id, parentId ?? null);
        if (added) {
          setTab({ layerId: added.id, selected: [], pivot: null, selectedFrames: [] });
        }
        return next;
      }),
    unwrapFolder: (folderId) => edit((d, s) => docRemoveFolder(d.id, s.id, folderId)),
    toggleFolder: (folderId) => {
      const collapsed = tab?.collapsedFolders ?? [];
      setTab({
        collapsedFolders: collapsed.includes(folderId)
          ? collapsed.filter((item) => item !== folderId)
          : [...collapsed, folderId]
      });
    },
    renameLayer: (layerId, name) =>
      edit((d, s) => docSetLayer(d.id, s.id, layerId, { name })),
    setLayerFlags: (layerId, patch) =>
      edit((d, s) => docSetLayer(d.id, s.id, layerId, patch)),
    setLayerGuide: (layerId, guide) =>
      edit((d, s) => docSetLayerGuide(d.id, s.id, layerId, guide)),
    moveLayer: (layerId, index, parentId) =>
      edit((d, s) => docMoveLayer(d.id, s.id, layerId, index, parentId ?? null)),
    removeLayer: (layerId) => {
      const target = scene ? findLayer(scene.layers, layerId) : null;
      if (!target || !scene) {
        return;
      }
      void confirm({
        title: t(target.folder ? "editor.deleteFolder" : "editor.deleteLayer"),
        description: target.name,
        confirmLabel: t("editor.delete"),
        cancelLabel: t("editor.cancel"),
        destructive: true
      }).then(async (accepted) => {
        if (!accepted) {
          return;
        }
        if (await edit((d, s) => docRemoveLayer(d.id, s.id, layerId))) {
          toast.success(`${t("editor.layerDeleted")} ${target.name}`);
        }
      });
    },
    duplicateLayer: (layerId) =>
      edit((d, s) => docDuplicateLayer(d.id, s.id, layerId)),
    addScene: () => edit((d) => docAddScene(d.id, "")),
    renameScene: (sceneId, name) => edit((d) => docRenameScene(d.id, sceneId, name)),
    moveScene: (sceneId, index) => edit((d) => docMoveScene(d.id, sceneId, index)),
    duplicateScene: (sceneId) => edit((d) => docDuplicateScene(d.id, sceneId)),
    removeScene: (sceneId) => {
      const target = doc?.scenes.find((item) => item.id === sceneId);
      if (!target) {
        return;
      }
      void confirm({
        title: t("editor.deleteScene"),
        description: target.name,
        confirmLabel: t("editor.delete"),
        cancelLabel: t("editor.cancel"),
        destructive: true
      }).then(async (accepted) => {
        if (!accepted) {
          return;
        }
        if (await edit((d) => docRemoveScene(d.id, sceneId))) {
          toast.success(`${t("editor.sceneDeleted")} ${target.name}`);
        }
      });
    },
    renameDoc: (name) => {
      if (doc) {
        run(docRename(doc.id, name));
      }
    },
    undo: () => {
      if (doc) {
        run(docUndo(doc.id));
      }
    },
    redo: () => {
      if (doc) {
        run(docRedo(doc.id));
      }
    }
  };

  return (
    <WorkspaceContext.Provider
      value={{
        ids,
        activeId,
        docs,
        doc,
        scene,
        layer,
        tab,
        frame,
        total,
        frames,
        pendingInk,
        transform,
        parentMatrix,
        selectedBounds,
        create,
        open,
        close,
        remove,
        activate: setActiveId,
        setTab,
        actions
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceValue {
  const context = useContext(WorkspaceContext);
  if (!context) {
    throw new Error("useWorkspace must be used inside WorkspaceProvider");
  }
  return context;
}

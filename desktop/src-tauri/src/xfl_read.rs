use std::collections::{HashMap, HashSet};
use std::cell::RefCell;
use std::io::Read;

use quick_xml::events::{BytesStart, Event};
use quick_xml::reader::Reader;
use quick_xml::XmlVersion;

use crate::document::{
    apply_affine, new_id, Affine, Blend, CameraKey, CameraTrack, ColorTransform, Document, Easing, Gradient, GradientStop, Keyframe, Layer,
    LoopMode, Point, Scene, Shape, Symbol, SymbolBlend, SymbolFilter, SymbolFilterKind, SymbolKind, TextAlign, Transform,
};
use crate::path::PathNode;
use crate::stroke::{StrokeCap, StrokeJoin, StrokeScale, StrokeStyle, WidthMarker};
use crate::xfl;

mod art_brush;

const PROJECT_LIMIT: usize = 8 * 1024 * 1024;
const ELEMENT_LIMIT: usize = 300_000;
const SYMBOL_LIMIT: usize = 20_000;
const STAGE_LIMIT: u32 = 8192;
const TWIPS: f64 = 20.0;
const KEY_PLAIN: &str = "9728";
const KEY_MOTION: &str = "22017";
const KEY_SHAPE: &str = "17922";
#[derive(Debug)]
pub struct Import {
    pub doc: Document,
    pub notes: Vec<String>,
}

struct Element {
    name: String,
    attrs: Vec<(String, String)>,
    text: String,
    children: Vec<Element>,
}

struct Run {
    nodes: Vec<PathNode>,
}

#[derive(Clone, Copy)]
enum Token {
    Marker(char),
    Number(f64),
}

struct EdgeRef<'a> {
    edge: &'a Element,
    group: Option<&'a Element>,
}

struct BitmapSource {
    href: String,
    data_href: String,
}

struct Media<'a> {
    brushes: HashMap<usize, art_brush::Brush>,
    sounds: HashMap<String, SoundSource>,
    sound_data: RefCell<Vec<crate::sound::SoundAsset>>,
    items: HashMap<String, BitmapSource>,
    library: HashMap<String, String>,
    members: &'a [(String, Vec<u8>)],
}

struct SoundSource {
    href: String,
    data_href: String,
    format: String,
    samples: u64,
    length: usize,
}

impl Media<'_> {
    fn sound(&self, name: &str) -> bool {
        if self.sound_data.borrow().iter().any(|item| item.id == name) { return true; }
        let Some(item) = self.sounds.get(name) else { return false; };
        let format = item.format.to_ascii_lowercase();
        let rate_name = format.split("khz").next().unwrap_or_default().trim();
        let rate = if rate_name == "44" { 44100 } else if rate_name == "22" { 22050 }
            else if rate_name == "11" { 11025 } else if rate_name == "5" { 5512 }
            else { rate_name.parse::<f64>().ok().filter(|value| value.is_finite())
                .map(|value| (value * 1000.0).round().clamp(0.0, u32::MAX as f64) as u32).unwrap_or(0) };
        let channels = if format.contains("stereo") { 2 } else { 1 };
        let bits = if format.contains("16bit") { 16 } else { 8 };
        let cached = crate::fla::member_bytes(self.members, &format!("bin/{}", item.data_href));
        let mp3 = item.href.to_ascii_lowercase().ends_with(".mp3");
        let expected = item.samples.saturating_mul(u64::from(channels * (bits / 8)));
        let from_bin = cached.as_ref().is_some_and(|bytes| if mp3 {
            item.length > 0 && item.length <= bytes.len() && (bytes.starts_with(b"ID3") || bytes.first() == Some(&255))
        } else { expected > 0 && bytes.len() as u64 == expected });
        let bytes = if from_bin { cached } else { self.file(&item.href).or(cached) };
        let Some(mut bytes) = bytes else { return false; };
        let kind;
        if from_bin && !mp3 {
            let Some(wave) = crate::sound::wave(&bytes, rate, channels, bits) else { return false; };
            bytes = wave;
            kind = "wav";
        }
        else if bytes.starts_with(b"RIFF") { kind = "wav"; }
        else if bytes.starts_with(b"fLaC") { kind = "flac"; }
        else if bytes.starts_with(b"OggS") { kind = "ogg"; }
        else if mp3 {
            if from_bin && item.length > 0 && item.length <= bytes.len() { bytes.truncate(item.length); }
            kind = "mpeg";
        } else { return false; }
        let (sample_rate, channels, samples) = crate::sound::wave_data(&bytes)
            .map(|(rate, channels, bits, pcm)| (rate, channels, pcm.len() as u64 / u64::from(channels * (bits / 8))))
            .unwrap_or((rate, channels, item.samples));
        if sample_rate == 0 || samples == 0 { return false; }
        self.sound_data.borrow_mut().push(crate::sound::SoundAsset {
            id: name.to_string(), name: name.to_string(), source: crate::sound::source(kind, &bytes).into(),
            sample_rate, channels, samples,
        });
        true
    }

    fn read(&self, name: &str) -> Option<Vec<u8>> {
        let item = self.items.get(name)?;
        if let Some(bytes) = self.file(&item.href).filter(|bytes| crate::media::kind_of(bytes).is_some()) {
            return Some(bytes);
        }
        let bytes = crate::fla::member_bytes(self.members, &format!("bin/{}", item.data_href))?;
        if crate::media::kind_of(&bytes).is_some() {
            return Some(bytes);
        }
        bitmap_data(&bytes)
    }

    fn file(&self, href: &str) -> Option<Vec<u8>> {
        crate::fla::member_bytes(self.members, &format!("{}{href}", xfl::LIBRARY_FOLDER))
    }
}

fn media_of<'a>(root: &Element, members: &'a [(String, Vec<u8>)]) -> Media<'a> {
    let mut items = HashMap::new();
    let mut sounds = HashMap::new();
    for holder in named(root, "media") {
        for item in named(holder, "DOMSoundItem") {
            let Some(name) = item.attr("name").filter(|name| !name.is_empty()) else { continue; };
            sounds.insert(name.to_string(), SoundSource {
                href: item.attr("href").unwrap_or(name).to_string(),
                data_href: item.attr("soundDataHRef").unwrap_or_default().to_string(),
                format: item.attr("format").unwrap_or("44kHz 16bit Stereo").to_string(),
                samples: item.number("sampleCount", 0.0).max(0.0) as u64,
                length: item.number("dataLength", 0.0).max(0.0) as usize,
            });
        }
        for item in named(holder, "DOMBitmapItem") {
            let Some(name) = item.attr("name").filter(|name| !name.is_empty()) else {
                continue;
            };
            items.insert(
                name.to_string(),
                BitmapSource {
                    href: item.attr("href").unwrap_or_default().to_string(),
                    data_href: item.attr("bitmapDataHRef").unwrap_or_default().to_string(),
                },
            );
        }
    }
    Media {
        brushes: art_brush::library(root, members),
        sounds,
        sound_data: RefCell::new(Vec::new()),
        items,
        library: HashMap::new(),
        members,
    }
}

struct Entry {
    id: String,
    href: String,
    stem: String,
}

fn entries_of(root: &Element) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    let Some(holder) = child(root, "symbols") else {
        return out;
    };
    for include in named(holder, "Include") {
        let Some(href) = include
            .attr("href")
            .filter(|value| value.ends_with(".xml") && !value.ends_with("/"))
        else {
            continue;
        };
        let stem = href.trim_end_matches(".xml").to_string();
        let id = match include.attr("itemID").filter(|value| !value.is_empty()) {
            Some(value) if !out.iter().any(|entry| entry.id == value) => value.to_string(),
            _ => new_id("y"),
        };
        out.push(Entry { id, href: href.to_string(), stem });
    }
    out
}

fn library_of(root: &Element, media: &mut Media, notes: &mut Notes) -> Vec<Symbol> {
    let entries = entries_of(root);
    let keep = SYMBOL_LIMIT.min(entries.len());
    notes.library += entries.len() - keep;
    for entry in entries.iter().take(keep) {
        media.library.insert(entry.stem.clone(), entry.id.clone());
    }
    let mut out = Vec::new();
    for entry in entries.iter().take(keep) {
        match symbol(&entry.id, &entry.stem, media.file(&entry.href), media, notes) {
            Some(symbol) => {
                media.library.insert(symbol.name.clone(), symbol.id.clone());
                out.push(symbol);
            }
            None => notes.library += 1,
        }
    }
    let landed: HashSet<String> = out.iter().map(|symbol| symbol.id.clone()).collect();
    media.library.retain(|_, id| landed.contains(id));
    out
}

fn symbol(
    id: &str,
    stem: &str,
    raw: Option<Vec<u8>>,
    media: &Media,
    notes: &mut Notes,
) -> Option<Symbol> {
    let text = String::from_utf8(raw?).ok()?;
    if text.len() > PROJECT_LIMIT {
        return None;
    }
    let root = build(&text).ok()?;
    if root.name != "DOMSymbolItem" {
        return None;
    }
    let layers = child(&root, "timeline")
        .and_then(|timeline| child(timeline, "DOMTimeline"))
        .and_then(|timeline| child(timeline, "layers"))
        .map(|holder| scene_layers(holder, media, notes, None).0)
        .unwrap_or_default();
    Some(Symbol {
        id: id.to_string(),
        name: root.attr("name").unwrap_or(stem).to_string(),
        kind: symbol_kind(root.attr("symbolType")),
        layers: layers.into(),
    })
}

fn symbol_kind(value: Option<&str>) -> SymbolKind {
    match value
        .unwrap_or_default()
        .replace(' ', "")
        .to_ascii_lowercase()
        .as_str()
    {
        "" | "movieclip" | "clip" => SymbolKind::MovieClip,
        "button" => SymbolKind::Button,
        _ => SymbolKind::Graphic,
    }
}

fn loop_mode(value: Option<&str>) -> LoopMode {
    match value
        .unwrap_or_default()
        .replace(' ', "")
        .to_ascii_lowercase()
        .as_str()
    {
        "loop" => LoopMode::Loop,
        "playonce" => LoopMode::PlayOnce,
        _ => LoopMode::SingleFrame,
    }
}

fn instance_color(el: &Element) -> Option<ColorTransform> {
    let value = child(child(el, "color")?, "Color")?;
    let mut color = ColorTransform::default();
    for (i, name) in ["red", "green", "blue", "alpha"].iter().enumerate() {
        color.mult[i] = value.number(&format!("{name}Multiplier"), 1.0);
        color.offset[i] = value.number(&format!("{name}Offset"), 0.0);
    }
    if value.attr("brightness").is_some() {
        let brightness = value.number("brightness", 0.0).clamp(-1.0, 1.0);
        for i in 0..3 {
            color.mult[i] = 1.0 - brightness.abs();
            color.offset[i] = brightness.max(0.0) * 255.0;
        }
    } else if value.attr("tintMultiplier").is_some() {
        let tint = value.number("tintMultiplier", 0.0).clamp(0.0, 1.0);
        let hex = value.attr("tintColor").unwrap_or("#000000").trim_start_matches('#');
        if let Ok(rgb) = u32::from_str_radix(hex, 16) {
            for i in 0..3 {
                color.mult[i] = 1.0 - tint;
                color.offset[i] = f64::from((rgb >> (16 - 8 * i)) & 255) * tint;
            }
        }
    }
    (color != ColorTransform::default() && color.validate().is_ok()).then_some(color)
}

fn instance_filters(el: &Element, notes: &mut Notes) -> Vec<SymbolFilter> {
    let Some(holder) = child(el, "filters") else { return Vec::new() };
    let mut out = Vec::new();
    for item in &holder.children {
        let kind = match item.name.as_str() {
            "BlurFilter" => SymbolFilterKind::Blur,
            "GlowFilter" => SymbolFilterKind::Glow,
            "DropShadowFilter" => SymbolFilterKind::DropShadow,
            _ => { notes.filters += 1; continue; }
        };
        let (color, color_alpha) = xfl::color_alpha(item.attr("color").unwrap_or("#000000"));
        let filter = SymbolFilter {
            kind,
            enabled: item.flag("isEnabled", true),
            blur_x: item.number("blurX", 5.0),
            blur_y: item.number("blurY", 5.0),
            quality: item.number("quality", 1.0).clamp(0.0, 255.0) as u8,
            color,
            alpha: item.number("alpha", 1.0) * color_alpha,
            strength: item.number("strength", 1.0),
            inner: item.flag("inner", false),
            knockout: item.flag("knockout", false),
            hide_object: item.flag("hideObject", false),
            angle: item.number("angle", 45.0),
            distance: item.number("distance", 5.0),
        };
        if filter.validate().is_ok() { out.push(filter); } else { notes.filters += 1; }
    }
    out
}

fn instance(el: &Element, mut place: Affine, media: &Media, notes: &mut Notes) -> Option<Shape> {
    let filters = instance_filters(el, notes);
    let id = media.library.get(el.attr("libraryItemName")?)?;
    let blend = el.attr("blendMode").filter(|mode| *mode != "normal").and_then(|mode| {
        let blend = serde_json::from_value::<SymbolBlend>(serde_json::Value::String(mode.to_string())).ok();
        if blend.is_none() { notes.blend += 1; }
        blend
    });
    if el.flag("FlipX", false) {
        place.a = -place.a;
        place.c = -place.c;
    }
    if el.flag("FlipY", false) {
        place.b = -place.b;
        place.d = -place.d;
    }
    Some(Shape::Instance {
        blend,
        filters,
        color: instance_color(el),
        symbol: id.clone(),
        name: el.attr("name").unwrap_or_default().to_string(),
        matrix: (place != Affine::default()).then_some(place),
        visible: el.flag("isVisible", true),
        first_frame: el.number("firstFrame", 0.0).max(0.0) as u32,
        looping: match el.attr("loop") {
            None if symbol_kind(el.attr("symbolType")) == SymbolKind::MovieClip => LoopMode::Loop,
            value => loop_mode(value),
        },
    })
}

#[derive(Default)]
struct Notes {
    fps: Option<u32>,
    stage: bool,
    symbols: usize,
    library: usize,
    bitmaps: usize,
    unread: usize,
    sounds: usize,
    filters: usize,
    masks: usize,
    blend: usize,
    guides: usize,
    types: usize,
    camera: usize,
    morphs: usize,
    easing: usize,
    brush: usize,
    broken: usize,
}

impl Notes {
    fn messages(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(fps) = self.fps {
            out.push(format!(
                "the frame rate was changed to {fps} to fit the app range"
            ));
        }
        if self.stage {
            out.push("the stage size was reduced to fit the app range".to_string());
        }
        said(
            &mut out,
            self.symbols,
            "symbol instance was skipped",
            "symbol instances were skipped",
        );
        said(
            &mut out,
            self.library,
            "library symbol was not imported",
            "library symbols were not imported",
        );
        said(
            &mut out,
            self.bitmaps,
            "bitmap fill was skipped",
            "bitmap fills were skipped",
        );
        said(
            &mut out,
            self.unread,
            "placed image that could not be read is skipped",
            "placed images that could not be read are skipped",
        );
        said(
            &mut out,
            self.sounds,
            "frame sound was skipped",
            "frame sounds were skipped",
        );
        said(
            &mut out,
            self.filters,
            "filter was skipped",
            "filters were skipped",
        );
        said(
            &mut out,
            self.masks,
            "mask layer was imported as a plain layer",
            "mask layers were imported as plain layers",
        );
        said(
            &mut out,
            self.blend,
            "blend mode was imported as normal",
            "blend modes were imported as normal",
        );
        said(
            &mut out,
            self.guides,
            "guide layer was skipped",
            "guide layers were skipped",
        );
        said(
            &mut out,
            self.types,
            "layer type was imported as a normal layer",
            "layer types were imported as normal layers",
        );
        said(
            &mut out,
            self.camera,
            "camera layer was skipped",
            "camera layers were skipped",
        );
        said(
            &mut out,
            self.morphs,
            "shape tween was imported as a keyframe",
            "shape tweens were imported as keyframes",
        );
        said(
            &mut out,
            self.easing,
            "custom easing curve was imported as linear",
            "custom easing curves were imported as linear",
        );
        said(
            &mut out,
            self.brush,
            "brush stroke was imported as a plain stroke",
            "brush strokes were imported as plain strokes",
        );
        said(
            &mut out,
            self.broken,
            "shape used edge markup that could not be decoded",
            "shapes used edge markup that could not be decoded",
        );
        out
    }
}

fn said(out: &mut Vec<String>, value: usize, one: &str, many: &str) {
    if value > 0 {
        out.push(format!("{value} {}", if value == 1 { one } else { many }));
    }
}

pub fn parse(
    xml: &str,
    name: &str,
    members: &[(String, Vec<u8>)],
) -> Result<Import, String> {
    if xml.len() > PROJECT_LIMIT {
        return Err("the .xfl document is too large".to_string());
    }
    let invalid = "the .xfl document is not valid xml".to_string();
    let root = build(xml)?;
    if root.name != "DOMDocument" {
        return Err(invalid);
    }
    let mut notes = Notes::default();
    let mut media = media_of(&root, members);
    let symbols = library_of(&root, &mut media, &mut notes);
    let mut doc = document(&root, name, &media, &mut notes, symbols);
    let ids: HashSet<String> = doc.symbols.iter().map(|symbol| symbol.id.clone()).collect();
    for scene in &mut doc.scenes {
        prune_layers(&mut scene.layers, &ids, &mut notes);
    }
    for symbol in &mut doc.symbols {
        prune_layers(&mut symbol.layers, &ids, &mut notes);
    }
    Ok(Import {
        doc,
        notes: notes.messages(),
    })
}

fn prune_layers(layers: &mut [Layer], ids: &HashSet<String>, notes: &mut Notes) {
    for layer in layers {
        for key in &mut layer.keys {
            prune_shapes(&mut key.shapes, ids, notes);
        }
        prune_layers(&mut layer.children, ids, notes);
    }
}

fn prune_shapes(shapes: &mut Vec<Shape>, ids: &HashSet<String>, notes: &mut Notes) {
    shapes.retain_mut(|shape| match shape {
        Shape::Instance { symbol, .. } => {
            let landed = ids.contains(symbol);
            if !landed {
                notes.symbols += 1;
            }
            landed
        }
        Shape::Group { children, .. } => {
            prune_shapes(children, ids, notes);
            !children.is_empty()
        }
        _ => true,
    });
}

fn build(xml: &str) -> Result<Element, String> {
    build_with_depth(xml, ELEMENT_LIMIT)
}

fn build_with_depth(xml: &str, depth: usize) -> Result<Element, String> {
    let invalid = "the .xfl document is not valid xml".to_string();
    let mut reader = Reader::from_str(xml);
    let mut stack: Vec<Element> = Vec::new();
    let mut root: Option<Element> = None;
    let mut opened = 0usize;
    loop {
        let event = reader
            .read_event()
            .map_err(|error| format!("the .xfl document is not valid xml: {error}"))?;
        match event {
            Event::Start(start) => {
                opened += 1;
                if opened > ELEMENT_LIMIT || stack.len() >= depth {
                    return Err("the .xfl document is too large".to_string());
                }
                stack.push(element(start.local_name().as_ref(), &start));
            }
            Event::Empty(start) => {
                opened += 1;
                if opened > ELEMENT_LIMIT {
                    return Err("the .xfl document is too large".to_string());
                }
                let item = element(start.local_name().as_ref(), &start);
                place(&mut stack, &mut root, item);
            }
            Event::End(end) => {
                let name = end.local_name();
                let closing = name.as_ref();
                match stack.pop() {
                    Some(done) if done.name == closing => place(&mut stack, &mut root, done),
                    Some(_) => {
                        return Err(format!(
                            "the .xfl document is not valid xml: </{closing}> does not match the open tag"
                        ))
                    }
                    None => return Err(invalid),
                }
            }
            Event::Text(value) => {
                let raw = value.into_inner();
                if !(raw.trim().is_empty() && raw.contains(['\n', '\r'])) {
                    push_text(&mut stack, &raw);
                }
            }
            Event::CData(value) => push_text(&mut stack, &value.into_inner()),
            Event::GeneralRef(value) => {
                push_text(&mut stack, &reference(value.into_inner().as_ref()))
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !stack.is_empty() {
        return Err(invalid);
    }
    root.ok_or(invalid)
}

fn element(name: &str, start: &BytesStart<'_>) -> Element {
    Element {
        name: name.to_string(),
        attrs: attributes(start),
        text: String::new(),
        children: Vec::new(),
    }
}

fn place(stack: &mut Vec<Element>, root: &mut Option<Element>, item: Element) {
    match stack.last_mut() {
        Some(parent) => parent.children.push(item),
        None => {
            if root.is_none() {
                *root = Some(item);
            }
        }
    }
}

fn push_text(stack: &mut Vec<Element>, value: &str) {
    if let Some(top) = stack.last_mut() {
        top.text.push_str(value);
    }
}

fn attributes(start: &BytesStart<'_>) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for item in start.attributes() {
        if let Ok(attr) = item {
            let key = attr.key.local_name().as_ref().to_string();
            let value = match attr.normalized_value(XmlVersion::Implicit1_0) {
                Ok(value) => value.into_owned(),
                Err(_) => attr.value.into_owned(),
            };
            out.push((key, value));
        }
    }
    out
}

fn reference(value: &str) -> String {
    let hex = value
        .strip_prefix("#x")
        .or_else(|| value.strip_prefix("#X"))
        .and_then(|text| u32::from_str_radix(text, 16).ok());
    let code = match hex {
        Some(code) => Some(code),
        None => value.strip_prefix('#').and_then(|text| text.parse::<u32>().ok()),
    };
    if let Some(code) = code {
        return char::from_u32(code).map_or(String::new(), |ch| ch.to_string());
    }
    match value {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        _ => "",
    }
    .to_string()
}

impl Element {
    fn attr(&self, key: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value.as_str())
    }

    fn number(&self, key: &str, default: f64) -> f64 {
        match self.attr(key).map(str::trim) {
            Some(value) if !value.is_empty() => value
                .parse::<f64>()
                .ok()
                .filter(|value| value.is_finite())
                .unwrap_or(default),
            _ => default,
        }
    }

    fn flag(&self, key: &str, default: bool) -> bool {
        match self.attr(key) {
            Some(value) => value == "true",
            None => default,
        }
    }
}

fn child<'a>(el: &'a Element, name: &str) -> Option<&'a Element> {
    el.children.iter().find(|item| item.name == name)
}

fn named<'a>(el: &'a Element, name: &str) -> Vec<&'a Element> {
    el.children
        .iter()
        .filter(|item| item.name == name)
        .collect()
}

fn document(
    root: &Element,
    name: &str,
    media: &Media,
    notes: &mut Notes,
    symbols: Vec<Symbol>,
) -> Document {
    let width = stage(root, "width", notes);
    let height = stage(root, "height", notes);
    let center = Point { x: f64::from(width) / 2.0, y: f64::from(height) / 2.0 };
    let mut scenes = Vec::new();
    if let Some(holder) = child(root, "timelines") {
        for timeline in named(holder, "DOMTimeline") {
            scenes.push(scene(timeline, scenes.len() + 1, media, notes, center));
        }
    }
    if scenes.is_empty() {
        scenes.push(Scene {
            camera: None,
            id: new_id("s"),
            name: "Scene 1".to_string(),
            layers: vec![blank_layer("Layer 1")],
        });
    }
    Document {
        sounds: std::mem::take(&mut *media.sound_data.borrow_mut()),
        id: new_id("d"),
        name: name.to_string(),
        width,
        height,
        fps: frame_rate(root, notes),
        background: background(root),
        scenes,
        symbols: symbols.into(),
    }
}

fn stage(root: &Element, key: &str, notes: &mut Notes) -> u32 {
    let value = root.number(key, 1.0).round().max(1.0);
    if value > STAGE_LIMIT as f64 {
        notes.stage = true;
        return STAGE_LIMIT;
    }
    value as u32
}

fn frame_rate(root: &Element, notes: &mut Notes) -> u32 {
    let value = root.number("frameRate", 24.0);
    let fps = value.round().clamp(1.0, 120.0) as u32;
    if (value - f64::from(fps)).abs() > 0.0001 {
        notes.fps = Some(fps);
    }
    fps
}

fn background(root: &Element) -> String {
    match root.attr("backgroundColor") {
        Some(value) => xfl::color_alpha(value).0,
        None => "#ffffff".to_string(),
    }
}

fn scene(timeline: &Element, index: usize, media: &Media, notes: &mut Notes, center: Point) -> Scene {
    let (mut layers, camera) = child(timeline, "layers")
        .map(|holder| scene_layers(holder, media, notes, Some(center))).unwrap_or_default();
    if layers.is_empty() {
        layers.push(blank_layer("Layer 1"));
    }
    let fallback = format!("Scene {index}");
    Scene {
        camera,
        id: new_id("s"),
        name: timeline
            .attr("name")
            .unwrap_or(fallback.as_str())
            .to_string(),
        layers,
    }
}

fn blank_key(frame: u32) -> Keyframe {
    Keyframe { parent_layer: None, rig_matrix: None, morph: None, sound: None,
        frame,
        shapes: Vec::new(),
        transform: Transform::default(),
        tween: false,
        easing: Easing::linear(),
        label: None,
    }
}

fn blank_layer(name: &str) -> Layer {
    Layer {
        attached_to_camera: false,
        id: new_id("l"),
        name: name.to_string(),
        visible: true,
        locked: false,
        opacity: 1.0,
        blend: Blend::Normal,
        effects: Vec::new(),
        masked: false,
        guide: false, mask_provider: false,
        length: 1,
        keys: vec![blank_key(0)],
        folder: false,
        children: Vec::new(),
    }
}

fn camera_track(layer: &Element, center: Point, notes: &mut Notes) -> Option<CameraTrack> {
    let holder = child(layer, "frames")?;
    let mut keys = Vec::new();
    let mut length = 0u32;
    let mut cursor = 0u32;
    for frame in named(holder, "DOMFrame") {
        let index = frame.number("index", f64::from(cursor)).round().max(0.0) as u32;
        let duration = frame.number("duration", 1.0).round().max(1.0) as u32;
        cursor = index.checked_add(duration)?;
        length = length.max(cursor);
        let matrix = match child(frame, "elements").map(|elements| elements.children.as_slice()).unwrap_or(&[]) {
            [] => None,
            [instance] if instance.name == "DOMSymbolInstance" && instance.attr("libraryItemName") == Some("__Camera__") => {
                let transform = matrix(instance).unwrap_or_default();
                crate::stroke::inverse(&transform)?;
                Some(transform)
            }
            _ => return None,
        };
        let tween = frame.attr("tweenType") == Some("motion") || frame.attr("keyMode") == Some(KEY_MOTION);
        keys.push(CameraKey { frame: index, matrix, tween, easing: easing(frame, notes) });
    }
    if length == 0 || !keys.iter().any(|key| key.matrix.is_some()) {
        return None;
    }
    keys.sort_by_key(|key| key.frame);
    keys.dedup_by_key(|key| key.frame);
    Some(CameraTrack { name: layer.attr("name").unwrap_or("Camera").to_string(), center, length, keys })
}

struct Parsed {
    layer: Layer,
    rigging: Option<i64>,
    parent: Option<usize>,
    mask: bool,
    masked: bool,
}

fn collect_layers(holder: &Element, media: &Media, notes: &mut Notes, center: Option<Point>, camera: &mut Option<CameraTrack>) -> Vec<Option<Parsed>> {
    let mut out = Vec::new();
    for item in &holder.children {
        match item.name.as_str() {
            "layers" => out.extend(collect_layers(item, media, notes, center, camera)),
            "DOMLayer" if layer_kind(item) == "camera" => {
                if camera.is_none() {
                    *camera = center.and_then(|center| camera_track(item, center, notes));
                    if camera.is_none() { notes.camera += 1; }
                } else {
                    notes.camera += 1;
                }
                out.push(None);
            }
            "DOMLayer" => out.push(parsed(item, media, notes)),
            _ => {}
        }
    }
    out
}

fn scene_layers(holder: &Element, media: &Media, notes: &mut Notes, center: Option<Point>) -> (Vec<Layer>, Option<CameraTrack>) {
    let mut camera = None;
    let mut slots = collect_layers(holder, media, notes, center, &mut camera);
    let drivers = slots.iter().flatten().filter_map(|entry| entry.rigging.map(|index| (index.to_string(), entry.layer.id.clone())))
        .collect::<HashMap<_, _>>();
    for entry in slots.iter_mut().flatten() {
        for key in &mut entry.layer.keys {
            if let Some(parent) = key.parent_layer.take() {
                key.parent_layer = drivers.get(&parent).cloned();
                if key.parent_layer.is_none() { notes.broken += 1; }
            }
        }
    }
    let members: Vec<usize> = (0..slots.len()).filter(|index| slots[*index].is_some()).collect();
    let clipped = mask_groups(&slots, &members, notes);
    let mut kids: Vec<Vec<usize>> = vec![Vec::new(); slots.len()];
    let mut placed = vec![false; slots.len()];
    for index in members.iter().copied() {
        if let Some(at) = folder_parent(&slots, index) {
            placed[index] = true;
            kids[at].push(index);
        }
    }
    let roots: Vec<usize> = members.iter().copied().filter(|index| !placed[*index]).collect();
    (assembled(&slots, &kids, &clipped, &roots, notes), camera)
}

fn folder_parent(slots: &[Option<Parsed>], index: usize) -> Option<usize> {
    let mut at = slots[index].as_ref()?.parent?;
    let mut before = index;
    while at < before {
        let entry = slots[at].as_ref()?;
        if entry.layer.folder { return Some(at); }
        if !entry.mask { return None; }
        before = at;
        at = entry.parent?;
    }
    None
}

fn mask_groups(slots: &[Option<Parsed>], members: &[usize], notes: &mut Notes) -> Vec<usize> {
    let mut out = vec![usize::MAX; slots.len()];
    let provider = |at: usize| slots.get(at).and_then(Option::as_ref).is_some_and(|entry| entry.mask);
    for (position, index) in members.iter().copied().enumerate() {
        let entry = slots[index].as_ref().unwrap();
        if entry.mask { continue; }
        let above = position.checked_sub(1).map(|at| members[at]);
        let claimed = above.filter(|at| provider(*at));
        let at = entry.parent.filter(|value| *value < index && provider(*value)).or(claimed);
        match at {
            Some(at) if folder_parent(slots, at) == folder_parent(slots, index) => out[index] = at,
            Some(_) => notes.masks += 1,
            None if entry.masked => notes.masks += 1,
            None => {}
        }
    }
    for index in members {
        if provider(*index) && !out.contains(index) { notes.masks += 1; }
    }
    out
}

fn assembled(
    slots: &[Option<Parsed>],
    kids: &[Vec<usize>],
    clipped: &[usize],
    members: &[usize],
    notes: &mut Notes,
) -> Vec<Layer> {
    let mut out = Vec::new();
    for (position, index) in members.iter().enumerate() {
        let Some(entry) = slots[*index].as_ref() else {
            continue;
        };
        let mut layer = entry.layer.clone();
        if layer.folder {
            layer.children = assembled(slots, kids, clipped, &kids[*index], notes);
            out.push(layer);
            continue;
        }
        layer.masked = position > 0 && members[..position].contains(&clipped[*index]);
        layer.mask_provider = entry.mask && clipped.contains(index);
        out.push(layer);
    }
    out
}

fn layer_kind(el: &Element) -> String {
    el
        .attr("layerType")
        .or_else(|| el.attr("type"))
        .unwrap_or("normal")
        .to_ascii_lowercase()
        .replace(' ', "")
}

fn parsed(el: &Element, media: &Media, notes: &mut Notes) -> Option<Parsed> {
    let kind = layer_kind(el);
    let parent = usize::try_from(el.number("parentLayerIndex", -1.0) as i64).ok();
    let mask = kind == "mask";
    let masked = kind == "masked" || el.flag("masked", false);
    let guide = matches!(kind.as_str(), "guide" | "motionguide" | "guidedlayer") || el.flag("guide", false);
    if !guide && !matches!(kind.as_str(), "normal" | "mask" | "masked" | "folder") {
        notes.types += 1;
    }
    if kind == "folder" {
        return Some(Parsed {
            rigging: el.attr("layerRiggingIndex").and_then(|value| value.parse().ok()),
            layer: Layer {
                attached_to_camera: el.flag("attachedToCamera", false),
                id: new_id("l"),
                name: el.attr("name").unwrap_or("Folder").to_string(),
                visible: el.flag("visible", true),
                locked: el.flag("locked", false),
                opacity: 1.0,
                blend: Blend::Normal,
                effects: Vec::new(),
                masked: false,
                guide: false, mask_provider: false,
                length: 1,
                keys: Vec::new(),
                folder: true,
                children: Vec::new(),
            },
            parent,
            mask: false,
            masked: false,
        });
    }
    if matches!(el.attr("blendMode"), Some(value) if value != "normal") {
        notes.blend += 1;
    }
    if child(el, "filters").is_some() {
        notes.filters += 1;
    }
    let mut keys = Vec::new();
    let mut length = 0u32;
    if let Some(holder) = child(el, "frames") {
        let (frames, frames_length) = frames(holder, media, notes, el.attr("layerRiggingIndex").is_some());
        keys = frames;
        length = frames_length;
    }
    if keys.first().map_or(true, |key| key.frame > 0) {
        keys.insert(0, blank_key(0));
    }
    let last = keys.last().map_or(0, |key| key.frame);
    length = length.max(last.saturating_add(1)).max(1);
    Some(Parsed {
        rigging: el.attr("layerRiggingIndex").and_then(|value| value.parse().ok()),
        layer: Layer {
            attached_to_camera: el.flag("attachedToCamera", false),
            id: new_id("l"),
            name: el.attr("name").unwrap_or("Layer").to_string(),
            visible: el.flag("visible", true),
            locked: el.flag("locked", false),
            opacity: 1.0,
            blend: Blend::Normal,
            effects: Vec::new(),
            masked: false,
            guide, mask_provider: false,
            length,
            keys,
            folder: false,
            children: Vec::new(),
        },
        parent,
        mask,
        masked,
    })
}

fn frames(holder: &Element, media: &Media, notes: &mut Notes, driver: bool) -> (Vec<Keyframe>, u32) {
    let mut keys: Vec<Keyframe> = Vec::new();
    let mut length = 0u32;
    let mut cursor = 0u32;
    for frame in named(holder, "DOMFrame") {
        let index = frame.number("index", f64::from(cursor)).round().max(0.0);
        let duration = frame.number("duration", 1.0).round().max(1.0);
        let index = index.min(u32::MAX as f64) as u32;
        cursor = index.saturating_add(duration.min(u32::MAX as f64) as u32);
        length = length.max(cursor);
        let sound = frame_sound(frame, media, notes);
        if child(frame, "filters").is_some() {
            notes.filters += 1;
        }
        let mut shapes = Vec::new();
        for items in named(frame, "elements") {
            shapes.extend(elements(items, &Affine::default(), media, notes));
        }
        let mode = frame.attr("keyMode").unwrap_or("");
        let kind = frame.attr("tweenType").unwrap_or("none");
        let motion = kind == "motion" || mode == KEY_MOTION;
        let morph = kind == "shape" || mode == KEY_SHAPE;
        let classic = !kind.is_empty() && kind != "none";
        let label = frame.attr("name")
            .filter(|label| !label.is_empty() && frame.attr("labelType").unwrap_or("name") == "name")
            .or_else(|| child(frame, "FrameLabel").and_then(|label| label.attr("name")));
        if mode != KEY_PLAIN && !motion && !morph && shapes.is_empty() && sound.is_none() && label.is_none() {
            continue;
        }
        if keys.iter().any(|key| key.frame == index) {
            continue;
        }
        if morph {
            notes.morphs += 1;
        }
        keys.push(Keyframe {
            parent_layer: frame.attr("parentLayerIndex").and_then(|value| value.parse::<i64>().ok()).filter(|index| *index >= 0).map(|index| index.to_string()),
            rig_matrix: driver.then(|| named(frame, "elements").first().and_then(|elements| elements.children.first()).and_then(matrix).unwrap_or_default()),
            morph: None,
            sound,
            frame: index,
            shapes,
            transform: Transform::default(),
            tween: motion || morph || classic,
            easing: easing(frame, notes),
            label: label.map(str::to_string),
        });
    }
    keys.sort_by_key(|key| key.frame);
    for index in 0..keys.len().saturating_sub(1) {
        let key = &keys[index];
        let frame = named(holder, "DOMFrame").into_iter().find(|frame| frame.number("index", -1.0) == f64::from(key.frame));
        let Some(frame) = frame else { continue; };
        if frame.attr("tweenType") != Some("shape") && frame.attr("keyMode") != Some(KEY_SHAPE) { continue; }
        let next = &keys[index + 1];
        let morph = child(frame, "MorphShape").and_then(morph_source)
            .map(|mut source| {
                let placement = |frame: &Element| child(frame, "elements").and_then(|elements| {
                    let shapes = named(elements, "DOMShape");
                    if shapes.len() == 1 { matrix(shapes[0]) } else { None }
                }).unwrap_or_default();
                let a = placement(frame);
                let b = named(holder, "DOMFrame").into_iter().find(|frame| frame.number("index", -1.0) == f64::from(next.frame)).map(placement).unwrap_or_default();
                for segment in &mut source.segments {
                    segment.start_a = apply_affine(&a, &segment.start_a);
                    segment.start_b = apply_affine(&b, &segment.start_b);
                    for curve in &mut segment.curves {
                        curve.control_a = apply_affine(&a, &curve.control_a);
                        curve.anchor_a = apply_affine(&a, &curve.anchor_a);
                        curve.control_b = apply_affine(&b, &curve.control_b);
                        curve.anchor_b = apply_affine(&b, &curve.anchor_b);
                    }
                }
                for hint in &mut source.hints {
                    hint.start = apply_affine(&a, &hint.start);
                    hint.end = apply_affine(&b, &hint.end);
                }
                source
            })
            .and_then(|source| crate::morph::from_source(source, &key.shapes, &next.shapes))
            .or_else(|| crate::morph::prepare(&key.shapes, &next.shapes));
        if morph.is_some() { notes.morphs = notes.morphs.saturating_sub(1); }
        keys[index].morph = morph;
    }
    (keys, length)
}

fn morph_point(text: &str) -> Option<Point> {
    let values: Vec<_> = text.split(',').map(str::trim).collect();
    if values.len() != 2 { return None; }
    let number = |text: &str| match text.strip_prefix('#') {
        Some(hex) => numeral_value(hex, 16),
        None => numeral_value(text, 10),
    }.map(|value| value * 256.0 / TWIPS).filter(|value| value.is_finite());
    Some(Point { x: number(values[0])?, y: number(values[1])? })
}

fn morph_source(el: &Element) -> Option<crate::morph::MorphSource> {
    use crate::morph::{MorphCurve, MorphHint, MorphSegment, MorphSource};
    let mut segments = Vec::new();
    for segment in named(child(el, "morphSegments")?, "MorphSegment") {
        let start_a = morph_point(segment.attr("startPointA")?)?;
        let start_b = morph_point(segment.attr("startPointB")?)?;
        let mut curves = Vec::new();
        let mut previous_a = start_a;
        let mut previous_b = start_b;
        for curve in named(segment, "MorphCurves") {
            let anchor_a = morph_point(curve.attr("anchorPointA")?)?;
            let anchor_b = morph_point(curve.attr("anchorPointB")?)?;
            let midpoint = |a: Point, b: Point| Point { x: (a.x + b.x) / 2.0, y: (a.y + b.y) / 2.0 };
            curves.push(MorphCurve {
                control_a: curve.attr("controlPointA").and_then(morph_point).unwrap_or_else(|| midpoint(previous_a, anchor_a)),
                control_b: curve.attr("controlPointB").and_then(morph_point).unwrap_or_else(|| midpoint(previous_b, anchor_b)),
                anchor_a, anchor_b, line: curve.flag("isLine", false),
            });
            previous_a = anchor_a;
            previous_b = anchor_b;
        }
        segments.push(MorphSegment { start_a, start_b, curves,
            strokes: [segment.number("strokeIndex1", -1.0) as i32, segment.number("strokeIndex2", -1.0) as i32],
            fills: [segment.number("fillIndex1", -1.0) as i32, segment.number("fillIndex2", -1.0) as i32],
        });
    }
    let mut hints = Vec::new();
    if let Some(holder) = child(el, "morphHintsList") {
        for hint in named(holder, "MorphHint") {
            hints.push(MorphHint { start: morph_point(hint.attr("startPoint")?)?, end: morph_point(hint.attr("endPoint")?)?, key: hint.number("key", -1.0) as i32 });
        }
    }
    Some(MorphSource { segments, hints, mapping: el.attr("mappingType").unwrap_or("distributive").to_string(), acceleration: el.number("acceleration", 0.0) })
}

fn frame_sound(frame: &Element, media: &Media, notes: &mut Notes) -> Option<crate::sound::SoundCue> {
    let name = frame.attr("soundName")?;
    let sync = match frame.attr("soundSync").unwrap_or("event") {
        "event" => crate::sound::SoundSync::Event,
        "start" => crate::sound::SoundSync::Start,
        "stop" => crate::sound::SoundSync::Stop,
        "stream" => crate::sound::SoundSync::Stream,
        _ => { notes.sounds += 1; return None; }
    };
    if !media.sound(name) { notes.sounds += 1; return None; }
    let envelope = child(frame, "SoundEnvelope").map(|holder| named(holder, "SoundEnvelopePoint").iter().map(|point| crate::sound::SoundEnvelopePoint {
        mark: point.number("mark44", 0.0).clamp(0.0, u32::MAX as f64) as u64,
        left: point.number("level0", 0.0).clamp(0.0, 65535.0) as u16,
        right: point.number("level1", 0.0).clamp(0.0, 65535.0) as u16,
    }).collect()).unwrap_or_default();
    Some(crate::sound::SoundCue {
        sound: name.to_string(), sync,
        loops: frame.number("soundLoop", 1.0).clamp(1.0, 32767.0) as u32,
        looping: frame.attr("soundLoopMode") == Some("loop"),
        in_point: frame.number("inPoint44", 0.0).clamp(0.0, u32::MAX as f64) as u64,
        out_point: frame.attr("outPoint44").and_then(|value| value.parse::<u64>().ok()),
        effect: frame.attr("soundEffect").unwrap_or("none").to_string(), envelope,
    })
}

fn easing(frame: &Element, notes: &mut Notes) -> Easing {
    if let Some(custom) = child(frame, "tweens").and_then(|tweens| {
        named(tweens, "CustomEase").into_iter().find(|ease| ease.attr("target").unwrap_or("all") == "all")
    }) {
        let points: Vec<Point> = named(custom, "Point").iter().map(|point| Point {
            x: if point.attr("x").is_none() { 0.0 } else { point.number("x", f64::NAN) },
            y: if point.attr("y").is_none() { 0.0 } else { point.number("y", f64::NAN) },
        }).collect();
        if crate::document::valid_easing_points(&points) {
            if points.len() == 4 && points.iter().all(|point| (-1.0..=2.0).contains(&point.y)) {
                return Easing {
                    x1: points[1].x, y1: points[1].y, x2: points[2].x, y2: points[2].y,
                    ..Easing::linear()
                };
            }
            return Easing { points, ..Easing::linear() };
        }
        notes.easing += 1;
        return Easing::linear();
    }
    let ease = child(frame, "tweens").and_then(|tweens| {
        named(tweens, "Ease").into_iter().find(|ease| ease.attr("target").unwrap_or("all") == "all")
            .or_else(|| child(tweens, "Ease"))
    });
    let method = ease.and_then(|ease| ease.attr("method"))
        .or_else(|| frame.attr("easeMethodName"));
    match method.map(preset) {
        Some(Some(value)) => value,
        Some(None) => {
            notes.easing += 1;
            Easing::linear()
        }
        None => {
            let acceleration = frame.number("acceleration", 0.0);
            let intensity = ease.filter(|ease| ease.attr("target").unwrap_or("all") == "all")
                .map_or(acceleration, |ease| ease.number("intensity", acceleration));
            let amount = intensity.clamp(-100.0, 100.0) / 100.0;
            if amount == 0.0 {
                return Easing::linear();
            }
            Easing {
                x1: 1.0 / 3.0,
                y1: (1.0 + amount) / 3.0,
                x2: 2.0 / 3.0,
                y2: (2.0 + amount) / 3.0,
                ..Easing::linear()
            }
        }
    }
}

fn preset(method: &str) -> Option<Easing> {
    match method {
        "linear" | "none" => Some(Easing::linear()),
        _ => serde_json::from_value::<crate::document::EasingMethod>(serde_json::Value::String(method.to_string()))
            .ok().map(|method| Easing { method: Some(method), ..Easing::linear() }),
    }
}

fn elements(holder: &Element, parent: &Affine, media: &Media, notes: &mut Notes) -> Vec<Shape> {
    let mut out = Vec::new();
    for item in &holder.children {
        let local = matrix(item);
        let place = local.unwrap_or(*parent);
        match item.name.as_str() {
            "DOMShape" => out.extend(shape(item, place, media, notes)),
            "DOMStaticText" | "DOMDynamicText" | "DOMInputText" => {
                out.extend(text(item, place));
            }
            "DOMBitmapInstance" => match bitmap(item, place, media) {
                Some(shape) => out.push(shape),
                None => notes.unread += 1,
            },
            "DOMSymbolInstance" | "DOMInstance" => match instance(item, place, media, notes) {
                Some(shape) => out.push(shape),
                None => notes.symbols += 1,
            },
            "DOMGroup" => {
                if let Some(members) = child(item, "members") {
                    let place = local.map_or(*parent, |m| xfl::compose(parent, &m));
                    let children = elements(members, &place, media, notes);
                    if !children.is_empty() {
                        out.push(Shape::Group { blend: None, clip: None, children, color: None, filters: Vec::new() });
                    }
                }
            }
            "DOMElement" => out.extend(elements(item, parent, media, notes)),
            _ => {}
        }
    }
    out
}

fn bitmap(el: &Element, place: Affine, media: &Media) -> Option<Shape> {
    let bytes = media.read(el.attr("libraryItemName")?)?;
    let info = crate::media::inspect(&bytes).ok()?;
    let width = info.width as f64;
    let height = info.height as f64;
    let stretched = (width * place.a, height * place.d);
    if place.b == 0.0 && place.c == 0.0 && is_box(stretched.0, stretched.1) {
        return Some(Shape::Bitmap {
            x: place.e,
            y: place.f,
            w: stretched.0,
            h: stretched.1,
            source: info.source,
            matrix: None,
        });
    }
    Some(Shape::Bitmap {
        x: 0.0,
        y: 0.0,
        w: width,
        h: height,
        source: info.source,
        matrix: Some(place),
    })
}

fn is_box(w: f64, h: f64) -> bool {
    w > 0.0 && h > 0.0 && w <= 16384.0 && h <= 16384.0
}

fn bitmap_data(bytes: &[u8]) -> Option<Vec<u8>> {
    let major = *bytes.first()?;
    if major > 3 || *bytes.get(1)? != 5 {
        return None;
    }
    let number = |at: usize| Some(u16::from_le_bytes(bytes.get(at..at + 2)?.try_into().ok()?) as usize);
    let stride = number(2)?;
    let width = number(4)?;
    let height = number(6)?;
    let size = stride.checked_mul(height)?;
    if width == 0 || height == 0 || stride < width.checked_mul(4)? || size > 64 * 1024 * 1024 {
        return None;
    }
    let mut offset = 24;
    let alpha = major >= 3 && bytes.get(offset)? & 1 != 0;
    if major >= 3 {
        offset += 1;
    }
    let compressed = major >= 2 && *bytes.get(offset)? == 1;
    if major >= 2 {
        offset += 1;
    }
    let data = if compressed {
        let mut chunks = Vec::new();
        loop {
            let length = number(offset)?;
            offset += 2;
            if length == 0 { break; }
            chunks.extend_from_slice(bytes.get(offset..offset.checked_add(length)?)?);
            offset += length;
        }
        let mut data = Vec::new();
        flate2::read::ZlibDecoder::new(chunks.as_slice()).take(size as u64 + 1).read_to_end(&mut data).ok()?;
        data
    } else {
        bytes.get(offset..)?.to_vec()
    };
    if data.len() != size {
        return None;
    }
    let mut rgba = Vec::with_capacity(width * height * 4);
    for row in data.chunks_exact(stride) {
        for pixel in row[..width * 4].chunks_exact(4) {
            let a = if alpha { pixel[0] } else { 255 };
            let channel = |value: u8| {
                if a > 1 && a < 255 {
                    (u32::from(value) * 256 / u32::from(a - 1)).min(255) as u8
                } else if a == 0 { 0 } else { value }
            };
            rgba.extend_from_slice(&[channel(pixel[3]), channel(pixel[2]), channel(pixel[1]), if a > 1 && a < 255 { a - 1 } else { a }]);
        }
    }
    crate::media::png_of(width, height, &rgba).ok()
}

fn matrix(el: &Element) -> Option<Affine> {
    let value = child(child(el, "matrix")?, "Matrix")?;
    Some(Affine {
        a: value.number("a", 1.0),
        b: value.number("b", 0.0),
        c: value.number("c", 0.0),
        d: value.number("d", 1.0),
        e: value.number("tx", 0.0),
        f: value.number("ty", 0.0),
    })
}

fn shape(el: &Element, place: Affine, media: &Media, notes: &mut Notes) -> Vec<Shape> {
    if child(el, "filters").is_some() {
        notes.filters += 1;
    }
    let fills = fills(el, &place, notes);
    let strokes = strokes(el, &place, media, notes);
    let mut painted: Vec<FaceRun> = Vec::new();
    let mut halves: Vec<HalfEdge> = Vec::new();
    let mut fills_out: Vec<Shape> = Vec::new();
    let mut strokes_out: Vec<Shape> = Vec::new();
    for holder in named(el, "edges") {
        for edge in edges_of(holder) {
            let fill0 = style_index(edge_attr(&edge, "fillStyle0"));
            let fill1 = style_index(edge_attr(&edge, "fillStyle1"));
            let fill2 = style_index(edge_attr(&edge, "fillStyle2"));
            let stroke_index = style_index(edge_attr(&edge, "strokeStyle"));
            for run in runs(edge_attr(&edge, "edges").unwrap_or(""), notes) {
                if run.nodes.len() < 2 {
                    continue;
                }
                let stroke = stroke_index.and_then(|index| stroke_at(&strokes, index));
                let seal = fill1
                    .or(fill0)
                    .or(fill2)
                    .and_then(|index| paint_at(&fills, index));
                let last = run.nodes.len() - 1;
                let ring = run.nodes.len() > 3 && same(&run.nodes[0].point, &run.nodes[last].point);
                let nodes = if ring { &run.nodes[..last] } else { &run.nodes };
                let stroke = stroke.filter(|stroke| {
                    let Some(brush) = stroke.brush else { return true; };
                    let Some(outlines) = brush.map(nodes, ring, stroke.width, &stroke.style.widths, stroke.style.miter_limit) else {
                        notes.brush += 1;
                        return true;
                    };
                    let mut artwork = outlines.into_iter().map(|nodes| Shape::Path {
                        stroke_style: None,
                        nodes: placed(nodes, &place),
                        closed: true,
                        fill: stroke.ink.clone(),
                        stroke: "none".to_string(),
                        width: 0.0,
                        gradient: None,
                    }).collect::<Vec<_>>();
                    if artwork.len() == 1 {
                        strokes_out.append(&mut artwork);
                    } else {
                        strokes_out.push(Shape::Group { blend: None, clip: None, color: None, filters: Vec::new(), children: artwork });
                    }
                    false
                });
                if ring {
                    let (stroke_ink, width, stroke_style) = stroke.map_or(("none".to_string(), 0.0, None), |stroke|
                        (stroke.ink.clone(), stroke.width, Some(stroke.style.clone())));
                    let (fill, gradient) = seal.map_or(("none".to_string(), None), |paint| {
                        (paint.ink, paint.gradient)
                    });
                    if fill != "none" || stroke_ink != "none" {
                        fills_out.push(Shape::Path { stroke_style,
                            nodes: placed(run.nodes[..last].to_vec(), &place),
                            closed: true,
                            fill,
                            stroke: stroke_ink,
                            width,
                            gradient,
                        });
                    }
                    continue;
                }
                if let Some(stroke) = stroke {
                    strokes_out.push(Shape::Path { stroke_style: Some(stroke.style.clone()),
                        nodes: placed(run.nodes.clone(), &place),
                        closed: false,
                        fill: "none".to_string(),
                        stroke: stroke.ink.clone(),
                        width: stroke.width,
                        gradient: None,
                    });
                }
                push_halves(&mut halves, &run.nodes, fill0, fill1, painted.len());
                painted.push(FaceRun {
                    nodes: run.nodes,
                    seal,
                });
            }
        }
    }
    let mut consumed = vec![false; painted.len()];
    let (face_list, isolated) = faces(&halves, &mut consumed);
    for (face, ring) in face_list {
        if let Some(paint) = paint_at(&fills, face) {
            fills_out.push(Shape::Path { stroke_style: None,
                nodes: placed(ring, &place),
                closed: true,
                fill: paint.ink,
                stroke: "none".to_string(),
                width: 0.0,
                gradient: paint.gradient,
            });
        }
    }
    for (index, run) in painted.into_iter().enumerate() {
        if consumed[index] || !isolated[index] {
            continue;
        }
        let Some(paint) = run.seal else { continue };
        if run.nodes.len() > 2 {
            fills_out.push(Shape::Path { stroke_style: None,
                nodes: placed(run.nodes, &place),
                closed: true,
                fill: paint.ink,
                stroke: "none".to_string(),
                width: 0.0,
                gradient: paint.gradient,
            });
        }
    }
    fills_out.extend(strokes_out);
    fills_out
}

struct FaceRun {
    nodes: Vec<PathNode>,
    seal: Option<Paint>,
}

struct HalfEdge {
    a: Point,
    b: Point,
    face: Option<usize>,
    nodes: Vec<PathNode>,
    out: Point,
    arrive: Point,
    run: usize,
    ang: f64,
}

fn push_halves(
    halves: &mut Vec<HalfEdge>,
    nodes: &[PathNode],
    fill0: Option<usize>,
    fill1: Option<usize>,
    run: usize,
) {
    let last = nodes.len() - 1;
    let a = nodes[0].point.clone();
    let b = nodes[last].point.clone();
    let out = nodes[0]
        .handle_out
        .clone()
        .unwrap_or_else(|| nodes[1].point.clone());
    let arrive = nodes[last]
        .handle_in
        .clone()
        .unwrap_or_else(|| nodes[last - 1].point.clone());
    halves.push(HalfEdge {
        a: a.clone(),
        b: b.clone(),
        face: fill0,
        nodes: nodes.to_vec(),
        out: out.clone(),
        arrive: arrive.clone(),
        run,
        ang: (out.y - a.y).atan2(out.x - a.x),
    });
    halves.push(HalfEdge {
        a: b.clone(),
        b: a,
        face: fill1,
        nodes: reversed(nodes),
        out: arrive.clone(),
        arrive: out,
        run,
        ang: (arrive.y - b.y).atan2(arrive.x - b.x),
    });
}

fn reversed(nodes: &[PathNode]) -> Vec<PathNode> {
    nodes
        .iter()
        .rev()
        .map(|node| PathNode {
            point: node.point.clone(),
            handle_in: node.handle_out.clone(),
            handle_out: node.handle_in.clone(),
        })
        .collect()
}

fn vertex(point: &Point) -> (i64, i64) {
    ((point.x * 2.0).round() as i64, (point.y * 2.0).round() as i64)
}

fn ring_area(nodes: &[PathNode]) -> f64 {
    let mut sum = 0.0;
    for index in 0..nodes.len() {
        let a = &nodes[index].point;
        let b = &nodes[(index + 1) % nodes.len()].point;
        sum += a.x * b.y - b.x * a.y;
    }
    sum / 2.0
}

fn faces(halves: &[HalfEdge], consumed: &mut [bool]) -> (Vec<(usize, Vec<PathNode>)>, Vec<bool>) {
    let mut at: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
    for (index, half) in halves.iter().enumerate() {
        at.entry(vertex(&half.a)).or_default().push(index);
    }
    for list in at.values_mut() {
        list.sort_by(|x, y| {
            halves[*x]
                .ang
                .partial_cmp(&halves[*y].ang)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
    }
    let mut isolated = vec![false; consumed.len()];
    let mut incident: HashMap<(i64, i64), Vec<usize>> = HashMap::new();
    for (index, half) in halves.iter().enumerate() {
        incident.entry(vertex(&half.a)).or_default().push(index);
        incident.entry(vertex(&half.b)).or_default().push(index);
    }
    for run in 0..consumed.len() {
        let forward = run * 2;
        let backward = run * 2 + 1;
        let only = |list: &Vec<usize>| {
            !list.is_empty() && list.iter().all(|j| *j == forward || *j == backward)
        };
        let a = incident
            .get(&vertex(&halves[forward].a))
            .cloned()
            .unwrap_or_default();
        let b = incident
            .get(&vertex(&halves[forward].b))
            .cloned()
            .unwrap_or_default();
        isolated[run] = only(&a) && only(&b);
    }
    let mut used = vec![false; halves.len()];
    let mut out = Vec::new();
    for start in 0..halves.len() {
        let Some(face) = halves[start].face else {
            continue;
        };
        if used[start] {
            continue;
        }
        let mut path = halves[start].nodes.clone();
        let mut touched = vec![start];
        let mut cur = start;
        let mut closed = false;
        for _ in 0..20000 {
            used[cur] = true;
            let half = &halves[cur];
            let back = (half.a.y - half.arrive.y).atan2(half.a.x - half.arrive.x);
            let list = at.get(&vertex(&half.b)).cloned().unwrap_or_default();
            let mut pool: Vec<usize> = list
                .iter()
                .copied()
                .filter(|j| halves[*j].face == Some(face) && !used[*j])
                .collect();
            if pool.is_empty() {
                pool = list.iter().copied().filter(|j| !used[*j]).collect();
            }
            let mut best = None;
            let mut bestd = f64::MAX;
            for j in pool {
                let mut delta = (halves[j].ang - back).rem_euclid(std::f64::consts::TAU);
                if delta < 1e-9 {
                    delta = std::f64::consts::TAU;
                }
                if delta < bestd {
                    bestd = delta;
                    best = Some(j);
                }
            }
            let Some(next) = best else { break };
            path.extend_from_slice(&halves[next].nodes[1..]);
            touched.push(next);
            cur = next;
            if vertex(&halves[next].b) == vertex(&halves[start].a) {
                used[cur] = true;
                closed = true;
                break;
            }
        }
        if !closed || path.len() <= 3 {
            continue;
        }
        if vertex(&path[0].point) != vertex(&path[path.len() - 1].point) {
            continue;
        }
        let ring = path[..path.len() - 1].to_vec();
        if ring.len() < 3 || ring_area(&ring) >= -1.0 {
            continue;
        }
        for j in touched {
            consumed[halves[j].run] = true;
        }
        out.push((face, ring));
    }
    (out, isolated)
}

fn placed(nodes: Vec<PathNode>, place: &Affine) -> Vec<PathNode> {
    nodes
        .iter()
        .map(|node| PathNode {
            point: apply_affine(place, &node.point),
            handle_in: node.handle_in.as_ref().map(|value| apply_affine(place, value)),
            handle_out: node.handle_out.as_ref().map(|value| apply_affine(place, value)),
        })
        .collect()
}

fn edges_of(holder: &Element) -> Vec<EdgeRef<'_>> {
    let mut out = Vec::new();
    for item in &holder.children {
        match item.name.as_str() {
            "Edge" => out.push(EdgeRef {
                edge: item,
                group: None,
            }),
            "G" => {
                for edge in named(item, "Edge") {
                    out.push(EdgeRef {
                        edge,
                        group: Some(item),
                    });
                }
            }
            _ => {}
        }
    }
    out
}

fn edge_attr<'a>(edge: &EdgeRef<'a>, key: &str) -> Option<&'a str> {
    edge.edge
        .attr(key)
        .or(edge.group.and_then(|group| group.attr(key)))
}

fn style_index(value: Option<&str>) -> Option<usize> {
    let index = value?.trim().parse::<f64>().ok()?;
    if index <= 0.0 {
        return None;
    }
    Some(index as usize)
}

fn paint_at(styles: &[(usize, Option<Paint>)], index: usize) -> Option<Paint> {
    styles
        .iter()
        .find(|(position, _)| *position == index)
        .and_then(|(_, paint)| paint.clone())
}

fn stroke_at<'a, 'b>(styles: &'a [(usize, Option<StrokePaint<'b>>)], index: usize) -> Option<&'a StrokePaint<'b>> {
    styles
        .iter()
        .find(|(position, _)| *position == index)
        .and_then(|(_, ink)| ink.as_ref())
}

#[derive(Clone)]
struct Paint {
    ink: String,
    gradient: Option<Gradient>,
}

fn fills(el: &Element, place: &Affine, notes: &mut Notes) -> Vec<(usize, Option<Paint>)> {
    let mut out = Vec::new();
    for holder in named(el, "fills") {
        for style in named(holder, "FillStyle") {
            let index = style.number("index", 1.0).round().max(1.0) as usize;
            let paint = match style.children.first() {
                None => None,
                Some(value) if value.name == "SolidColor" => Some(Paint {
                    ink: ink_of(value),
                    gradient: None,
                }),
                Some(value) if value.name == "LinearGradientFill" || value.name == "RadialGradientFill" => {
                    gradient_paint(value)
                }
                Some(value) if value.name == "LinearGradient" || value.name == "RadialGradient" => {
                    mapped_gradient_paint(value, place)
                }
                Some(value) if value.name == "DOMBitmapFill" => {
                    notes.bitmaps += 1;
                    None
                }
                Some(_) => None,
            };
            out.push((index, paint));
        }
    }
    out
}

fn mapped_gradient_paint(el: &Element, place: &Affine) -> Option<Paint> {
    let stops: Vec<_> = named(el, "GradientEntry").iter().map(|entry| GradientStop {
        offset: entry.number("ratio", 0.0),
        color: ink_of(entry),
    }).collect();
    let mut matrix = matrix(el).unwrap_or_default();
    matrix.a *= 819.2;
    matrix.b *= 819.2;
    matrix.c *= 819.2;
    matrix.d *= 819.2;
    let space = Some(crate::document::GradientSpace {
        matrix: xfl::compose(place, &matrix),
        spread: match el.attr("spreadMethod") { Some("reflect") => crate::document::GradientSpread::Reflect, Some("repeat") => crate::document::GradientSpread::Repeat, _ => crate::document::GradientSpread::Pad },
        focal: el.number("focalPointRatio", 0.0).clamp(-1.0, 1.0),
    });
    let gradient = if el.name == "LinearGradient" {
        let placed = space.as_ref().unwrap().matrix;
        Gradient::Linear { angle: placed.b.atan2(placed.a).to_degrees(), stops, space }
    } else { Gradient::Radial { stops, space } };
    crate::document::validate_gradient(&gradient).ok()?;
    Some(Paint { ink: gradient.stops()[0].color.clone(), gradient: Some(gradient) })
}

fn gradient_paint(el: &Element) -> Option<Paint> {
    let stops = named(child(el, "Gradient")?, "GradientStop")
        .iter()
        .filter_map(|stop| {
            Some(GradientStop {
                offset: stop.number("ratio", 0.0) / 255.0,
                color: color_ink(stop.attr("position")?, stop.number("alpha", 1.0)),
            })
        })
        .collect::<Vec<GradientStop>>();
    if stops.len() < 2 {
        return None;
    }
    let ink = stops[0].color.clone();
    let gradient = match el.name.as_str() {
        "LinearGradientFill" => Gradient::Linear { space: None,
            angle: -(el.number("angle", 0.0) / 65536.0).to_degrees(),
            stops,
        },
        _ => Gradient::Radial { space: None, stops },
    };
    Some(Paint {
        ink,
        gradient: Some(gradient),
    })
}

fn color_ink(color: &str, alpha: f64) -> String {
    let (hex, channel) = xfl::color_alpha(color);
    let total = channel * alpha.clamp(0.0, 1.0);
    if total >= 0.999 {
        return hex;
    }
    format!("{hex}{:02x}", (total * 255.0).round() as u32)
}

fn ink_of(value: &Element) -> String {
    color_ink(
        value.attr("color").unwrap_or("#000000"),
        value.number("alpha", 1.0),
    )
}

struct StrokePaint<'a> {
    ink: String,
    width: f64,
    style: StrokeStyle,
    brush: Option<&'a art_brush::Brush>,
}

fn strokes<'a>(el: &Element, place: &Affine, media: &'a Media<'_>, notes: &mut Notes) -> Vec<(usize, Option<StrokePaint<'a>>)> {
    let mut out = Vec::new();
    for holder in named(el, "strokes") {
        for style in named(holder, "StrokeStyle") {
            let index = style.number("index", 1.0).round().max(1.0) as usize;
            let mut brush = None;
            let ink = match style.children.first() {
                None => None,
                Some(value) if value.name == "SolidStroke" => {
                    let color = child(value, "fill").and_then(|fill| child(fill, "SolidColor"))
                        .or_else(|| child(value, "SolidColor"))
                        .map(ink_of)
                        .unwrap_or_else(|| "#000000".to_string());
                    Some((color, value.attr("weight").map(|_| value.number("weight", 0.0)).unwrap_or_else(|| value.number("w", 0.0) / TWIPS)))
                }
                Some(value) if value.name == "PaintBrushStroke" => {
                    brush = value.attr("paintBrushDefinition").and_then(|id| id.parse().ok())
                        .and_then(|id| media.brushes.get(&id)).filter(|_| value.attr("scaleMode") != Some("none"));
                    if brush.is_none() { notes.brush += 1; }
                    let color = child(value, "fill")
                        .and_then(|fill| child(fill, "SolidColor"))
                        .map(ink_of)
                        .unwrap_or_else(|| "#000000".to_string());
                    Some((color, value.number("weight", 0.0)))
                }
                Some(_) => None,
            };
            let value = style.children.first();
            let profile = value.map(|value| StrokeStyle {
                cap: match value.attr("caps") { Some("none") => StrokeCap::Butt, Some("square") => StrokeCap::Square, _ => StrokeCap::Round },
                join: match value.attr("joints") { Some("miter") => StrokeJoin::Miter, Some("bevel") => StrokeJoin::Bevel, _ => StrokeJoin::Round },
                miter_limit: value.number("miterLimit", 3.0).clamp(1.0, 1000.0),
                scale_mode: if value.attr("scaleMode") == Some("none") { StrokeScale::None } else { StrokeScale::Normal },
                matrix: *place,
                widths: child(value, "VariablePointWidth").map(|widths| named(widths, "WidthMarker").into_iter().map(|marker| WidthMarker {
                    position: marker.number("position", 0.0), left: marker.number("left", 0.5), right: marker.number("right", 0.5), corner: marker.attr("type") == Some("corner"),
                }).collect()).unwrap_or_default(),
            }).unwrap_or_default();
            let profile = if profile.validate().is_ok() { profile } else { StrokeStyle { widths: Vec::new(), ..profile } };
            out.push((index, ink.map(|(ink, width)| StrokePaint { ink, width: width.max(0.5), style: profile, brush })));
        }
    }
    out
}

fn tokens(text: &str) -> Vec<Token> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut at = 0;
    while at < chars.len() {
        if chars[at].is_ascii_whitespace() {
            at += 1;
            continue;
        }
        let radix = if chars[at] == '#' {
            at += 1;
            16
        } else {
            10
        };
        let Some(&head) = chars.get(at) else { break };
        if radix == 16 || head.is_ascii_digit() || head == '-' {
            let start = at;
            while at < chars.len() && numeral(chars[at], radix) {
                at += 1;
            }
            let text: String = chars[start..at].iter().collect();
            if let Some(value) = numeral_value(&text, radix) {
                out.push(Token::Number(value));
            }
        } else {
            out.push(Token::Marker(head));
            at += 1;
        }
    }
    out
}

fn numeral(ch: char, radix: u32) -> bool {
    ch.is_digit(radix) || ch == '.' || ch == '-'
}

fn numeral_value(text: &str, radix: u32) -> Option<f64> {
    if radix == 10 {
        return text
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite());
    }
    let (sign, rest) = match text.strip_prefix('-') {
        Some(rest) => (-1.0, rest),
        None => (1.0, text),
    };
    let mut parts = rest.split('.');
    let whole = parts.next().unwrap_or_default();
    let bit = parts.next().unwrap_or_default();
    if whole.is_empty() || parts.next().is_some() {
        return None;
    }
    let mut value = 0.0;
    for ch in whole.chars() {
        value = value * 16.0 + ch.to_digit(16)? as f64;
    }
    let mut place = 1.0 / 16.0;
    for ch in bit.chars() {
        value += ch.to_digit(16)? as f64 * place;
        place /= 16.0;
    }
    if sign > 0.0 && value >= 8_388_608.0 {
        value -= 16_777_216.0;
    }
    Some(sign * value)
}

fn next_number(tokens: &[Token], at: &mut usize) -> Option<f64> {
    match tokens.get(*at) {
        Some(Token::Number(value)) => {
            *at += 1;
            Some(*value)
        }
        _ => None,
    }
}

fn next_point(tokens: &[Token], at: &mut usize) -> Option<Point> {
    Some(Point {
        x: next_number(tokens, at)? / TWIPS,
        y: next_number(tokens, at)? / TWIPS,
    })
}

fn runs(text: &str, notes: &mut Notes) -> Vec<Run> {
    let tokens = tokens(text);
    let mut out: Vec<Run> = Vec::new();
    let mut current: Vec<PathNode> = Vec::new();
    let mut at = 0usize;
    while at < tokens.len() {
        let marker = match tokens[at] {
            Token::Marker(marker) => marker,
            Token::Number(_) => {
                notes.broken += 1;
                break;
            }
        };
        at += 1;
        let point = match marker {
            '!' | '|' | '[' => match next_point(&tokens, &mut at) {
                Some(point) => Some(point),
                None => {
                    notes.broken += 1;
                    break;
                }
            },
            _ => None,
        };
        match marker {
            '!' => {
                let value = point.unwrap_or_else(|| Point { x: 0.0, y: 0.0 });
                if !current.last().is_some_and(|node| same(&node.point, &value)) {
                    close(&mut out, &mut current);
                    current.push(anchor(&value));
                }
            }
            '|' => {
                let value = point.unwrap_or_else(|| Point { x: 0.0, y: 0.0 });
                if current.is_empty() {
                    current.push(anchor(&value));
                }
                current.push(anchor(&value));
            }
            '[' => {
                let control = point.unwrap_or_else(|| Point { x: 0.0, y: 0.0 });
                let value = match next_point(&tokens, &mut at) {
                    Some(value) => value,
                    None => {
                        notes.broken += 1;
                        break;
                    }
                };
                match current.last_mut() {
                    Some(last) => last.handle_out = Some(mix(&last.point, &control, 2.0 / 3.0)),
                    None => current.push(anchor(&control)),
                }
                let mut node = anchor(&value);
                node.handle_in = Some(mix(&value, &control, 2.0 / 3.0));
                current.push(node);
            }
            'S' => {
                if next_number(&tokens, &mut at).is_none() { notes.broken += 1; break; }
            }
            _ => {
                notes.broken += 1;
                break;
            }
        }
    }
    close(&mut out, &mut current);
    out
}

fn close(out: &mut Vec<Run>, current: &mut Vec<PathNode>) {
    if current.len() >= 2 {
        out.push(Run {
            nodes: std::mem::take(current),
        });
    }
    current.clear();
}

fn anchor(point: &Point) -> PathNode {
    PathNode {
        point: point.clone(),
        handle_in: None,
        handle_out: None,
    }
}

fn mix(a: &Point, b: &Point, value: f64) -> Point {
    Point {
        x: a.x + (b.x - a.x) * value,
        y: a.y + (b.y - a.y) * value,
    }
}

fn same(a: &Point, b: &Point) -> bool {
    (a.x - b.x).abs() < 0.0001 && (a.y - b.y).abs() < 0.0001
}

fn text(el: &Element, place: Affine) -> Vec<Shape> {
    let mut value = String::new();
    let mut first: Option<&Element> = None;
    for run in runs_of_text(el) {
        for characters in named(run, "characters") {
            value.push_str(&breaks(&characters.text));
        }
        if first.is_none() {
            first = Some(run);
        }
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Some(run) = first else {
        return Vec::new();
    };
    let attrs = child(run, "textAttrs")
        .and_then(|holder| child(holder, "DOMTextAttrs"))
        .unwrap_or(run);
    let size = attrs.number("size", 12.0).max(1.0);
    let line = attrs.number("lineHeight", size * crate::document::TEXT_LEADING);
    let spacing = attrs.number("letterSpacing", 0.0);
    let color = color_ink(
        attrs.attr("fillColor").unwrap_or("#000000"),
        attrs.number("alpha", 1.0),
    );
    let uniform = place.b == 0.0 && place.c == 0.0 && place.a == place.d;
    let scale = if uniform { place.a } else { 1.0 };
    vec![Shape::Text {
        x: place.e,
        y: place.f,
        text: trimmed.to_string(),
        size: (size * scale).max(1.0),
        family: xfl::family(attrs.attr("face").unwrap_or("Arial")),
        color,
        spacing: (spacing * scale).clamp(-500.0, 500.0),
        leading: (line / size).clamp(0.2, 10.0),
        align: align_of(attrs),
        matrix: if uniform { None } else { Some(place) },
    }]
}

fn runs_of_text(el: &Element) -> Vec<&Element> {
    let mut out: Vec<&Element> = Vec::new();
    for holder in named(el, "textRuns") {
        out.extend(named(holder, "DOMTextRun"));
    }
    if out.is_empty() {
        out.extend(named(el, "DOMTextRun"));
    }
    out
}

fn breaks(value: &str) -> String {
    value.replace("\r\n", "\n").replace('\r', "\n")
}

fn align_of(el: &Element) -> TextAlign {
    let value = el
        .attr("textAlign")
        .or_else(|| el.attr("fontJustification"))
        .unwrap_or("left")
        .to_ascii_lowercase();
    match value.as_str() {
        "center" | "centre" | "middle" => TextAlign::Center,
        "right" | "end" => TextAlign::Right,
        _ => TextAlign::Left,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{Blend, Layer, Scene};
    use crate::media::{png, svg};
    use crate::xfl;

    fn stage_xml(layers: &str) -> String {
        format!("<DOMDocument xmlns=\"http://ns.adobe.com/xfl/2008/\" backgroundColor=\"#999999\" width=\"640\" height=\"360\" frameRate=\"12.0000\" nextSceneIdentifier=\"2\"><timelines><DOMTimeline name=\"Scene 1\" currentFrame=\"0\"><layers>{layers}</layers></DOMTimeline></timelines></DOMDocument>")
    }

    fn art(frames: &str) -> String {
        format!("<DOMLayer name=\"Art\" color=\"#FF0000\" autoNamed=\"false\"><frames>{frames}</frames></DOMLayer>")
    }

    fn plain(index: u32, duration: u32, body: &str) -> String {
        format!("<DOMFrame index=\"{index}\" duration=\"{duration}\" keyMode=\"9728\"><elements>{body}</elements></DOMFrame>")
    }

    fn media_stage(items: &str, layers: &str) -> String {
        format!("<DOMDocument xmlns=\"http://ns.adobe.com/xfl/2008/\" backgroundColor=\"#999999\" width=\"640\" height=\"360\" frameRate=\"12.0000\"><media>{items}</media><timelines><DOMTimeline name=\"Scene 1\" currentFrame=\"0\"><layers>{layers}</layers></DOMTimeline></timelines></DOMDocument>")
    }

    fn image_book(x: f64, y: f64, w: f64, h: f64) -> Document {
        Document { sounds: Vec::new(),
            id: "d1".to_string(),
            name: "Round trip".to_string(),
            width: 640,
            height: 360,
            fps: 24,
            background: "#ffffff".to_string(),
            scenes: vec![Scene {
                camera: None,
                id: "s1".to_string(),
                name: "Scene 1".to_string(),
                layers: vec![Layer {
                    attached_to_camera: false,
                    id: "l1".to_string(),
                    name: "Art".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 1.0,
                    blend: Blend::Normal,
                    effects: Vec::new(),
                    masked: false,
                    guide: false, mask_provider: false,
                    length: 1,
                    keys: vec![Keyframe { parent_layer: None, rig_matrix: None, morph: None, sound: None,
                        frame: 0,
                        shapes: vec![Shape::Bitmap {
                            x,
                            y,
                            w,
                            h,
                            source: crate::media::data_url("png", &png(40, 20)),
                            matrix: None,
                        }],
                        transform: Transform::default(),
                        tween: false,
                        easing: Easing::linear(),
                        label: None,
                    }],
                    folder: false,
                    children: Vec::new(),
                }],
            }],
            symbols: Vec::new().into(),
        }
    }

    fn placed(body: &str) -> Vec<Shape> {
        let item = "<DOMBitmapItem name=\"Bitmap 1\" allowSmoothing=\"true\" originalCompressionType=\"lossless\" quality=\"50\" href=\"Bitmap 1.png\" frameRight=\"800\" frameBottom=\"400\"/>";
        let members = vec![("LIBRARY/Bitmap 1.png".to_string(), png(40, 20))];
        parse(&media_stage(item, &art(&plain(0, 1, body))), "Imported", &members)
            .expect("parse")
            .doc
            .scenes[0]
            .layers[0]
            .keys[0]
            .shapes
            .clone()
    }

    fn square(x: f64) -> String {
        format!(
            "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#ff0000\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!{} 0|40 0!40 0|40 40!40 40|0 40!0 40|0 0\"/></edges></DOMShape>",
            x * 20.0
        )
    }

    fn parsed(xml: &str) -> Document {
        parse(xml, "Imported", &[]).expect("parse").doc
    }

    #[test]
    fn grouped_art_uses_its_explicit_matrix_or_inherits_nested_group_matrices() {
        let bitmap = |matrix: &str| format!("<DOMBitmapInstance libraryItemName=\"Bitmap 1\">{matrix}</DOMBitmapInstance>");
        let shift = "<matrix><Matrix tx=\"4\" ty=\"5\"/></matrix>";
        let path = square(0.0).replace("<DOMShape>", &format!("<DOMShape>{shift}"));
        let nested = format!(
            "<DOMGroup><matrix><Matrix a=\"2\" d=\"3\" tx=\"8\" ty=\"9\"/></matrix><members>{}{}</members></DOMGroup>",
            bitmap(""), bitmap("<matrix><Matrix/></matrix>"),
        );
        let shapes = placed(&format!("<DOMGroup>{shift}<members>{path}{nested}</members></DOMGroup>"));
        let [Shape::Group { children, .. }] = shapes.as_slice() else { panic!("outer group") };
        let [Shape::Path { nodes, .. }, Shape::Group { children, .. }] = children.as_slice() else { panic!("path and nested group") };
        assert_eq!(nodes[0].point, Point { x: 4.0, y: 5.0 });
        let [Shape::Bitmap { x, y, w, h, .. }, Shape::Bitmap { x: ix, y: iy, w: iw, h: ih, .. }] = children.as_slice() else { panic!("bitmap members") };
        assert_eq!((*x, *y, *w, *h), (12.0, 14.0, 80.0, 60.0));
        assert_eq!((*ix, *iy, *iw, *ih), (0.0, 0.0, 40.0, 20.0));
    }

    #[test]
    fn embedded_bitmap_data_decodes_chunks_alpha_and_row_padding() {
        use std::io::Write;
        let mut bytes = vec![3, 5, 12, 0, 2, 0, 1, 0];
        bytes.resize(24, 0);
        bytes.extend_from_slice(&[1, 1]);
        let pixels = [255, 30, 20, 10, 129, 0, 32, 64, 0, 0, 0, 0];
        let mut encoder = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(&pixels).expect("compress");
        let compressed = encoder.finish().expect("compressed");
        for chunk in compressed.chunks(3) {
            bytes.extend_from_slice(&(chunk.len() as u16).to_le_bytes());
            bytes.extend_from_slice(chunk);
        }
        bytes.extend_from_slice(&[0, 0]);
        let png = bitmap_data(&bytes).expect("decode");
        let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().expect("png");
        let mut rgba = vec![0; reader.output_buffer_size().expect("size")];
        let info = reader.next_frame(&mut rgba).expect("pixels");
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(rgba, vec![10, 20, 30, 255, 128, 64, 0, 128]);
        bytes.truncate(bytes.len() - 3);
        assert!(bitmap_data(&bytes).is_none());
    }

    fn path_of(key: &Keyframe) -> (Vec<PathNode>, bool, String) {
        match &key.shapes[0] {
            Shape::Path {
                nodes,
                closed,
                fill,
                ..
            } => (nodes.clone(), *closed, fill.clone()),
            other => panic!("expected a path, got {other:?}"),
        }
    }

    #[test]
    fn header_maps_rate_background_and_stage() {
        let doc = parsed(&stage_xml(""));
        assert_eq!((doc.width, doc.height, doc.fps), (640, 360, 12));
        assert_eq!(doc.background, "#999999");
        assert_eq!(doc.name, "Imported");
        assert_eq!(doc.scenes.len(), 1);
        assert_eq!(doc.scenes[0].name, "Scene 1");
        assert_eq!(doc.scenes[0].layers[0].name, "Layer 1");
    }

    #[test]
    fn frame_rate_is_clamped_and_reported() {
        let xml = stage_xml("").replace("frameRate=\"12.0000\"", "frameRate=\"300\"");
        let import = parse(&xml, "Imported", &[]).expect("parse");
        assert_eq!(import.doc.fps, 120);
        assert_eq!(
            import.notes,
            vec!["the frame rate was changed to 120 to fit the app range".to_string()]
        );
        let slow = stage_xml("").replace("frameRate=\"12.0000\"", "frameRate=\"23.976\"");
        let import = parse(&slow, "Imported", &[]).expect("parse");
        assert_eq!(import.doc.fps, 24);
        assert_eq!(
            import.notes,
            vec!["the frame rate was changed to 24 to fit the app range".to_string()]
        );
    }

    #[test]
    fn keyframes_hold_a_filled_square() {
        let xml = stage_xml(&art(&format!(
            "{}{}",
            plain(0, 3, &square(0.0)),
            plain(3, 2, &square(10.0))
        )));
        let doc = parsed(&xml);
        let layer = &doc.scenes[0].layers[0];
        assert_eq!(layer.name, "Art");
        assert_eq!(layer.length, 5);
        assert_eq!(layer.keys.len(), 2);
        assert_eq!(layer.keys[1].frame, 3);
        let (nodes, closed, fill) = path_of(&layer.keys[0]);
        assert!(closed);
        assert_eq!(fill, "#ff0000");
        assert_eq!(nodes.len(), 4);
        assert_eq!((nodes[0].point.x, nodes[0].point.y), (0.0, 0.0));
        assert_eq!((nodes[2].point.x, nodes[2].point.y), (2.0, 2.0));
        let (moved, _, _) = path_of(&layer.keys[1]);
        assert_eq!((moved[0].point.x, moved[0].point.y), (10.0, 0.0));
    }

    #[test]
    fn continuing_frames_add_nothing() {
        let xml = stage_xml(&art(&format!(
            "{}<DOMFrame index=\"4\" duration=\"2\" keyMode=\"256\"><elements/></DOMFrame>",
            plain(0, 4, "")
        )));
        let doc = parsed(&xml);
        let layer = &doc.scenes[0].layers[0];
        assert_eq!(layer.keys.len(), 1);
        assert!(layer.keys[0].shapes.is_empty());
        assert_eq!(layer.length, 6);
    }

    #[test]
    fn quadratic_edges_become_cubic_handles() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#00ff00\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0[40 0 40 40!40 40|0 40!0 40|0 0\"/></edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let (nodes, closed, _) = path_of(&doc.scenes[0].layers[0].keys[0]);
        assert!(closed);
        assert_eq!(nodes.len(), 3);
        let out = nodes[0].handle_out.clone().expect("handle out");
        assert!((out.x - 1.3333333).abs() < 1e-5);
        assert!((out.y - 0.0).abs() < 1e-5);
        let held = nodes[1].handle_in.clone().expect("handle in");
        assert!((held.x - 2.0).abs() < 1e-5);
        assert!((held.y - 0.6666666).abs() < 1e-5);
        assert!(nodes[1].handle_out.is_none());
    }

    #[test]
    fn edge_markup_writes_control_points_in_hex() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#00ff00\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0[#28.0 #0 40 40!40 40|0 40!0 40|0 0\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Imported", &[]).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        let (nodes, closed, _) = path_of(&import.doc.scenes[0].layers[0].keys[0]);
        assert!(closed);
        assert_eq!(nodes.len(), 3);
        let out = nodes[0].handle_out.clone().expect("handle out");
        assert!((out.x - 1.3333333).abs() < 1e-5);
        assert!((out.y - 0.0).abs() < 1e-5);
        let held = nodes[1].handle_in.clone().expect("handle in");
        assert!((held.x - 2.0).abs() < 1e-5);
        assert!((held.y - 0.6666666).abs() < 1e-5);
        let fine = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#00ff00\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0[#234.E5 #D8.1B 239 -366|478 -732!0 0\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, fine))), "Imported", &[]).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        let (nodes, _, _) = path_of(&import.doc.scenes[0].layers[0].keys[0]);
        assert!((nodes[1].point.x - 11.95).abs() < 1e-6);
        assert!((nodes[1].point.y + 18.3).abs() < 1e-6);
        let out = nodes[0].handle_out.clone().expect("handle out");
        assert!((out.x - 18.8298177).abs() < 1e-5);
        assert!((out.y - 7.2035156).abs() < 1e-5);
        let held = nodes[1].handle_in.clone().expect("handle in");
        assert!((held.x - 22.8131507).abs() < 1e-5);
        assert!((held.y - 1.1035156).abs() < 1e-5);
    }

    #[test]
    fn negative_edge_points_are_twos_complement() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#00ff00\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0[#FFFFC0.4 #28.0 -20 0!-20 0|0 0\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Imported", &[]).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        let (nodes, _, _) = path_of(&import.doc.scenes[0].layers[0].keys[0]);
        let out = nodes[0].handle_out.clone().expect("handle out");
        assert!((out.x + 2.125).abs() < 1e-6);
        assert!((out.y - 1.3333333).abs() < 1e-5);
        let held = nodes[1].handle_in.clone().expect("handle in");
        assert!((held.x + 2.4583333).abs() < 1e-5);
    }

    #[test]
    fn art_brush_uses_its_vector_tip_and_guide_scaling() {
        let svg = concat!(
            r#"<svg viewBox="0 0 64 16"><defs><g id="arrow"><path d="M0 5 L48 5 L48 0 L64 8 L48 16 L48 11 L0 11 Z"/></g></defs>"#,
            r##"<use href="#arrow" transform="matrix(1 0 0 1 0 0)"/></svg>"##
        );
        let imported = art_brush_sample(svg, "!400 600|4400 600");
        assert!(imported.notes.is_empty(), "{:?}", imported.notes);
        let [Shape::Path { nodes, fill, stroke, closed: true, .. }] = imported.doc.scenes[0].layers[0].keys[0].shapes.as_slice()
            else { panic!("expected vector artwork") };
        assert_eq!(fill, "#144d80");
        assert_eq!(stroke, "none");
        assert!(nodes.iter().any(|node| same(&node.point, &Point { x: 204.0, y: 22.0 })));
        assert!(nodes.iter().any(|node| same(&node.point, &Point { x: 220.0, y: 30.0 })));
        let (xml, members) = xfl::export_package(&imported.doc);
        let restored = parse(&xml, "Brush", &members).expect("restore brush outlines");
        let [restored_shape] = restored.doc.scenes[0].layers[0].keys[0].shapes.as_slice() else { panic!("restored brush outline") };
        let bounds = crate::document::shape_bounds(restored_shape);
        assert_eq!((bounds.x, bounds.y, bounds.w, bounds.h), (20.0, 22.0, 200.0, 16.0));
    }

    #[test]
    fn an_unsupported_art_brush_keeps_the_visible_plain_stroke() {
        let imported = art_brush_sample(r#"<svg viewBox="0 0 64 16"><use href="other.svg#arrow"/></svg>"#,
            "!400 600|4400 600");
        assert_eq!(imported.notes, vec!["1 brush stroke was imported as a plain stroke"]);
        let [Shape::Path { fill, stroke, closed: false, .. }] = imported.doc.scenes[0].layers[0].keys[0].shapes.as_slice()
            else { panic!("expected plain stroke fallback") };
        assert_eq!(fill, "none");
        assert_eq!(stroke, "#144d80");
    }

    fn art_brush_sample(svg: &str, edges: &str) -> Import {
        let brush = serde_json::json!({
            "FlashPaintBrushType": "ArtBrush", "artDirection": "0", "scaleOptionm": "2",
            "leftEdgePercentage": "0", "rightEdgePercentage": "75", "svgData": svg
        });
        let definitions = format!("<paintbrushdefinitions><paintbrushdefinition index=\"1\" brushParam=\"{}\"/></paintbrushdefinitions>", xfl::escape(&brush.to_string()));
        let shape = format!(concat!(
            "<DOMShape><strokes><StrokeStyle index=\"1\"><PaintBrushStroke paintBrushDefinition=\"1\" weight=\"16\">",
            "<fill><SolidColor color=\"#144d80\"/></fill></PaintBrushStroke></StrokeStyle></strokes>",
            "<edges><Edge strokeStyle=\"1\" edges=\"{}\"/></edges></DOMShape>"
        ), edges);
        let xml = stage_xml(&art(&plain(0, 1, &shape))).replace("<timelines>",
            "<brushdefinitions><Include href=\"PaintBrushDefinitions.xml\"/></brushdefinitions><timelines>");
        parse(&xml, "Brush", &[("PaintBrushDefinitions.xml".to_string(), definitions.into_bytes())]).expect("import brush")
    }

    #[test]
    fn shape_matrix_is_baked_into_geometry() {
        let body = "<DOMShape><matrix><Matrix a=\"2\" d=\"2\" tx=\"20\" ty=\"10\"/></matrix><fills><FillStyle index=\"1\"><SolidColor color=\"#0000ff\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0|40 0!40 0|40 40!40 40|0 40\"/></edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let (nodes, _, _) = path_of(&doc.scenes[0].layers[0].keys[0]);
        assert!((nodes[0].point.x - 20.0).abs() < 0.001);
        assert!((nodes[0].point.y - 10.0).abs() < 0.001);
        assert!((nodes[2].point.x - 24.0).abs() < 0.001);
        assert!((nodes[2].point.y - 14.0).abs() < 0.001);
    }

    #[test]
    fn stroke_width_comes_from_twips() {
        let body = "<DOMShape><strokes><StrokeStyle index=\"1\"><SolidStroke scaleMode=\"none\" caps=\"none\" w=\"40\"><SolidColor color=\"#000000\"/></SolidStroke></StrokeStyle></strokes><edges><Edge strokeStyle=\"1\" edges=\"!0 0|100 0\"/></edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        match &doc.scenes[0].layers[0].keys[0].shapes[0] {
            Shape::Path {
                stroke, width, fill, ..
            } => {
                assert_eq!(stroke, "#000000");
                assert_eq!(fill, "none");
                assert!((width - 2.0).abs() < 0.001);
            }
            other => panic!("expected a path, got {other:?}"),
        }
    }

    #[test]
    fn variable_width_strokes_preserve_geometry_and_styles_through_xfl() {
        let body = r##"<DOMShape><matrix><Matrix a="2" b="0.5" c="-0.3" d="3" tx="20" ty="10"/></matrix><strokes><StrokeStyle index="1"><SolidStroke scaleMode="normal" caps="square" joints="miter" miterLimit="12" weight="15.4"><fill><SolidColor color="#123456" alpha="0.5"/></fill><VariablePointWidth><WidthMarker position="0" left="0" right="0" type="corner"/><WidthMarker position="0.5" left="0.5" right="0.25"/><WidthMarker position="1" left="0" right="0" type="corner"/></VariablePointWidth></SolidStroke></StrokeStyle></strokes><edges><Edge strokeStyle="1" edges="!0 0|2000 0"/></edges></DOMShape>"##;
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let shape = &doc.scenes[0].layers[0].keys[0].shapes[0];
        let Shape::Path { nodes, stroke_style: Some(style), width, .. } = shape else { panic!("styled path"); };
        assert_eq!(style.cap,StrokeCap::Square);
        assert_eq!(style.join,StrokeJoin::Miter);
        assert_eq!(style.miter_limit,12.0);
        assert_eq!(style.scale_mode,StrokeScale::Normal);
        assert_eq!(style.widths.len(),3);
        assert_eq!(style.widths[1].right,0.25);
        assert!(!style.widths[1].corner);
        let before=crate::stroke::outline(nodes,false,*width,style);
        let xml=xfl::document_xml(&doc);
        assert!(xml.contains("<VariablePointWidth>"));
        assert!(xml.contains("weight=\"15.4\""));
        let again=parsed(&xml);
        let Shape::Path { nodes: next, stroke_style: Some(next_style), width: next_width, .. } = &again.scenes[0].layers[0].keys[0].shapes[0] else { panic!("styled path"); };
        assert_eq!(style,next_style);
        assert_eq!(nodes,next);
        assert_eq!(before,crate::stroke::outline(next,false,*next_width,next_style));
    }

    #[test]
    fn hairline_strokes_land_on_the_editors_minimum() {
        let body = "<DOMShape><strokes><StrokeStyle index=\"1\"><SolidStroke scaleMode=\"none\" caps=\"none\" w=\"2\"><SolidColor color=\"#000000\"/></SolidStroke></StrokeStyle></strokes><edges><Edge strokeStyle=\"1\" edges=\"!0 0|100 0\"/></edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let shape = &doc.scenes[0].layers[0].keys[0].shapes[0];
        match shape {
            Shape::Path { width, .. } => assert_eq!(*width, 0.5),
            other => panic!("expected a path, got {other:?}"),
        }
        crate::document::validate(shape).expect("hairline");
    }

    #[test]
    fn filled_paths_without_a_stroke_stay_valid() {
        let doc = parsed(&stage_xml(&art(&plain(0, 1, &square(0.0)))));
        let shape = &doc.scenes[0].layers[0].keys[0].shapes[0];
        match shape {
            Shape::Path { stroke, width, .. } => {
                assert_eq!(stroke, "none");
                assert_eq!(*width, 0.0);
            }
            other => panic!("expected a path, got {other:?}"),
        }
        crate::document::validate(shape).expect("filled");
    }

    #[test]
    fn shared_edges_reconstruct_into_filled_faces() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#ff0000\"/></FillStyle><FillStyle index=\"2\"><SolidColor color=\"#0000ff\"/></FillStyle></fills><edges>\
            <Edge fillStyle1=\"1\" edges=\"!0 0|400 0\"/>\
            <Edge fillStyle1=\"2\" edges=\"!400 0|800 0\"/>\
            <Edge fillStyle1=\"2\" edges=\"!800 0|800 800\"/>\
            <Edge fillStyle1=\"2\" edges=\"!800 800|400 800\"/>\
            <Edge fillStyle1=\"1\" edges=\"!400 800|0 800\"/>\
            <Edge fillStyle1=\"1\" edges=\"!0 800|0 0\"/>\
            <Edge fillStyle0=\"2\" fillStyle1=\"1\" edges=\"!400 0|400 800\"/>\
            </edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let shapes = &doc.scenes[0].layers[0].keys[0].shapes;
        assert_eq!(shapes.len(), 2, "{shapes:?}");
        let mut fills: Vec<String> = Vec::new();
        for shape in shapes {
            match shape {
                Shape::Path {
                    nodes,
                    closed,
                    fill,
                    stroke,
                    ..
                } => {
                    assert!(closed, "face should be closed");
                    assert_eq!(stroke, "none");
                    assert_eq!(nodes.len(), 4, "{nodes:?}");
                    fills.push(fill.clone());
                }
                other => panic!("expected a path, got {other:?}"),
            }
        }
        fills.sort();
        assert_eq!(fills, vec!["#0000ff".to_string(), "#ff0000".to_string()]);
    }

    #[test]
    fn text_restores_breaks_and_font() {
        let body = "<DOMStaticText width=\"120\" height=\"30\" autoExpand=\"true\"><matrix><Matrix tx=\"4\" ty=\"6\"/></matrix><textRuns><DOMTextRun><characters>hi&#xd;there</characters><textAttrs><DOMTextAttrs aliasText=\"false\" lineHeight=\"21.6\" size=\"18\" face=\"ArialMT\" fillColor=\"#616161\" textAlign=\"center\" letterSpacing=\"1\" fontJustification=\"LEFT\"/></textAttrs></DOMTextRun></textRuns></DOMStaticText>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        match &doc.scenes[0].layers[0].keys[0].shapes[0] {
            Shape::Text {
                x,
                y,
                text,
                size,
                family,
                color,
                spacing,
                leading,
                align,
                matrix,
            } => {
                assert_eq!(text, "hi\nthere");
                assert_eq!((*x, *y), (4.0, 6.0));
                assert!((size - 18.0).abs() < 0.001);
                assert_eq!(family, "Arial");
                assert_eq!(color, "#616161");
                assert!((spacing - 1.0).abs() < 0.001);
                assert!((leading - 1.2).abs() < 0.001);
                assert_eq!(*align, TextAlign::Center);
                assert!(matrix.is_none());
            }
            other => panic!("expected text, got {other:?}"),
        }
    }

    #[test]
    fn letter_spacing_stays_in_the_editors_range() {
        let body = "<DOMStaticText><textRuns><DOMTextRun><characters>go</characters><textAttrs><DOMTextAttrs size=\"12\" letterSpacing=\"900\"/></textAttrs></DOMTextRun></textRuns></DOMStaticText>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let shape = &doc.scenes[0].layers[0].keys[0].shapes[0];
        match shape {
            Shape::Text { spacing, .. } => assert_eq!(*spacing, 500.0),
            other => panic!("expected text, got {other:?}"),
        }
        crate::document::validate(shape).expect("spacing");
    }

    #[test]
    fn postscript_faces_become_family_names() {
        let body = "<DOMStaticText><textRuns><DOMTextRun><characters>go</characters><textAttrs><DOMTextAttrs size=\"12\" face=\"TimesNewRomanPSMT\"/></textAttrs></DOMTextRun></textRuns></DOMStaticText>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        match &doc.scenes[0].layers[0].keys[0].shapes[0] {
            Shape::Text { family, .. } => assert_eq!(family, "Times New Roman"),
            other => panic!("expected text, got {other:?}"),
        }
    }

    #[test]
    fn animate_face_names_decode_to_families() {
        for (face, want) in [
            ("TimesNewRomanPSMT", "Times New Roman"),
            ("Verdana", "Verdana"),
            ("MyOddFont", "MyOddFont"),
        ] {
            let body = format!(
                "<DOMStaticText><textRuns><DOMTextRun><characters>x</characters><textAttrs><DOMTextAttrs face=\"{face}\"/></textAttrs></DOMTextRun></textRuns></DOMStaticText>"
            );
            let doc = parsed(&stage_xml(&art(&plain(0, 1, &body))));
            let Shape::Text { family, .. } = &doc.scenes[0].layers[0].keys[0].shapes[0] else {
                panic!("expected text");
            };
            assert_eq!(family, want);
        }
    }

    #[test]
    fn native_and_legacy_frame_labels_survive_exchange_on_empty_keys() {
        let frames = concat!(
            "<DOMFrame index=\"0\" keyMode=\"256\" name=\"turn &amp; jump\" labelType=\"name\"><elements/></DOMFrame>",
            "<DOMFrame index=\"2\" keyMode=\"9728\" name=\"turn &amp; jump\" labelType=\"name\"><elements/></DOMFrame>",
            "<DOMFrame index=\"4\" keyMode=\"256\"><FrameLabel name=\"legacy\"/><elements/></DOMFrame>"
        );
        let import = parse(&stage_xml(&art(frames)), "Imported", &[]).expect("parse");
        let labels = |doc: &Document| {
            doc.scenes[0].layers[0].keys.iter()
                .map(|key| (key.frame, key.label.clone()))
                .collect::<Vec<_>>()
        };
        let expected = vec![
            (0, Some("turn & jump".to_string())),
            (2, Some("turn & jump".to_string())),
            (4, Some("legacy".to_string())),
        ];
        assert_eq!(labels(&import.doc), expected);
        let (xml, members) = crate::xfl::export_package(&import.doc);
        let restored = parse(&xml, "Restored", &members).expect("restore");
        assert_eq!(labels(&restored.doc), expected);
    }

    #[test]
    fn classic_easing_intensity_survives_exchange() {
        for (acceleration, tweens, midpoint) in [
            (100, "<Ease target=\"all\" intensity=\"-100\"/>", 0.25),
            (100, "<Ease target=\"all\" intensity=\"50\"/>", 0.625),
            (100, "<Ease target=\"all\" intensity=\"0\"/>", 0.5),
            (100, "", 0.75),
            (-100, "", 0.25),
        ] {
            let first = format!(
                "<DOMFrame index=\"0\" duration=\"12\" tweenType=\"motion\" keyMode=\"17921\" acceleration=\"{acceleration}\"><tweens>{tweens}</tweens><elements/></DOMFrame>"
            );
            let frames = format!("{first}{}", plain(12, 1, ""));
            let import = parse(&stage_xml(&art(&frames)), "Imported", &[]).expect("parse");
            assert!(import.notes.is_empty());
            let key = &import.doc.scenes[0].layers[0].keys[0];
            assert!(key.tween);
            assert!((crate::document::ease_progress(0.5, &key.easing) - midpoint).abs() < 1e-9);
            let (xml, members) = crate::xfl::export_package(&import.doc);
            let restored = parse(&xml, "Restored", &members).expect("restore");
            assert_eq!(restored.doc.scenes[0].layers[0].keys[0].easing, key.easing);
        }
    }

    #[test]
    fn motion_tween_sets_an_easing_preset() {
        let frame = "<DOMFrame index=\"0\" duration=\"12\" tweenType=\"motion\" motionTweenSnap=\"true\" keyMode=\"22017\"><tweens><Ease target=\"all\" method=\"circOut\"/></tweens><elements/></DOMFrame>";
        let doc = parsed(&stage_xml(&art(&format!(
            "{}{}",
            frame,
            plain(12, 1, "")
        ))));
        let layer = &doc.scenes[0].layers[0];
        assert!(layer.keys[0].tween);
        assert!(!layer.keys[1].tween);
        assert_eq!(layer.keys[0].easing.method, Some(crate::document::EasingMethod::CircOut));
        assert!(layer.keys[1].easing == Easing::linear());
    }

    #[test]
    fn custom_easing_defaults_omitted_coordinates_and_preserves_segments() {
        for controls in [
            "<Point/><Point x=\"0.25\"/><Point x=\"0.75\" y=\"1\"/><Point x=\"1\" y=\"1\"/>",
            "<Point/><Point x=\"0.16666666666666666\"/><Point x=\"0.3333333333333333\"/><Point x=\"0.5\"/><Point x=\"0.6666666666666666\" y=\"0.3333333333333333\"/><Point x=\"0.8333333333333334\" y=\"0.6666666666666666\"/><Point x=\"1\" y=\"1\"/>",
        ] {
            let frame = format!("<DOMFrame index=\"0\" duration=\"12\" tweenType=\"motion\" keyMode=\"22017\"><tweens><CustomEase target=\"all\">{controls}</CustomEase></tweens><elements/></DOMFrame>");
            let frames = format!("{frame}{}", plain(12, 1, ""));
            let import = parse(&stage_xml(&art(&frames)), "Imported", &[]).expect("parse");
            assert!(import.notes.is_empty());
            let easing = &import.doc.scenes[0].layers[0].keys[0].easing;
            if easing.points.is_empty() {
                assert_eq!(easing.x1, 0.25);
                assert_eq!(easing.y1, 0.0);
            } else {
                assert_eq!(easing.points.len(), 7);
                assert_eq!(crate::document::ease_progress(0.25, easing), 0.0);
                assert!((crate::document::ease_progress(0.75, easing) - 0.5).abs() < 1e-9);
            }
            let (xml, members) = crate::xfl::export_package(&import.doc);
            let restored = parse(&xml, "Restored", &members).expect("restore");
            assert_eq!(&restored.doc.scenes[0].layers[0].keys[0].easing, easing);
        }
    }

    #[test]
    fn unsupported_custom_curves_are_reported_instead_of_discarded_silently() {
        for points in [
            "<Point x=\"0\" y=\"0\"/><Point x=\"NaN\" y=\"0\"/><Point x=\"1\" y=\"1\"/><Point x=\"1\" y=\"1\"/>",
            "<Point x=\"0\" y=\"0\"/><Point x=\"0.6\" y=\"0.1\"/><Point x=\"0.3\" y=\"0.3\"/><Point x=\"0.5\" y=\"0.5\"/><Point x=\"0.7\" y=\"0.7\"/><Point x=\"0.8\" y=\"0.9\"/><Point x=\"1\" y=\"1\"/>",
        ] {
            let frame = format!("<DOMFrame index=\"0\" duration=\"12\" tweenType=\"motion\" keyMode=\"22017\"><tweens><CustomEase target=\"all\">{points}</CustomEase></tweens><elements/></DOMFrame>");
            let import = parse(&stage_xml(&art(&frame)), "Imported", &[]).expect("parse");
            assert_eq!(import.doc.scenes[0].layers[0].keys[0].easing, Easing::linear());
            assert_eq!(import.notes, vec!["1 custom easing curve was imported as linear"]);
        }
    }

    #[test]
    fn unknown_easing_falls_back_to_linear() {
        let frame = "<DOMFrame index=\"0\" duration=\"12\" tweenType=\"motion\" keyMode=\"22017\"><tweens><Ease target=\"all\" method=\"wobble\"/></tweens><elements/></DOMFrame>";
        let import = parse(&stage_xml(&art(frame)), "Imported", &[]).expect("parse");
        assert_eq!(
            import.doc.scenes[0].layers[0].keys[0].easing,
            Easing::linear()
        );
        assert_eq!(
            import.notes,
            vec!["1 custom easing curve was imported as linear".to_string()]
        );
    }

    #[test]
    fn symbol_instances_are_reported() {
        let body = "<DOMSymbolInstance libraryItemName=\"Guy\" symbolType=\"graphic\"><matrix><Matrix tx=\"10\" ty=\"20\"/></matrix></DOMSymbolInstance><DOMSymbolInstance libraryItemName=\"Cat\"/>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Imported", &[]).expect("parse");
        let layer = &import.doc.scenes[0].layers[0];
        assert_eq!(layer.keys.len(), 1);
        assert!(layer.keys[0].shapes.is_empty());
        assert_eq!(
            import.notes,
            vec!["2 symbol instances were skipped".to_string()]
        );
    }

    fn symbol_file_xml(name: &str, item_id: &str, kind: &str, layers: &str) -> String {
        format!("<DOMSymbolItem xmlns=\"http://ns.adobe.com/xfl/2008/\" name=\"{name}\" itemID=\"{item_id}\" symbolType=\"{kind}\"><timeline><DOMTimeline name=\"{name}\" currentFrame=\"0\"><layers>{layers}</layers></DOMTimeline></timeline></DOMSymbolItem>")
    }

    fn symbol_member(name: &str, item_id: &str, layers: &str) -> (String, Vec<u8>) {
        let xml = symbol_file_xml(name, item_id, "graphic", layers);
        (format!("LIBRARY/{name}.xml"), xml.into_bytes())
    }

    fn include(href: &str, item_id: &str) -> String {
        format!("<Include href=\"{href}\" itemID=\"{item_id}\" loadImmediate=\"false\"/>")
    }

    fn library_stage(includes: &str, layers: &str) -> String {
        format!("<DOMDocument xmlns=\"http://ns.adobe.com/xfl/2008/\" backgroundColor=\"#999999\" width=\"640\" height=\"360\" frameRate=\"12.0000\"><symbols>{includes}</symbols><timelines><DOMTimeline name=\"Scene 1\" currentFrame=\"0\"><layers>{layers}</layers></DOMTimeline></timelines></DOMDocument>")
    }

    fn placement(attrs: &str, matrix: &str) -> String {
        format!("<DOMSymbolInstance {attrs}>{matrix}</DOMSymbolInstance>")
    }

    fn placed_at(body: &str) -> Vec<Shape> {
        let members = vec![symbol_member(
            "Guy",
            "id-1",
            &art(&plain(0, 1, &square(0.0))),
        )];
        let xml = library_stage(
            &include("Guy.xml", "id-1"),
            &art(&plain(0, 1, body)),
        );
        let import = parse(&xml, "Imported", &members).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        import.doc.scenes[0].layers[0].keys[0].shapes.clone()
    }

    fn shape_of(body: &str) -> Shape {
        placed_at(body).remove(0)
    }

    #[test]
    fn camera_pan_projects_tweened_art_but_keeps_attached_layers_fixed() {
        let camera_key = |index, duration, x: f64, tween| {
            let flags = if tween { " tweenType=\"motion\" easeMethodName=\"circOut\"" } else { "" };
            format!("<DOMFrame index=\"{index}\" duration=\"{duration}\" keyMode=\"9728\"{flags}><elements><DOMSymbolInstance libraryItemName=\"__Camera__\" isVisible=\"false\"><matrix><Matrix tx=\"{x}\" ty=\"180\"/></matrix></DOMSymbolInstance></elements></DOMFrame>")
        };
        let frames = format!("{}{}{}{}", plain(0, 1, ""), camera_key(1, 4, 320.0, false),
            camera_key(5, 4, 409.35, true), camera_key(9, 4, 320.0, false));
        let layers = format!(concat!(
            "<DOMLayer name=\"Camera\" layerType=\"camera\"><frames>{}</frames></DOMLayer>",
            "<DOMLayer name=\"Pinned folder\" layerType=\"folder\" attachedToCamera=\"true\"/>",
            "<DOMLayer name=\"Pinned\" parentLayerIndex=\"1\"><frames>{}</frames></DOMLayer>",
            "<DOMLayer name=\"Camera mask\" layerType=\"mask\" attachedToCamera=\"true\"><frames>{}</frames></DOMLayer>",
            "<DOMLayer name=\"World\" layerType=\"masked\" parentLayerIndex=\"3\"><frames>{}</frames></DOMLayer>"
        ), frames, plain(0, 10, &square(0.0)), plain(0, 10, &square(0.0)), plain(0, 10, &square(0.0)));
        let import = parse(&stage_xml(&layers), "Camera", &[]).expect("camera import");
        assert!(import.notes.is_empty(), "{:?}", import.notes);
        let check = |doc: &Document| {
            let scene = &doc.scenes[0];
            assert_eq!(scene.length(), 13);
            assert!(scene.layers[0].attached_to_camera);
            for (frame, expected) in [(0, 0.0), (4, 0.0), (5, -89.35), (7, -89.35 * (1.0 - 0.75f64.sqrt())), (9, 0.0)] {
                let evaluated = doc.evaluate(&scene.id, frame).expect("camera evaluation");
                assert!(evaluated.layers[0].children[0].parent_matrix.is_none());
                assert!(evaluated.layers[1].mask.as_ref().expect("camera mask").parent_matrix.is_none());
                let actual = evaluated.layers[1].parent_matrix.map_or(0.0, |m| m.e);
                assert!((actual - expected).abs() < 1e-9, "frame {frame}: {actual} != {expected}");
            }
        };
        check(&import.doc);
        let (xml, members) = xfl::export_package(&import.doc);
        let restored = parse(&xml, "Camera", &members).expect("camera reimport");
        assert_eq!(import.doc.scenes[0].camera, restored.doc.scenes[0].camera);
        check(&restored.doc);
    }

    #[test]
    fn a_library_symbol_keeps_its_own_timeline() {
        let members = vec![
            symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0)))),
            symbol_member("Girl", "id-2", &art(&plain(0, 2, &square(2.0)))),
        ];
        let xml = library_stage(
            &format!("{}{}", include("Guy.xml", "id-1"), include("Girl.xml", "id-2")),
            "",
        );
        let import = parse(&xml, "Imported", &members).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        assert_eq!(import.doc.symbols.len(), 2);
        assert_eq!(import.doc.symbols[0].id, "id-1");
        assert_eq!(import.doc.symbols[0].name, "Guy");
        assert_eq!(import.doc.symbols[0].kind, SymbolKind::Graphic);
        assert_eq!(import.doc.symbols[0].layers[0].name, "Art");
        assert_eq!(path_of(&import.doc.symbols[0].layers[0].keys[0]).2, "#ff0000");
        assert_eq!(import.doc.symbols[1].layers[0].keys.len(), 1);
        assert_eq!(import.doc.symbols[1].layers[0].length, 2);
    }

    #[test]
    fn a_symbol_file_kind_survives_the_import() {
        let members = vec![(
            "LIBRARY/Clip.xml".to_string(),
            symbol_file_xml("Clip", "id-9", "movie clip", &art(&plain(0, 1, &square(0.0))))
                .into_bytes(),
        )];
        let import = parse(
            &library_stage(&include("Clip.xml", "id-9"), ""),
            "Imported",
            &members,
        )
        .expect("parse");
        assert_eq!(import.doc.symbols[0].kind, SymbolKind::MovieClip);
    }

    #[test]
    fn instance_filters_are_preserved_with_the_placement() {
        let members = vec![symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0))))];
        let body = placement(
            "libraryItemName=\"Guy\"",
            "<filters><GlowFilter color=\"#FF3333\" blurX=\"44\" blurY=\"56\"/><BlurFilter blurX=\"0\" blurY=\"4\"/></filters>",
        );
        let xml = library_stage(&include("Guy.xml", "id-1"), &art(&plain(0, 1, &body)));
        let import = parse(&xml, "Imported", &members).expect("parse");
        assert!(import.notes.is_empty());
        let Shape::Instance { symbol, filters, .. } = &import.doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("instance") };
        assert_eq!(symbol, "id-1");
        assert_eq!(filters.len(), 2);
        assert_eq!(filters[0].kind, SymbolFilterKind::Glow);
        assert_eq!((filters[0].blur_x, filters[0].blur_y), (44.0, 56.0));
        assert_eq!(filters[1].kind, SymbolFilterKind::Blur);
        assert_eq!((filters[1].blur_x, filters[1].blur_y), (0.0, 4.0));
        assert_eq!(import.doc.symbols.len(), 1);
    }

    #[test]
    fn pcm_stream_sound_and_envelopes_survive_fla_exchange() {
        let pcm: Vec<u8> = (0..441).flat_map(|value: i16| [value.to_le_bytes(), (-value).to_le_bytes()].concat()).collect();
        let media_xml = "<media><DOMSoundItem name=\"Music.wav\" href=\"Music.wav\" soundDataHRef=\"music.dat\" format=\"44kHz 16bit Stereo\" sampleCount=\"441\" dataLength=\"1764\"/></media>";
        let frame = "<DOMFrame index=\"3\" duration=\"12\" keyMode=\"9728\" soundName=\"Music.wav\" soundSync=\"stream\" soundLoop=\"2\" inPoint44=\"22\" outPoint44=\"400\" soundEffect=\"custom\"><SoundEnvelope><SoundEnvelopePoint mark44=\"0\" level0=\"0\" level1=\"32768\"/><SoundEnvelopePoint mark44=\"400\" level0=\"32768\" level1=\"0\"/></SoundEnvelope><elements/></DOMFrame>";
        let xml = stage_xml(&format!("<DOMLayer><frames>{frame}</frames></DOMLayer>")).replace("<timelines>", &format!("{media_xml}<timelines>"));
        let original = crate::sound::wave(&vec![1; pcm.len()], 48000, 2, 16).unwrap();
        let members = vec![("bin/music.dat".into(), pcm.clone()), ("LIBRARY/Music.wav".into(), original)];
        let imported = parse(&xml, "Sound", &members).expect("import");
        assert!(imported.notes.is_empty());
        assert_eq!(imported.doc.sounds.len(), 1);
        let sound = &imported.doc.sounds[0];
        assert_eq!((sound.sample_rate, sound.channels, sound.samples), (44100, 2, 441));
        let wave = crate::sound::payload(&sound.source).unwrap();
        assert_eq!(crate::sound::wave_data(&wave).unwrap().3, pcm);
        let cue = imported.doc.scenes[0].layers[0].keys[1].sound.as_ref().expect("cue");
        assert_eq!(cue.sync, crate::sound::SoundSync::Stream);
        assert_eq!((cue.in_point, cue.out_point, cue.loops), (22, Some(400), 2));
        assert_eq!(cue.envelope[1].right, 0);
        let (xml, members) = xfl::export_package(&imported.doc);
        let restored = parse(&xml, "Restored", &members).expect("restore");
        assert!(restored.notes.is_empty());
        assert_eq!(restored.doc.sounds, imported.doc.sounds);
        assert_eq!(restored.doc.scenes[0].layers[0].keys[1].sound.as_ref(), Some(cue));
        let high = parse(&xml.replace("44kHz", "88.2kHz"), "High rate", &members).expect("high rate");
        assert_eq!(high.doc.sounds[0].sample_rate, 88200);
        let (xml, members) = xfl::export_package(&high.doc);
        let restored = parse(&xml, "Restored high rate", &members).expect("high rate round trip");
        assert_eq!(restored.doc.sounds[0].sample_rate, 88200);
    }

    #[test]
    fn symbol_filters_round_trip_order_flags_and_precise_parameters() {
        let members = vec![symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0))))];
        let body = placement("libraryItemName=\"Guy\"", r##"<filters>
          <GlowFilter color="#FFCC66" blurX="10.4761905670166" blurY="22" quality="3" strength="0.46"/>
          <BlurFilter blurX="0" blurY="4" quality="3" isEnabled="false"/>
          <DropShadowFilter color="#123456" alpha="0.2109375" angle="-30.5" distance="9.125" strength="1.91" inner="true" knockout="true" hideObject="true"/>
        </filters>"##);
        let xml = library_stage(&include("Guy.xml", "id-1"), &art(&plain(0, 1, &body)));
        let import = parse(&xml, "Filters", &members).expect("parse");
        assert!(import.notes.is_empty());
        let Shape::Instance { filters, .. } = &import.doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("instance") };
        assert!(!filters[1].enabled);
        assert_eq!(filters[2].alpha, 0.2109375);
        assert!(filters[2].inner && filters[2].knockout && filters[2].hide_object);
        let frame = import.doc.evaluate(&import.doc.scenes[0].id, 0).expect("evaluate");
        let Shape::Group { filters: evaluated, .. } = &frame.layers[0].shapes[0] else { panic!("artwork") };
        assert_eq!(filters, evaluated);
        let (xml, members) = xfl::export_package(&import.doc);
        let restored = parse(&xml, "Filters", &members).expect("restore");
        let Shape::Instance { filters: actual, .. } = &restored.doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("instance") };
        assert_eq!(filters, actual);
    }

    #[test]
    fn unsupported_and_invalid_symbol_filters_are_reported() {
        let members = vec![symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0))))];
        let body = placement("libraryItemName=\"Guy\"", "<filters><BevelFilter/><BlurFilter blurX=\"-1\"/><BlurFilter/></filters>");
        let xml = library_stage(&include("Guy.xml", "id-1"), &art(&plain(0, 1, &body)));
        let import = parse(&xml, "Filters", &members).expect("parse");
        assert_eq!(import.notes, vec!["2 filters were skipped"]);
        let Shape::Instance { filters, .. } = &import.doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("instance") };
        assert_eq!(filters.len(), 1);
    }

    #[test]
    fn a_placement_points_at_its_library_symbol() {
        let shape = shape_of(&placement(
            "libraryItemName=\"Guy\" symbolType=\"graphic\"",
            "<matrix><Matrix a=\"2\" d=\"3\" tx=\"10\" ty=\"20\"/></matrix>",
        ));
        match shape {
            Shape::Instance {
                blend: _,
                filters: _,
                color: _,
                symbol,
                name,
                matrix,
                visible,
                first_frame,
                looping,
            } => {
                assert_eq!(symbol, "id-1");
                assert_eq!(name, "");
                assert_eq!(
                    matrix.expect("matrix"),
                    Affine {
                        a: 2.0,
                        b: 0.0,
                        c: 0.0,
                        d: 3.0,
                        e: 10.0,
                        f: 20.0
                    }
                );
                assert!(visible);
                assert_eq!(first_frame, 0);
                assert_eq!(looping, LoopMode::SingleFrame);
            }
            other => panic!("expected a placement, got {other:?}"),
        }
    }

    #[test]
    fn instance_blends_round_trip_and_isolate_nested_artwork() {
        let modes = [SymbolBlend::Add, SymbolBlend::Overlay, SymbolBlend::Invert, SymbolBlend::HardLight];
        let nested = modes.iter().map(|mode| {
            placement(&format!("libraryItemName=\"Guy\" blendMode=\"{}\"", mode.name()), "")
        }).collect::<String>();
        let members = [
            symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0)))),
            symbol_member("Nested", "id-2", &art(&plain(0, 1, &nested))),
        ];
        let body = format!("{}{}", placement("libraryItemName=\"Nested\"", ""),
            placement("libraryItemName=\"Guy\" blendMode=\"subtract\"", ""));
        let xml = library_stage(&format!("{}{}", include("Guy.xml", "id-1"), include("Nested.xml", "id-2")),
            &art(&plain(0, 1, &body)));
        let imported = parse(&xml, "Blends", &members).expect("parse");
        assert_eq!(imported.notes, vec!["1 blend mode was imported as normal"]);
        let check = |doc: &Document| {
            let result = doc.evaluate(&doc.scenes[0].id, 0).expect("evaluate");
            let [Shape::Group { blend: Some(SymbolBlend::Layer), children, .. }, Shape::Group { blend: None, .. }]
                = result.layers[0].shapes.as_slice() else { panic!("blending symbol groups") };
            assert_eq!(children.len(), modes.len());
            for (child, mode) in children.iter().zip(modes) {
                assert!(matches!(child, Shape::Group { blend: Some(blend), .. } if *blend == mode));
            }
        };
        check(&imported.doc);
        let (xml, members) = xfl::export_package(&imported.doc);
        let restored = parse(&xml, "Blends", &members).expect("restore");
        assert!(restored.notes.is_empty());
        check(&restored.doc);
    }

    #[test]
    fn symbol_color_effects_survive_import_evaluation_and_export() {
        let cases = [
            ("alphaMultiplier=\"0.2109375\"", [1.0, 1.0, 1.0, 0.2109375], [0.0; 4]),
            ("brightness=\"-0.19\"", [0.81, 0.81, 0.81, 1.0], [0.0; 4]),
            ("brightness=\"1\"", [0.0, 0.0, 0.0, 1.0], [255.0, 255.0, 255.0, 0.0]),
            ("tintMultiplier=\"0.5\" tintColor=\"#ff8000\"", [0.5, 0.5, 0.5, 1.0], [127.5, 64.0, 0.0, 0.0]),
            ("redMultiplier=\"0.125\" blueOffset=\"24\" alphaOffset=\"-3\"", [0.125, 1.0, 1.0, 1.0], [0.0, 0.0, 24.0, -3.0]),
        ];
        for (attributes, mult, offset) in cases {
            let member = symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0))));
            let body = placement("libraryItemName=\"Guy\" symbolType=\"graphic\"", &format!("<color><Color {attributes}/></color>"));
            let xml = library_stage(&include("Guy.xml", "id-1"), &art(&plain(0, 1, &body)));
            let import = parse(&xml, "Colors", &[member]).expect("parse");
            assert!(import.notes.is_empty(), "{:?}", import.notes);
            let expected = ColorTransform { mult, offset };
            let Shape::Instance { color: Some(actual), .. } = &import.doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("colored instance") };
            assert_eq!(actual, &expected);
            let frame = import.doc.evaluate(&import.doc.scenes[0].id, 0).expect("evaluate");
            let Shape::Group { color: Some(color), .. } = &frame.layers[0].shapes[0] else { panic!("colored artwork") };
            assert_eq!(color, &expected);
            let (xml, members) = xfl::export_package(&import.doc);
            let restored = parse(&xml, "Colors", &members).expect("restore");
            let Shape::Instance { color: Some(color), .. } = &restored.doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("restored color") };
            assert_eq!(color, &expected);
        }
    }

    #[test]
    fn parented_layers_inherit_the_parent_instance_transform() {
        let members = [symbol_member("Body", "body", &art(&plain(0, 2, &square(0.0)))),
            symbol_member("Face", "face", &art(&plain(0, 2, &square(0.0))))];
        let parent = placement("libraryItemName=\"Body\" symbolType=\"graphic\"", "<matrix><Matrix tx=\"100\" ty=\"50\"/></matrix>");
        let child = placement("libraryItemName=\"Face\" symbolType=\"graphic\"", "<matrix><Matrix tx=\"10\" ty=\"5\"/></matrix>");
        let layers = format!("<DOMLayer name=\"Body\" layerRiggingIndex=\"7\"><frames>{}</frames></DOMLayer><DOMLayer name=\"Face\"><frames>{}</frames></DOMLayer>",
            plain(0, 2, &parent), plain(0, 2, &child).replacen("<DOMFrame", "<DOMFrame parentLayerIndex=\"7\"", 1));
        let xml = library_stage(&format!("{}{}", include("Body.xml", "body"), include("Face.xml", "face")), &layers);
        let import = parse(&xml, "Parented", &members).expect("parse");
        let evaluated = import.doc.evaluate(&import.doc.scenes[0].id, 0).expect("evaluate");
        let bounds = crate::document::shape_bounds(&evaluated.layers[1].shapes[0]);
        let parent = evaluated.layers[1].parent_matrix.as_ref().expect("parent transform");
        let point = crate::document::apply_affine(parent, &Point { x: bounds.x, y: bounds.y });
        assert_eq!((bounds.x, bounds.y), (10.0, 5.0));
        assert_eq!((point.x, point.y), (110.0, 55.0));
        let (xml, members) = xfl::export_package(&import.doc);
        assert!(xml.contains("layerRiggingIndex="));
        let restored = parse(&xml, "Restored parent", &members).expect("restore");
        let evaluated = restored.doc.evaluate(&restored.doc.scenes[0].id, 0).expect("restored evaluation");
        let bounds = crate::document::shape_bounds(&evaluated.layers[1].shapes[0]);
        let parent = evaluated.layers[1].parent_matrix.as_ref().expect("restored parent");
        let point = crate::document::apply_affine(parent, &Point { x: bounds.x, y: bounds.y });
        assert_eq!((point.x, point.y), (110.0, 55.0));
    }

    #[test]
    fn vector_parent_origins_survive_exchange_round_trips() {
        let members = [symbol_member("Face", "face", &art(&plain(0, 2, &square(0.0))))];
        let parent = square(0.0).replacen("<DOMShape>", "<DOMShape><matrix><Matrix tx=\"100\" ty=\"50\"/></matrix>", 1);
        let child = placement("libraryItemName=\"Face\" symbolType=\"graphic\"", "<matrix><Matrix tx=\"10\" ty=\"5\"/></matrix>");
        let layers = format!("<DOMLayer name=\"Body\" layerRiggingIndex=\"7\"><frames>{}</frames></DOMLayer><DOMLayer name=\"Face\"><frames>{}</frames></DOMLayer>",
            plain(0, 2, &parent), plain(0, 2, &child).replacen("<DOMFrame", "<DOMFrame parentLayerIndex=\"7\"", 1));
        let xml = library_stage(&include("Face.xml", "face"), &layers);
        let import = parse(&xml, "Vector parent", &members).expect("parse");
        let (xml, members) = xfl::export_package(&import.doc);
        let restored = parse(&xml, "Restored vector parent", &members).expect("restore");
        let evaluated = restored.doc.evaluate(&restored.doc.scenes[0].id, 0).expect("evaluate");
        let bounds = crate::document::shape_bounds(&evaluated.layers[1].shapes[0]);
        let parent = evaluated.layers[1].parent_matrix.as_ref().expect("parent transform");
        let point = crate::document::apply_affine(parent, &Point { x: bounds.x, y: bounds.y });
        assert_eq!((point.x, point.y), (110.0, 55.0));
    }

    #[test]
    fn grouped_and_stroked_drivers_preserve_artwork_and_parent_matrices() {
        let matrix = r#"<matrix><Matrix a="2" b="0.5" c="-0.3" d="3" tx="20" ty="10"/></matrix>"#;
        let filled = square(0.0).replacen("<DOMShape>", &format!("<DOMShape>{matrix}"), 1);
        let stroke = format!(r##"<DOMShape>{matrix}<strokes><StrokeStyle index="1"><SolidStroke scaleMode="normal" caps="square" joints="miter" weight="4"><fill><SolidColor color="#123456"/></fill><VariablePointWidth><WidthMarker position="0.5" left="0.5" right="0.25"/></VariablePointWidth></SolidStroke></StrokeStyle></strokes><edges><Edge strokeStyle="1" edges="!0 0|2000 0"/></edges></DOMShape>"##);
        let group = format!("<DOMGroup>{matrix}<members>{}</members></DOMGroup>", square(0.0));
        let singular = filled.replace("a=\"2\"", "a=\"0\"").replace("b=\"0.5\"", "b=\"0\"");
        for body in [filled, stroke, group, singular] {
            let layers = format!("<DOMLayer name=\"Driver\" layerRiggingIndex=\"7\"><frames>{}</frames></DOMLayer><DOMLayer name=\"Child\"><frames>{}</frames></DOMLayer>",
                plain(0, 2, &body), plain(0, 2, &square(0.0)).replacen("<DOMFrame", "<DOMFrame parentLayerIndex=\"7\"", 1));
            let import = parse(&stage_xml(&layers), "Driver", &[]).unwrap();
            let before = import.doc.evaluate(&import.doc.scenes[0].id, 0).unwrap();
            let (xml, members) = xfl::export_package(&import.doc);
            let restored = parse(&xml, "Restored", &members).unwrap();
            let after = restored.doc.evaluate(&restored.doc.scenes[0].id, 0).unwrap();
            assert_eq!(before.layers[1].parent_matrix, after.layers[1].parent_matrix);
            let before = crate::document::shape_bounds(&Shape::Group { blend: None, children: before.layers[0].shapes.clone(), clip: None, filters: vec![], color: None });
            let after = crate::document::shape_bounds(&Shape::Group { blend: None, children: after.layers[0].shapes.clone(), clip: None, filters: vec![], color: None });
            for (a, b) in [(before.x, after.x), (before.y, after.y), (before.w, after.w), (before.h, after.h)] {
                assert!((a - b).abs() < 0.01, "driver bounds changed: {a} != {b}");
            }
        }
    }

    #[test]
    fn a_movie_clip_with_no_loop_attribute_renders_after_a_blank_first_frame() {
        let member = symbol_member("Guy", "id-1", &art(&format!("{}{}", plain(0, 1, ""), plain(1, 1, &square(0.0)))));
        let xml = library_stage(
            &include("Guy.xml", "id-1"),
            &art(&plain(0, 3, &placement("libraryItemName=\"Guy\"", ""))),
        );
        let import = parse(&xml, "Imported", &[member]).expect("parse");
        let scene = &import.doc.scenes[0].id;
        let first = import.doc.evaluate(scene, 0).expect("first");
        let next = import.doc.evaluate(scene, 1).expect("next");
        let [Shape::Group { children, .. }] = first.layers[0].shapes.as_slice() else { panic!("instance") };
        assert!(children.is_empty());
        let [Shape::Group { children, .. }] = next.layers[0].shapes.as_slice() else { panic!("instance") };
        assert!(!children.is_empty());
    }

    #[test]
    fn a_placement_keeps_its_name_label_and_loop() {
        let shape = shape_of(&placement(
            "name=\"hero\" libraryItemName=\"Guy\" isVisible=\"false\" firstFrame=\"4\" loop=\"loop\"",
            "",
        ));
        match shape {
            Shape::Instance {
                blend: _,
                filters: _,
                color: _,
                symbol,
                name,
                matrix,
                visible,
                first_frame,
                looping,
            } => {
                assert_eq!(symbol, "id-1");
                assert_eq!(name, "hero");
                assert!(matrix.is_none());
                assert!(!visible);
                assert_eq!(first_frame, 4);
                assert_eq!(looping, LoopMode::Loop);
            }
            other => panic!("expected a placement, got {other:?}"),
        }
    }

    #[test]
    fn a_flipped_placement_mirrors_its_basis_vectors() {
        let shape = shape_of(&placement(
            "libraryItemName=\"Guy\" FlipX=\"true\" FlipY=\"true\"",
            "<matrix><Matrix a=\"2\" d=\"3\" tx=\"10\" ty=\"20\"/></matrix>",
        ));
        match shape {
            Shape::Instance {
                matrix: Some(place),
                ..
            } => {
                assert_eq!(place.a, -2.0);
                assert_eq!(place.d, -3.0);
                assert_eq!(place.e, 10.0);
            }
            other => panic!("expected a flipped placement, got {other:?}"),
        }
    }

    #[test]
    fn every_placement_of_one_symbol_shares_the_same_library_entry() {
        let body = format!(
            "{}{}",
            placement("libraryItemName=\"Guy\"", "<matrix><Matrix tx=\"5\" ty=\"5\"/></matrix>"),
            placement("libraryItemName=\"Guy\"", "")
        );
        let shapes = placed_at(&body);
        assert_eq!(shapes.len(), 2);
        for shape in &shapes {
            match shape {
                Shape::Instance { symbol, .. } => assert_eq!(symbol, "id-1"),
                other => panic!("expected a placement, got {other:?}"),
            }
        }
    }

    #[test]
    fn a_symbol_without_its_file_is_reported_once_per_gap() {
        let xml = library_stage(
            &include("Guy.xml", "id-1"),
            &art(&plain(0, 1, &placement("libraryItemName=\"Guy\"", ""))),
        );
        let import = parse(&xml, "Imported", &[]).expect("parse");
        assert!(import.doc.symbols.is_empty());
        assert!(import.doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(
            import.notes,
            vec![
                "1 symbol instance was skipped".to_string(),
                "1 library symbol was not imported".to_string()
            ]
        );
    }

    #[test]
    fn a_broken_symbol_file_does_not_leave_a_dangling_placement() {
        let members = vec![(
            "LIBRARY/Guy.xml".to_string(),
            b"<DOMSymbolItem name=\"Guy\"".to_vec(),
        )];
        let xml = library_stage(
            &include("Guy.xml", "id-1"),
            &art(&plain(0, 1, &placement("libraryItemName=\"Guy\"", ""))),
        );
        let import = parse(&xml, "Imported", &members).expect("parse");
        assert!(import.doc.symbols.is_empty());
        assert_eq!(
            import.notes,
            vec![
                "1 symbol instance was skipped".to_string(),
                "1 library symbol was not imported".to_string()
            ]
        );
    }

    #[test]
    fn a_group_emptied_by_a_missing_symbol_is_pruned() {
        let missing = placement("libraryItemName=\"Guy\"", "");
        let inside = format!("<DOMGroup><members><DOMGroup><members>{missing}</members></DOMGroup></members></DOMGroup>");
        let members = vec![symbol_member("Dot", "id-2", &art(&plain(0, 1, &inside)))];
        let xml = library_stage(
            &format!("{}{}", include("Dot.xml", "id-2"), include("Guy.xml", "id-1")),
            &art(&plain(0, 1, &placement("libraryItemName=\"Dot\"", ""))),
        );
        let import = parse(&xml, "Imported", &members).expect("parse");
        assert_eq!(import.doc.symbols.len(), 1);
        assert!(import.doc.symbols[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(import.doc.scenes[0].layers[0].keys[0].shapes.len(), 1);
        assert_eq!(
            import.notes,
            vec![
                "1 symbol instance was skipped".to_string(),
                "1 library symbol was not imported".to_string()
            ]
        );
    }

    #[test]
    fn library_members_that_are_not_symbol_files_are_left_alone() {
        let xml = library_stage(
            &include("Guy.swf", "id-1"),
            &art(&plain(0, 1, &placement("libraryItemName=\"Guy\"", ""))),
        );
        let import = parse(&xml, "Imported", &[]).expect("parse");
        assert!(import.doc.symbols.is_empty());
        assert_eq!(
            import.notes,
            vec!["1 symbol instance was skipped".to_string()]
        );
    }

    #[test]
    fn a_symbol_that_is_never_placed_still_lands() {
        let members = vec![symbol_member("Guy", "id-1", &art(&plain(0, 1, &square(0.0))))];
        let import = parse(
            &library_stage(&include("Guy.xml", "id-1"), &art(&plain(0, 1, ""))),
            "Imported",
            &members,
        )
        .expect("parse");
        assert_eq!(import.doc.symbols.len(), 1);
        assert_eq!(import.notes, Vec::<String>::new());
    }

    #[test]
    fn nested_placements_cross_reference_whatever_order_the_files_land_in() {
        let solo = art(&plain(0, 1, &square(0.0)));
        let inside = art(&plain(
            0,
            1,
            &placement("libraryItemName=\"Girl\"", "<matrix><Matrix tx=\"8\" ty=\"9\"/></matrix>"),
        ));
        let members = vec![
            symbol_member("Guy", "id-1", &inside),
            symbol_member("Girl", "id-2", &solo),
        ];
        let xml = library_stage(
            &format!("{}{}", include("Guy.xml", "id-1"), include("Girl.xml", "id-2")),
            &art(&plain(0, 1, &placement("libraryItemName=\"Girl\"", ""))),
        );
        let import = parse(&xml, "Imported", &members).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        assert_eq!(import.doc.symbols.len(), 2);
        let Shape::Instance { symbol, .. } =
            import.doc.symbols[0].layers[0].keys[0].shapes[0].clone()
        else {
            panic!("expected a nested placement");
        };
        assert_eq!(symbol, "id-2");
    }

    #[test]
    fn gradient_fills_import_as_gradients() {
        let attr = (-90f64).to_radians() * 65536.0;
        let body = format!(
            "<DOMShape><fills><FillStyle index=\"1\"><LinearGradientFill focus=\"0\" angle=\"{}\"><Gradient interpolation=\"linear\" type=\"linear\" focus=\"0\"><GradientStop position=\"#ff0000\" ratio=\"0\"/><GradientStop position=\"#00ff00FF\" ratio=\"255\"/></Gradient></LinearGradientFill></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0|40 0!40 0|40 40!40 40|0 40\"/></edges></DOMShape>",
            attr.round() as i64
        );
        let import = parse(&stage_xml(&art(&plain(0, 1, &body))), "Imported", &[]).expect("parse");
        assert_eq!(import.notes, Vec::<String>::new());
        let Shape::Path { fill, gradient, .. } = &import.doc.scenes[0].layers[0].keys[0].shapes[0]
        else {
            panic!("expected a path");
        };
        assert_eq!(fill, "#ff0000");
        let Some(Gradient::Linear { angle, stops, .. }) = gradient else {
            panic!("expected a linear gradient");
        };
        assert!((angle - 90.0).abs() < 0.001, "{angle}");
        assert_eq!(
            stops,
            &vec![
                GradientStop { offset: 0.0, color: "#ff0000".to_string() },
                GradientStop { offset: 1.0, color: "#00ff00".to_string() }
            ]
        );
    }

    #[test]
    fn animate_gradients_keep_placement_focal_spread_and_alpha() {
        let body = "<DOMShape><matrix><Matrix a=\"2\" d=\"3\" tx=\"5\" ty=\"7\"/></matrix><fills><FillStyle index=\"1\"><RadialGradient focalPointRatio=\"0.635\" spreadMethod=\"reflect\"><matrix><Matrix a=\"0.125\" b=\"0.25\" c=\"-0.5\" d=\"0.125\" tx=\"10\" ty=\"20\"/></matrix><GradientEntry color=\"#4ED0FD\" alpha=\"0.713725490196078\" ratio=\"0\"/><GradientEntry color=\"#0099FF\" alpha=\"0\" ratio=\"0.768627450980392\"/></RadialGradient></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0|400 0|400 400|0 400|0 0\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Mapped", &[]).unwrap();
        assert!(import.notes.is_empty());
        let gradient = crate::document::shape_gradient(&import.doc.scenes[0].layers[0].keys[0].shapes[0]).unwrap();
        let space = gradient.space().unwrap();
        assert_eq!(space.matrix, Affine { a: 204.8, b: 614.4000000000001, c: -819.2, d: 307.20000000000005, e: 25.0, f: 67.0 });
        assert_eq!(space.spread, crate::document::GradientSpread::Reflect);
        assert_eq!(space.focal, 0.635);
        assert_eq!(gradient.stops()[0].color, "#4ed0fdb6");
        assert_eq!(gradient.stops()[1].color, "#0099ff00");
        let (xml, members) = xfl::export_package(&import.doc);
        assert!(xml.contains("<RadialGradient "));
        assert!(!xml.contains("RadialGradientFill"));
        let back = parse(&xml, "Mapped", &members).unwrap();
        let roundtrip = crate::document::shape_gradient(&back.doc.scenes[0].layers[0].keys[0].shapes[0]).unwrap();
        assert_eq!(roundtrip, gradient);
    }

    #[test]
    fn authored_gradients_export_with_animate_gradient_entries() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><LinearGradientFill angle=\"0\"><Gradient><GradientStop position=\"#ff000080\" ratio=\"0\"/><GradientStop position=\"#0000ff\" ratio=\"255\"/></Gradient></LinearGradientFill></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0|400 0|400 200|0 200|0 0\"/></edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let (xml, members) = xfl::export_package(&doc);
        assert!(xml.contains("<LinearGradient "));
        assert!(!xml.contains("LinearGradientFill"));
        assert!(!xml.contains("focalPointRatio"));
        let back = parse(&xml, "Authored", &members).unwrap();
        let gradient = crate::document::shape_gradient(&back.doc.scenes[0].layers[0].keys[0].shapes[0]).unwrap();
        assert_eq!(gradient.space().unwrap().matrix, Affine { a: 10.0, b: 0.0, c: 0.0, d: 10.0, e: 10.0, f: 5.0 });
        assert_eq!(gradient.stops()[0].color, "#ff000080");
    }

    #[test]
    fn unusual_layers_are_reported_not_guessed() {
        let layers = "<DOMLayer name=\"Guide\" layerType=\"guide\"><frames><DOMFrame index=\"0\" duration=\"1\" keyMode=\"9728\"><elements/></DOMFrame></frames></DOMLayer>\
            <DOMLayer name=\"Clip\" type=\"mask\"><frames><DOMFrame index=\"0\" duration=\"1\" keyMode=\"9728\"><elements/></DOMFrame></frames></DOMLayer>\
            <DOMLayer name=\"Music\" blendMode=\"multiply\"><frames><DOMFrame index=\"0\" duration=\"1\" keyMode=\"9728\" soundName=\"hit.wav\"><SoundEnvelope><SoundEnvelopePoint level0=\"32768\" level1=\"32768\"/></SoundEnvelope></DOMFrame></frames></DOMLayer>";
        let import = parse(&stage_xml(layers), "Imported", &[]).expect("parse");
        let names: Vec<&str> = import
            .doc
            .scenes[0]
            .layers
            .iter()
            .map(|layer| layer.name.as_str())
            .collect();
        assert_eq!(names, vec!["Guide", "Clip", "Music"]);
        assert!(import.doc.scenes[0].layers[0].guide);
        assert!(import.doc.scenes[0].layers[2].masked);
        let evaluated = import.doc.evaluate(&import.doc.scenes[0].id, 0).expect("evaluate");
        assert!(!evaluated.layers.iter().any(|layer| layer.id == import.doc.scenes[0].layers[0].id));
        assert!(!import.notes.iter().any(|note| note.contains("guide layer")));
        assert!(!import
            .notes
            .iter()
            .any(|note| note.contains("mask layer")));
        assert!(import
            .notes
            .contains(&"1 blend mode was imported as normal".to_string()));
        assert!(import.notes.contains(&"1 frame sound was skipped".to_string()));
    }

    fn holder(name: &str, attrs: &str) -> String {
        format!("<DOMLayer name=\"{name}\" {attrs}><frames><DOMFrame index=\"0\" duration=\"1\" keyMode=\"9728\"><elements/></DOMFrame></frames></DOMLayer>")
    }

    #[test]
    fn a_mask_layer_clips_the_layer_below_it() {
        let layers = format!(
            "{}{}{}",
            holder("Clip", "layerType=\"mask\" parentLayerIndex=\"-1\""),
            holder("Art", "layerType=\"masked\" parentLayerIndex=\"0\""),
            holder("Back", "")
        );
        let import = parse(&stage_xml(&layers), "Imported", &[]).expect("parse");
        let scene = &import.doc.scenes[0];
        assert_eq!(
            scene.layers.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
            vec!["Clip", "Art", "Back"]
        );
        assert!(!scene.layers[0].masked);
        assert!(scene.layers[1].masked);
        assert!(!scene.layers[2].masked);
        assert!(import.notes.is_empty());
    }

    #[test]
    fn one_mask_clips_multiple_layers_and_round_trips() {
        let layers = format!(
            "{}{}{}{}",
            holder("Clip", "layerType=\"mask\""),
            holder("Art", "parentLayerIndex=\"0\""),
            holder("More", "parentLayerIndex=\"0\""),
            holder("Back", "parentLayerIndex=\"-1\"")
        );
        let import = parse(&stage_xml(&layers), "Imported", &[]).expect("parse");
        let scene = &import.doc.scenes[0];
        assert!(scene.layers[1].masked);
        assert!(scene.layers[0].mask_provider);
        assert!(scene.layers[2].masked);
        assert!(import.notes.is_empty());
        let frame = import.doc.evaluate(&scene.id, 0).expect("evaluate");
        assert_eq!(frame.layers.len(), 3);
        assert!(frame.layers[0].mask.is_some() && frame.layers[1].mask.is_some());
        let (xml, members) = xfl::export_package(&import.doc);
        let restored = parse(&xml, "Restored", &members).expect("restore");
        assert!(restored.notes.is_empty());
        let layers = &restored.doc.scenes[0].layers;
        assert!(layers[0].mask_provider && layers[1].masked && layers[2].masked);
    }

    #[test]
    fn a_mask_without_a_layer_to_clip_is_reported() {
        let layers = format!(
            "{}{}",
            holder("Art", ""),
            holder("Clip", "layerType=\"mask\" parentLayerIndex=\"-1\"")
        );
        let import = parse(&stage_xml(&layers), "Imported", &[]).expect("parse");
        assert_eq!(import.doc.scenes[0].layers.len(), 2);
        assert!(!import.doc.scenes[0].layers.iter().any(|l| l.masked));
        assert_eq!(
            import.notes,
            vec!["1 mask layer was imported as a plain layer".to_string()]
        );
    }

    #[test]
    fn a_folder_layer_keeps_the_layers_below_it() {
        let layers = format!(
            "{}{}{}{}{}",
            holder("Group", "layerType=\"folder\" parentLayerIndex=\"-1\""),
            holder("Art", "parentLayerIndex=\"0\""),
            holder("Inner", "layerType=\"folder\" parentLayerIndex=\"0\""),
            holder("Deep", "parentLayerIndex=\"2\""),
            holder("Back", "parentLayerIndex=\"-1\"")
        );
        let import = parse(&stage_xml(&layers), "Imported", &[]).expect("parse");
        let scene = &import.doc.scenes[0];
        assert_eq!(
            scene.layers.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
            vec!["Group", "Back"]
        );
        assert!(scene.layers[0].folder);
        assert_eq!(
            scene.layers[0]
                .children
                .iter()
                .map(|l| l.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Art", "Inner"]
        );
        assert_eq!(scene.layers[0].children[1].children[0].name, "Deep");
        assert!(import.notes.is_empty());
    }

    #[test]
    fn bitmap_fills_are_reported() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><DOMBitmapFill href=\"Face.png\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0|40 0!40 0|40 40!40 40|0 40\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Imported", &[]).expect("parse");
        assert!(import.doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(import.notes, vec!["1 bitmap fill was skipped".to_string()]);
    }

    #[test]
    fn undecodable_edge_markup_is_reported() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#ff0000\"/></FillStyle></fills><edges><Edge fillStyle1=\"1\" edges=\"!0 0:20 20\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Imported", &[]).expect("parse");
        assert!(import.doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(
            import.notes,
            vec!["1 shape used edge markup that could not be decoded".to_string()]
        );
    }

    #[test]
    fn shape_tween_keeps_its_geometry() {
        let frame = "<DOMFrame index=\"0\" duration=\"6\" tweenType=\"shape\" keyMode=\"17922\"><MorphShape><morphSegments><MorphSegment startPointA=\"-15.4, -18\"/></morphSegments></MorphShape><elements>";
        let xml = stage_xml(&art(&format!(
            "{}{}</elements></DOMFrame>",
            frame,
            square(0.0)
        )));
        let import = parse(&xml, "Imported", &[]).expect("parse");
        let layer = &import.doc.scenes[0].layers[0];
        assert!(layer.keys[0].tween);
        let (nodes, closed, _) = path_of(&layer.keys[0]);
        assert!(closed);
        assert_eq!(nodes.len(), 4);
        assert!(import
            .notes
            .contains(&"1 shape tween was imported as a keyframe".to_string()));
    }

    #[test]
    fn morph_curves_use_fractional_twips_and_endpoint_matrices() {
        let stroke = |edge: &str, matrix: &str| format!("<DOMShape>{matrix}<strokes><StrokeStyle index=\"1\"><SolidStroke weight=\"15.4\" w=\"1\"><fill><SolidColor color=\"#123456\" alpha=\"0.5\"/></fill></SolidStroke></StrokeStyle></strokes><edges><Edge strokeStyle=\"1\" edges=\"{edge}\"/></edges></DOMShape>");
        let start = stroke("!0 0|256 0", "<matrix><Matrix tx=\"5\"/></matrix>");
        let end = stroke("!0 256[128 512 256 256", "<matrix><Matrix tx=\"15\"/></matrix>").replace("alpha=\"0.5\"", "alpha=\"1\"");
        let morph = "<MorphShape mappingType=\"angular\"><morphSegments><MorphSegment startPointA=\"0, 0\" startPointB=\"0, 1\" strokeIndex1=\"0\" strokeIndex2=\"0\"><MorphCurves controlPointA=\"0.5, 0\" controlPointB=\"0.5, 2\" anchorPointA=\"#1.0, 0\" anchorPointB=\"1, 1\"/></MorphSegment></morphSegments><morphHintsList><MorphHint startPoint=\"0, 0\" endPoint=\"0, 1\" key=\"3\"/></morphHintsList></MorphShape>";
        let xml = stage_xml(&art(&format!("<DOMFrame index=\"0\" duration=\"10\" tweenType=\"shape\">{morph}<elements>{start}</elements></DOMFrame>{}", plain(10, 1, &end))));
        let import = parse(&xml, "Imported", &[]).unwrap();
        assert!(!import.notes.iter().any(|note| note.contains("shape tween")));
        let layer = &import.doc.scenes[0].layers[0];
        let tween = layer.keys[0].morph.as_ref().unwrap();
        assert_eq!(tween.source.as_ref().unwrap().hints[0].end, Point { x: 15.0, y: 12.8 });
        let evaluated = crate::document::evaluate_layer(layer, 5).unwrap();
        let Shape::Path { nodes, stroke, width, .. } = &evaluated.shapes[0] else { panic!("path"); };
        assert!((nodes[0].point.x - 10.0).abs() < 1e-8);
        assert!((nodes[0].point.y - 6.4).abs() < 1e-8);
        assert_eq!(stroke, "#123456c0");
        assert_eq!(*width, 15.4);
        assert!(nodes[0].handle_out.unwrap().y > nodes[0].point.y);
        let (xml, members) = xfl::export_package(&import.doc);
        assert!(xml.contains("<MorphCurves "));
        let roundtrip = parse(&xml, "Imported", &members).unwrap();
        let evaluated_again = crate::document::evaluate_layer(&roundtrip.doc.scenes[0].layers[0], 5).unwrap();
        assert_eq!(evaluated.shapes, evaluated_again.shapes);
    }

    #[test]
    fn morph_coordinates_decode_signed_hexadecimal() {
        assert_eq!(morph_point("#FFFFFD.01, #0.72"), Some(Point { x: -38.35, y: 5.7 }));
        assert_eq!(morph_point("1, NaN"), None);
        assert_eq!(morph_point("1, 2, 3"), None);
    }

    #[test]
    fn selection_flags_do_not_change_paint_or_split_contours() {
        let body = "<DOMShape><fills><FillStyle index=\"1\"><SolidColor color=\"#ff0000\" alpha=\"0.00392156862745098\"/></FillStyle></fills><strokes><StrokeStyle index=\"1\"><SolidStroke weight=\"4\"><fill><SolidColor color=\"#00ff00\"/></fill></SolidStroke></StrokeStyle></strokes><edges><Edge fillStyle1=\"1\" strokeStyle=\"1\" edges=\"!0 0S2|200 0!200 0S4|200 200!200 200S7|0 200!0 200S0|0 0\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Selected", &[]).unwrap();
        assert!(import.notes.is_empty());
        let shapes = &import.doc.scenes[0].layers[0].keys[0].shapes;
        assert_eq!(shapes.len(), 1);
        let Shape::Path { nodes, closed, fill, stroke, width, .. } = &shapes[0] else { panic!("path"); };
        assert_eq!(nodes.len(), 4);
        assert!(*closed);
        assert_eq!(fill, "#ff000001");
        assert_eq!(stroke, "#00ff00");
        assert_eq!(*width, 4.0);
    }

    #[test]
    fn malformed_xml_is_rejected() {
        for case in ["<DOMDocument width=\"640\"", "<DOMDocument></DOMWrong>", "<DOMDocument><timelines></DOMDocument>"] {
            let error = parse(case, "Imported", &[]).expect_err("malformed");
            assert!(
                error.starts_with("the .xfl document is not valid xml"),
                "{error}"
            );
        }
        assert_eq!(
            parse("<span></span>", "Imported", &[]).expect_err("not xfl"),
            "the .xfl document is not valid xml"
        );
        assert!(parse("<DOMDocument></DOMDocument>", "Imported", &[]).is_ok());
    }

    #[test]
    fn missing_attributes_default() {
        let doc = parsed("<DOMDocument></DOMDocument>");
        assert_eq!((doc.width, doc.height, doc.fps), (1, 1, 24));
        assert_eq!(doc.background, "#ffffff");
        assert_eq!(doc.scenes[0].layers[0].keys.len(), 1);
        let xml = "<DOMDocument><timelines><DOMTimeline><layers><DOMLayer><frames>\
            <DOMFrame><elements><DOMShape><fills><FillStyle><SolidColor color=\"#ff0000\"/></FillStyle></fills>\
            <edges><Edge fillStyle1=\"1\" edges=\"!0 0|20 0!20 0|20 20\"/></edges></DOMShape></elements></DOMFrame>\
            </frames></DOMLayer></layers></DOMTimeline></timelines></DOMDocument>";
        let doc = parsed(xml);
        let layer = &doc.scenes[0].layers[0];
        assert_eq!(layer.name, "Layer");
        assert_eq!(layer.length, 1);
        assert_eq!(layer.keys.len(), 1);
        let (nodes, closed, fill) = path_of(&layer.keys[0]);
        assert_eq!(fill, "#ff0000");
        assert!(closed);
        assert_eq!(nodes.len(), 3);
    }

    #[test]
    fn unpainted_edges_are_dropped() {
        let body = "<DOMShape><edges><Edge edges=\"!0 0|40 0\"/></edges></DOMShape>";
        let import = parse(&stage_xml(&art(&plain(0, 1, body))), "Imported", &[]).expect("parse");
        assert!(import.doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        assert!(import.notes.is_empty(), "{:?}", import.notes);
    }

    #[test]
    fn writer_output_reads_back_with_matching_geometry() {
        let doc = fixture();
        let first = xfl::document_xml(&doc);
        let import = parse(&first, "Round trip", &[]).expect("parse");
        let read = &import.doc;
        assert_eq!((read.width, read.height, read.fps), (320, 240, 24));
        assert_eq!(read.background, "#ffffff");
        assert_eq!(read.scenes[0].layers[0].name, "Art");
        assert_eq!(read.scenes[0].layers[0].length, 6);
        assert_eq!(read.scenes[0].layers[0].keys.len(), 2);
        let corners = [(100.0, 50.0), (120.0, 50.0), (120.0, 70.0), (100.0, 70.0)];
        let (nodes, closed, fill) = path_of(&read.scenes[0].layers[0].keys[0]);
        assert!(closed);
        assert_eq!(fill, "#ff0000");
        assert_eq!(nodes.len(), 4);
        for (index, corner) in corners.iter().enumerate() {
            let dx = nodes[index].point.x - corner.0;
            let dy = nodes[index].point.y - corner.1;
            assert!(dx.hypot(dy) < 0.05, "node {index} drifted by {dx} {dy}");
        }
        let second = xfl::document_xml(read);
        assert_eq!(edges_of_xml(&first), edges_of_xml(&second));
        assert!(import.notes.is_empty(), "{:?}", import.notes);
    }

    #[test]
    fn a_placed_image_round_trips_through_the_library() {
        let doc = image_book(150.0, 60.0, 80.0, 40.0);
        let xml = xfl::document_xml(&doc);
        let members = xfl::library_members(&doc);
        assert_eq!(members[0].0, "LIBRARY/Bitmap 1.png".to_string());
        let import = parse(&xml, "Round trip", &members).expect("parse");
        assert!(import.notes.is_empty(), "{:?}", import.notes);
        assert_eq!(
            import.doc.scenes[0].layers[0].keys[0].shapes,
            doc.scenes[0].layers[0].keys[0].shapes
        );
    }

    #[test]
    fn a_placed_svg_round_trips_through_the_library() {
        let mut doc = image_book(0.0, 0.0, 80.0, 40.0);
        let Shape::Bitmap { source, .. } = &mut doc.scenes[0].layers[0].keys[0].shapes[0] else {
            panic!("expected a bitmap")
        };
        *source = crate::media::data_url("svg", &svg(40, 20));
        let members = xfl::library_members(&doc);
        assert_eq!(members[0].0, "LIBRARY/Bitmap 1.svg".to_string());
        let import = parse(&xfl::document_xml(&doc), "Round trip", &members).expect("parse");
        assert!(import.notes.is_empty(), "{:?}", import.notes);
        assert_eq!(
            import.doc.scenes[0].layers[0].keys[0].shapes,
            doc.scenes[0].layers[0].keys[0].shapes
        );
    }

    #[test]
    fn a_turned_image_round_trips_through_the_library() {
        let mut doc = image_book(0.0, 0.0, 40.0, 20.0);
        let shapes = &mut doc.scenes[0].layers[0].keys[0].shapes;
        let Shape::Bitmap { matrix, .. } = &mut shapes[0] else {
            panic!("expected a bitmap")
        };
        *matrix = Some(Affine {
            a: -2.0,
            b: 0.0,
            c: 0.0,
            d: 1.0,
            e: 100.0,
            f: 20.0,
        });
        let expected = shapes.clone();
        let import = parse(&xfl::document_xml(&doc), "Round trip", &xfl::library_members(&doc))
            .expect("parse");
        assert!(import.notes.is_empty(), "{:?}", import.notes);
        assert_eq!(import.doc.scenes[0].layers[0].keys[0].shapes, expected);
    }

    #[test]
    fn a_turned_image_keeps_its_matrix() {
        let body = "<DOMBitmapInstance libraryItemName=\"Bitmap 1\"><matrix><Matrix a=\"0\" b=\"1\" c=\"-1\" d=\"0\" tx=\"100\" ty=\"50\"/></matrix></DOMBitmapInstance>";
        let shapes = placed(body);
        match &shapes[0] {
            Shape::Bitmap {
                x,
                y,
                w,
                h,
                source,
                matrix,
            } => {
                assert_eq!((*x, *y), (0.0, 0.0));
                assert_eq!((*w, *h), (40.0, 20.0));
                assert_eq!(
                    *matrix,
                    Some(Affine {
                        a: 0.0,
                        b: 1.0,
                        c: -1.0,
                        d: 0.0,
                        e: 100.0,
                        f: 50.0
                    })
                );
                assert_eq!(*source, crate::media::data_url("png", &png(40, 20)));
            }
            other => panic!("expected a bitmap, got {other:?}"),
        }
    }

    #[test]
    fn a_stretched_image_bakes_its_scale_into_the_box() {
        let body = "<DOMBitmapInstance libraryItemName=\"Bitmap 1\"><matrix><Matrix a=\"2\" b=\"0\" c=\"0\" d=\"3\" tx=\"10\" ty=\"20\"/></matrix></DOMBitmapInstance>";
        let shapes = placed(body);
        match &shapes[0] {
            Shape::Bitmap {
                x,
                y,
                w,
                h,
                matrix,
                ..
            } => {
                assert_eq!((*x, *y, *w, *h), (10.0, 20.0, 80.0, 60.0));
                assert!(matrix.is_none());
            }
            other => panic!("expected a bitmap, got {other:?}"),
        }
    }

    #[test]
    fn a_flipped_image_keeps_the_flip_in_its_matrix() {
        let body = "<DOMBitmapInstance libraryItemName=\"Bitmap 1\"><matrix><Matrix a=\"-2\" b=\"0\" c=\"0\" d=\"1\" tx=\"100\" ty=\"20\"/></matrix></DOMBitmapInstance>";
        let shapes = placed(body);
        match &shapes[0] {
            Shape::Bitmap {
                x,
                y,
                w,
                h,
                matrix,
                ..
            } => {
                assert_eq!((*x, *y, *w, *h), (0.0, 0.0, 40.0, 20.0));
                let place = matrix.expect("matrix");
                assert_eq!((place.a, place.d, place.e, place.f), (-2.0, 1.0, 100.0, 20.0));
                crate::document::validate(&shapes[0]).expect("valid");
            }
            other => panic!("expected a bitmap, got {other:?}"),
        }
    }

    #[test]
    fn an_impossible_stretch_keeps_the_scale_in_its_matrix() {
        let body = "<DOMBitmapInstance libraryItemName=\"Bitmap 1\"><matrix><Matrix a=\"900\" b=\"0\" c=\"0\" d=\"1\" tx=\"10\" ty=\"20\"/></matrix></DOMBitmapInstance>";
        let shapes = placed(body);
        match &shapes[0] {
            Shape::Bitmap { w, h, matrix, .. } => {
                assert_eq!((*w, *h), (40.0, 20.0));
                assert_eq!(matrix.expect("matrix").a, 900.0);
                crate::document::validate(&shapes[0]).expect("valid");
            }
            other => panic!("expected a bitmap, got {other:?}"),
        }
    }

    #[test]
    fn placed_images_without_their_files_are_reported() {
        let body = "<DOMBitmapInstance libraryItemName=\"Bitmap 1\"><matrix><Matrix tx=\"10\" ty=\"20\"/></matrix></DOMBitmapInstance>\
            <DOMBitmapInstance libraryItemName=\"Gone\"><matrix><Matrix tx=\"30\" ty=\"40\"/></matrix></DOMBitmapInstance>";
        let item = "<DOMBitmapItem name=\"Bitmap 1\" href=\"Bitmap 1.png\" frameRight=\"800\" frameBottom=\"400\"/>";
        let import = parse(&media_stage(item, &art(&plain(0, 1, body))), "Imported", &[])
            .expect("parse");
        assert!(import.doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(
            import.notes,
            vec!["2 placed images that could not be read are skipped".to_string()]
        );
    }

    #[test]
    fn archive_member_selects_the_document() {
        let doc = fixture();
        let members = crate::fla::archive_members(&doc);
        let body = crate::fla::member_bytes(&members, xfl::DOM_DOCUMENT).expect("member");
        let text = String::from_utf8(body).expect("utf8");
        let import = parse(&text, "Round trip", &members).expect("parse");
        assert_eq!(import.doc.width, 320);
        assert_eq!(import.doc.scenes[0].layers[0].keys[0].shapes.len(), 1);
        assert!(crate::fla::member_bytes(&members, "Missing.xml").is_none());
    }

    #[test]
    fn oversized_documents_are_refused() {
        let huge = format!(
            "<DOMDocument width=\"{}\"></DOMDocument>",
            "1".repeat(PROJECT_LIMIT + 1)
        );
        assert_eq!(
            parse(&huge, "Imported", &[]).expect_err("size"),
            "the .xfl document is too large"
        );
    }

    #[test]
    fn grouped_edges_inherit_their_style() {
        let body = "<DOMShape><fills><FillStyle index=\"2\"><SolidColor color=\"#00ff00\"/></FillStyle></fills><edges><G fillStyle2=\"2\"><Edge edges=\"!0 0|40 0!40 0|40 40!40 40|0 40\"/></G></edges></DOMShape>";
        let doc = parsed(&stage_xml(&art(&plain(0, 1, body))));
        let (nodes, closed, fill) = path_of(&doc.scenes[0].layers[0].keys[0]);
        assert_eq!(fill, "#00ff00");
        assert!(closed);
        assert_eq!(nodes.len(), 4);
    }

    fn edges_of_xml(xml: &str) -> Vec<String> {
        xml.split("edges=\"")
            .skip(1)
            .map(|rest| rest.split('"').next().unwrap_or_default().to_string())
            .collect()
    }

    fn fixture() -> Document {
        Document { sounds: Vec::new(),
            id: "d1".to_string(),
            name: "Round trip".to_string(),
            width: 320,
            height: 240,
            fps: 24,
            background: "#ffffff".to_string(),
            scenes: vec![Scene {
                camera: None,
                id: "s1".to_string(),
                name: "Scene 1".to_string(),
                layers: vec![Layer {
                    attached_to_camera: false,
                    id: "l1".to_string(),
                    name: "Art".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 1.0,
                    blend: Blend::Normal,
                    effects: Vec::new(),
                    masked: false,
                    guide: false, mask_provider: false,
                    length: 6,
                    keys: vec![
                        Keyframe { parent_layer: None, rig_matrix: None, morph: None, sound: None,
                            frame: 0,
                            shapes: vec![Shape::Rect {
                                x: 100.0,
                                y: 50.0,
                                w: 20.0,
                                h: 20.0,
                                fill: "#ff0000".to_string(),
                                stroke: "none".to_string(),
                                width: 0.0,
                                gradient: None,
                            }],
                            transform: Transform::default(),
                            tween: false,
                            easing: Easing::linear(),
                            label: None,
                        },
                        Keyframe { parent_layer: None, rig_matrix: None, morph: None, sound: None,
                            frame: 3,
                            shapes: Vec::new(),
                            transform: Transform::default(),
                            tween: false,
                            easing: Easing::linear(),
                            label: None,
                        },
                    ],
                    folder: false,
                    children: Vec::new(),
                }],
            }],
            symbols: Vec::new().into(),
        }
    }
}

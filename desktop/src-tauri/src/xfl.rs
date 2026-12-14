use std::collections::{HashMap, HashSet};
use std::f64::consts::TAU;

use crate::document::{
    polygon_vertices, shape_gradient, text_block_height, text_block_width, text_lines, Affine,
    CameraTrack, ColorTransform, Document, Easing, Gradient, Keyframe, Layer, LoopMode, Point, Scene, Shape, Symbol, SymbolBlend, SymbolFilter, SymbolFilterKind, SymbolKind,
    Transform, TextAlign,
};
use crate::path::PathNode;

pub const DOM_DOCUMENT: &str = "DOMDocument.xml";
pub const PUBLISH_SETTINGS: &str = "PublishSettings.xml";
pub const METADATA: &str = "META-INF/metadata.xml";
pub const LIBRARY_FOLDER: &str = "LIBRARY/";
pub const KEY_MODE: &str = "9728";

pub struct Contour {
    pub start: Point,
    pub segments: Vec<Segment>,
}

pub struct Segment {
    pub control: Option<Point>,
    pub to: Point,
}

pub struct XflShape {
    pub fill: Option<(String, f64)>,
    pub gradient: Option<Gradient>,
    pub stroke: Option<(String, f64, f64)>,
    pub stroke_style: Option<crate::stroke::StrokeStyle>,
    pub matrix: Option<Affine>,
    pub contours: Vec<Contour>,
}

pub struct XflText {
    pub matrix: Affine,
    pub width: f64,
    pub height: f64,
    pub text: String,
    pub size: f64,
    pub family: String,
    pub color: String,
    pub alpha: f64,
    pub leading: f64,
    pub align: &'static str,
    pub spacing: f64,
}

#[derive(Clone)]
pub struct XflBitmap {
    pub name: String,
    pub href: String,
    pub width: u32,
    pub height: u32,
    pub item_id: String,
}

pub struct XflBitmapInstance {
    pub item: String,
    pub matrix: Affine,
}

#[derive(Clone)]
pub struct XflSymbol {
    pub name: String,
    pub href: String,
    pub kind: &'static str,
    pub item_id: String,
}

pub struct XflInstance {
    pub blend: Option<SymbolBlend>,
    pub color: Option<ColorTransform>,
    pub filters: Vec<SymbolFilter>,
    pub item: String,
    pub kind: &'static str,
    pub label: String,
    pub matrix: Affine,
    pub visible: bool,
    pub first_frame: u32,
    pub looping: &'static str,
}

#[derive(Default)]
pub struct Library {
    sound_names: HashMap<String, String>,
    seen: HashMap<String, usize>,
    items: Vec<XflBitmap>,
    files: Vec<Vec<u8>>,
    symbols: Vec<XflSymbol>,
    placed: HashMap<String, usize>,
}

impl Library {
    fn register(&mut self, source: &str) -> Option<&XflBitmap> {
        if let Some(index) = self.seen.get(source) {
            return self.items.get(*index);
        }
        let kind = crate::media::kind_of_source(source)?;
        let bytes = crate::media::payload(source)?;
        let info = crate::media::inspect(&bytes).ok()?;
        let index = self.items.len();
        let extension = if kind == "jpeg" { "jpg" } else { kind };
        self.items.push(XflBitmap {
            name: format!("Bitmap {}", index + 1),
            href: format!("Bitmap {}.{extension}", index + 1),
            width: info.width,
            height: info.height,
            item_id: item_id(source),
        });
        self.files.push(bytes);
        self.seen.insert(source.to_string(), index);
        self.items.get(index)
    }

    fn clone_items(&self) -> Vec<XflBitmap> {
        self.items.clone()
    }

    fn members(&self) -> Vec<(String, Vec<u8>)> {
        self.items
            .iter()
            .zip(&self.files)
            .map(|(item, bytes)| (format!("{LIBRARY_FOLDER}{}", item.href), bytes.clone()))
            .collect()
    }

    fn plan(&mut self, symbols: &[Symbol]) {
        for symbol in symbols {
            if self.placed.contains_key(&symbol.id) {
                continue;
            }
            let name = self.distinct(&symbol.name);
            let entry = XflSymbol {
                href: format!("{}.xml", member_path(&name)),
                item_id: item_id(&symbol.id),
                kind: symbol_kind_name(symbol.kind),
                name,
            };
            self.placed.insert(symbol.id.clone(), self.symbols.len());
            self.symbols.push(entry);
        }
    }

    fn distinct(&self, name: &str) -> String {
        let clean = name.trim();
        let base = if clean.is_empty() { "Symbol" } else { clean };
        if !self.symbols.iter().any(|item| item.name == base) {
            return base.to_string();
        }
        let mut index = 2;
        loop {
            let candidate = format!("{base} {index}");
            if !self.symbols.iter().any(|item| item.name == candidate) {
                return candidate;
            }
            index += 1;
        }
    }

    fn symbol(&self, id: &str) -> Option<&XflSymbol> {
        self.placed.get(id).map(|index| &self.symbols[*index])
    }

    fn clone_symbols(&self) -> Vec<XflSymbol> {
        self.symbols.clone()
    }
}

fn symbol_kind_name(kind: SymbolKind) -> &'static str {
    match kind {
        SymbolKind::MovieClip => "movieClip",
        SymbolKind::Button => "button",
        SymbolKind::Graphic => "graphic",
    }
}

fn loop_kind_name(looping: LoopMode) -> &'static str {
    match looping {
        LoopMode::Loop => "loop",
        LoopMode::PlayOnce => "play once",
        LoopMode::SingleFrame => "single frame",
    }
}

fn member_path(name: &str) -> String {
    let parts: Vec<String> = name
        .split('/')
        .map(|part| {
            part.chars()
                .map(|ch| match ch {
                    '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
                    ch if (ch as u32) < 0x20 => '_',
                    other => other,
                })
                .collect::<String>()
                .trim()
                .trim_matches('.')
                .chars()
                .take(80)
                .collect::<String>()
        })
        .filter(|part| !part.is_empty())
        .collect();
    if parts.is_empty() {
        return "Symbol".to_string();
    }
    parts.join("/")
}

pub enum Element {
    Shape(XflShape),
    Text(XflText),
    Bitmap(XflBitmapInstance),
    Instance(XflInstance),
    Camera(Affine),
    Group(Vec<Element>),
    RigGroup { matrix: Affine, members: Vec<Element> },
}

pub struct XflFrame {
    pub parent: Option<usize>,
    pub morph: Option<crate::morph::MorphSource>,
    pub sound: Option<crate::sound::SoundCue>,
    pub index: u32,
    pub duration: u32,
    pub tween: bool,
    pub easing: Easing,
    pub label: Option<String>,
    pub elements: Vec<Element>,
}

pub struct XflLayer {
    pub attached_to_camera: bool,
    pub rigging: Option<usize>,
    pub name: String,
    pub color: String,
    pub visible: bool,
    pub locked: bool,
    pub kind: String,
    pub parent: Option<usize>,
    pub frames: Vec<XflFrame>,
}

pub struct XflScene {
    pub name: String,
    pub layers: Vec<XflLayer>,
}

pub struct XflDocument {
    pub sounds: Vec<crate::sound::SoundAsset>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub background: String,
    pub media: Vec<XflBitmap>,
    pub symbols: Vec<XflSymbol>,
    pub scenes: Vec<XflScene>,
}

const PALETTE: [&str; 10] = [
    "#FF0000",
    "#FF6600",
    "#FFCC00",
    "#339900",
    "#00CCCC",
    "#0066FF",
    "#CC66FF",
    "#FF6699",
    "#999999",
    "#000000",
];

pub fn layer_color(index: usize) -> String {
    PALETTE[index % PALETTE.len()].to_string()
}

pub fn num(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_string();
    }
    let rounded = (value * 1000.0).round() / 1000.0;
    if rounded == 0.0 {
        return "0".to_string();
    }
    let mut text = format!("{:.3}", rounded);
    while text.ends_with('0') {
        text.pop();
    }
    if text.ends_with('.') {
        text.pop();
    }
    text
}

pub fn twips(value: f64) -> String {
    num(value * 20.0)
}

pub fn escape(value: &str) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\u{0}'..='\u{08}' | '\u{0b}' | '\u{0c}' | '\u{0e}'..='\u{1f}' => {}
            other => out.push(other),
        }
    }
    out
}

fn hex2(value: u32) -> String {
    format!("{:02x}", value & 0xff)
}

pub fn color_alpha(value: &str) -> (String, f64) {
    let digits = value.trim().strip_prefix('#').unwrap_or(value.trim()).to_ascii_lowercase();
    let valid = digits.chars().all(|ch| ch.is_ascii_hexdigit());
    let nibble = |ch: char| ch.to_digit(16).unwrap_or(0) * 17;
    if valid && (digits.len() == 3 || digits.len() == 4) {
        let chars: Vec<char> = digits.chars().collect();
        let color = format!(
            "#{}{}{}",
            hex2(nibble(chars[0])),
            hex2(nibble(chars[1])),
            hex2(nibble(chars[2]))
        );
        let alpha = chars
            .get(3)
            .map(|ch| nibble(*ch) as f64 / 255.0)
            .unwrap_or(1.0);
        return (color, alpha);
    }
    if valid && (digits.len() == 6 || digits.len() == 8) {
        let color = format!("#{}", &digits[0..6]);
        let alpha = digits
            .get(6..8)
            .map(|pair| u32::from_str_radix(pair, 16).unwrap_or(255) as f64 / 255.0)
            .unwrap_or(1.0);
        return (color, alpha);
    }
    ("#000000".to_string(), 1.0)
}

pub fn solid_present(value: &str) -> bool {
    value.trim().starts_with('#') && !matches!(value.trim()[1..].to_ascii_lowercase().as_str(), "" | "none")
}

pub fn face(family: &str) -> String {
    let mapped = match family.trim().to_ascii_lowercase().as_str() {
        "arial" => "ArialMT",
        "arial black" => "ArialBlack",
        "times new roman" => "TimesNewRomanPSMT",
        "courier new" => "CourierNewPSMT",
        "verdana" => "Verdana",
        "georgia" => "Georgia",
        "trebuchet ms" => "TrebuchetMS",
        "comic sans ms" => "ComicSansMS",
        "impact" => "Impact",
        "tahoma" => "Tahoma",
        _ => return family.trim().to_string(),
    };
    mapped.to_string()
}

pub fn family(face: &str) -> String {
    let mapped = match face.trim().to_ascii_lowercase().as_str() {
        "arialmt" => "Arial",
        "arialblack" => "Arial Black",
        "timesnewromanpsmt" => "Times New Roman",
        "couriernewpsmt" => "Courier New",
        "verdana" => "Verdana",
        "georgia" => "Georgia",
        "trebuchetms" => "Trebuchet MS",
        "comicsansms" => "Comic Sans MS",
        "impact" => "Impact",
        "tahoma" => "Tahoma",
        _ => return face.trim().to_string(),
    };
    mapped.to_string()
}

fn place(transform: &Transform, point: &Point) -> Point {
    let matrix = transform_matrix(transform);
    apply(&matrix, point)
}

fn transform_matrix(transform: &Transform) -> Affine {
    let angle = transform.rotation.to_radians();
    Affine {
        a: transform.scale * angle.cos(),
        b: transform.scale * angle.sin(),
        c: -transform.scale * angle.sin(),
        d: transform.scale * angle.cos(),
        e: transform.x,
        f: transform.y,
    }
}

fn apply(matrix: &Affine, point: &Point) -> Point {
    Point {
        x: matrix.a * point.x + matrix.c * point.y + matrix.e,
        y: matrix.b * point.x + matrix.d * point.y + matrix.f,
    }
}

pub(crate) fn compose(outer: &Affine, inner: &Affine) -> Affine {
    Affine {
        a: outer.a * inner.a + outer.c * inner.b,
        b: outer.b * inner.a + outer.d * inner.b,
        c: outer.a * inner.c + outer.c * inner.d,
        d: outer.b * inner.c + outer.d * inner.d,
        e: outer.a * inner.e + outer.c * inner.f + outer.e,
        f: outer.b * inner.e + outer.d * inner.f + outer.f,
    }
}

fn identity() -> Affine {
    Affine {
        a: 1.0,
        b: 0.0,
        c: 0.0,
        d: 1.0,
        e: 0.0,
        f: 0.0,
    }
}

fn translate(x: f64, y: f64) -> Affine {
    Affine { e: x, f: y, ..identity() }
}

fn scaled(sx: f64, sy: f64) -> Affine {
    Affine { a: sx, d: sy, ..identity() }
}

fn lerp(a: &Point, b: &Point, t: f64) -> Point {
    Point {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
    }
}

fn quadratic_control(start: &Point, one: &Point, two: &Point, end: &Point) -> Point {
    Point {
        x: (3.0 * (one.x + two.x) - start.x - end.x) / 4.0,
        y: (3.0 * (one.y + two.y) - start.y - end.y) / 4.0,
    }
}

fn cubic_drift(a: &Point, one: &Point, two: &Point, b: &Point) -> f64 {
    let x = -a.x + 3.0 * one.x - 3.0 * two.x + b.x;
    let y = -a.y + 3.0 * one.y - 3.0 * two.y + b.y;
    x.hypot(y) * 0.048
}

pub fn cubic_to_quadratics(start: &Point, one: &Point, two: &Point, end: &Point) -> Vec<Segment> {
    let mut segments = Vec::new();
    push_quadratics(start, one, two, end, 0, &mut segments);
    segments
}

fn push_quadratics(
    start: &Point,
    one: &Point,
    two: &Point,
    end: &Point,
    depth: u32,
    out: &mut Vec<Segment>,
) {
    if cubic_drift(start, one, two, end) <= 0.05 || depth == 5 {
        out.push(Segment {
            control: Some(quadratic_control(start, one, two, end)),
            to: end.clone(),
        });
        return;
    }
    let a = lerp(start, one, 0.5);
    let b = lerp(one, two, 0.5);
    let c = lerp(two, end, 0.5);
    let d = lerp(&a, &b, 0.5);
    let e = lerp(&b, &c, 0.5);
    let middle = lerp(&d, &e, 0.5);
    push_quadratics(start, &a, &d, &middle, depth + 1, out);
    push_quadratics(&middle, &e, &c, end, depth + 1, out);
}

pub(crate) fn ellipse_nodes(x: f64, y: f64, w: f64, h: f64) -> Vec<PathNode> {
    let step = TAU / 16.0;
    let k = 4.0 / 3.0 * (step / 4.0).tan();
    (0..16)
        .map(|index| {
            let angle = index as f64 * step;
            let point = Point {
                x: x + w / 2.0 + w / 2.0 * angle.cos(),
                y: y + h / 2.0 + h / 2.0 * angle.sin(),
            };
            let dx = -w / 2.0 * angle.sin() * k;
            let dy = h / 2.0 * angle.cos() * k;
            PathNode {
                handle_in: Some(Point {
                    x: point.x - dx,
                    y: point.y - dy,
                }),
                handle_out: Some(Point {
                    x: point.x + dx,
                    y: point.y + dy,
                }),
                point,
            }
        })
        .collect()
}

fn polyline(points: &[Point]) -> Contour {
    let Some(first) = points.first() else {
        return Contour {
            start: Point { x: 0.0, y: 0.0 },
            segments: Vec::new(),
        };
    };
    Contour {
        start: first.clone(),
        segments: points
            .iter()
            .skip(1)
            .map(|point| Segment {
                control: None,
                to: point.clone(),
            })
            .collect(),
    }
}

fn path_contour(nodes: &[PathNode], closed: bool, matrix: &Affine) -> Contour {
    let placed: Vec<PathNode> = nodes
        .iter()
        .map(|node| PathNode {
            point: apply(matrix, &node.point),
            handle_in: node.handle_in.as_ref().map(|p| apply(matrix, p)),
            handle_out: node.handle_out.as_ref().map(|p| apply(matrix, p)),
        })
        .collect();
    let Some(first) = placed.first() else {
        return Contour {
            start: Point { x: 0.0, y: 0.0 },
            segments: Vec::new(),
        };
    };
    if placed.len() < 2 {
        return Contour {
            start: first.point.clone(),
            segments: Vec::new(),
        };
    }
    let count = if closed { placed.len() } else { placed.len() - 1 };
    let mut segments = Vec::new();
    for index in 0..count {
        let current = &placed[index];
        let next = &placed[(index + 1) % placed.len()];
        let straight = current.handle_out.is_none() && next.handle_in.is_none();
        if straight {
            segments.push(Segment {
                control: None,
                to: next.point.clone(),
            });
            continue;
        }
        let fallback_one = lerp(&current.point, &next.point, 1.0 / 3.0);
        let fallback_two = lerp(&current.point, &next.point, 2.0 / 3.0);
        let one = current.handle_out.as_ref().unwrap_or(&fallback_one);
        let two = next.handle_in.as_ref().unwrap_or(&fallback_two);
        segments.extend(cubic_to_quadratics(&current.point, one, two, &next.point));
    }
    Contour {
        start: first.point.clone(),
        segments,
    }
}

fn straight_contour(points: &[Point]) -> Contour {
    polyline(points)
}

fn shape_contour(shape: &Shape, matrix: &Affine) -> Option<Contour> {
    let contour = match shape {
        Shape::Stroke { points, .. } => straight_contour(
            &points
                .iter()
                .map(|p| apply(matrix, p))
                .collect::<Vec<Point>>(),
        ),
        Shape::Rect { x, y, w, h, .. } => {
            let corners = vec![
                Point { x: *x, y: *y },
                Point {
                    x: x + w,
                    y: *y,
                },
                Point {
                    x: x + w,
                    y: y + h,
                },
                Point {
                    x: *x,
                    y: y + h,
                },
                Point { x: *x, y: *y },
            ]
            .iter()
            .map(|p| apply(matrix, p))
            .collect::<Vec<Point>>();
            straight_contour(&corners)
        }
        Shape::Ellipse { x, y, w, h, .. } => path_contour(&ellipse_nodes(*x, *y, *w, *h), true, matrix),
        Shape::Polygon {
            x, y, w, h, sides, ..
        } => {
            let mut points = polygon_vertices(*x, *y, *w, *h, *sides)
                .iter()
                .map(|p| apply(matrix, p))
                .collect::<Vec<Point>>();
            if points.is_empty() {
                return None;
            }
            points.push(points[0].clone());
            straight_contour(&points)
        }
        Shape::Path { nodes, closed, .. } => path_contour(nodes, *closed, matrix),
        Shape::Text { .. }
        | Shape::Group { .. }
        | Shape::Figure { .. }
        | Shape::Bitmap { .. }
        | Shape::Instance { .. } => return None,
    };
    if contour.segments.is_empty() {
        return None;
    }
    Some(contour)
}

fn ink_of(shape: &Shape, scale: f64, opacity: f64) -> (Option<(String, f64)>, Option<(String, f64, f64)>) {
    let fill_ink = |value: &str| -> Option<(String, f64)> {
        if !solid_present(value) {
            return None;
        }
        let (color, channel) = color_alpha(value);
        Some((color, channel * opacity))
    };
    let stroke_ink = |value: &str, width: &f64| -> Option<(String, f64, f64)> {
        if !solid_present(value) {
            return None;
        }
        let (hex, channel) = color_alpha(value);
        Some((hex, channel * opacity, width.max(0.05) * scale))
    };
    match shape {
        Shape::Stroke { color, width, .. } => (None, stroke_ink(color, width)),
        Shape::Rect {
            fill, stroke, width, ..
        }
        | Shape::Ellipse {
            fill, stroke, width, ..
        }
        | Shape::Polygon {
            fill, stroke, width, ..
        } => (fill_ink(fill), stroke_ink(stroke, width)),
        Shape::Path {
            fill,
            stroke,
            width,
            closed,
            ..
        } => (
            if *closed { fill_ink(fill) } else { None },
            stroke_ink(stroke, width),
        ),
        Shape::Text { color, .. } => (fill_ink(color), None),
        Shape::Group { .. }
        | Shape::Figure { .. }
        | Shape::Bitmap { .. }
        | Shape::Instance { .. } => (None, None),
    }
}

fn frame_elements(key: &Keyframe, transform: &Transform, library: &mut Library) -> Vec<Element> {
    let matrix = transform_matrix(transform);
    let mut out = Vec::new();
    push_elements(&key.shapes, &matrix, transform, &mut out, library);
    out
}

fn absolute_elements(elements: &mut [Element]) {
    for element in elements {
        match element {
            Element::Shape(shape) if shape.matrix.is_none() => shape.matrix = Some(Affine::default()),
            Element::Group(members) | Element::RigGroup { members, .. } => absolute_elements(members),
            _ => {}
        }
    }
}

fn rig_group(matrix: Affine, mut members: Vec<Element>) -> Element {
    absolute_elements(&mut members);
    Element::RigGroup { matrix, members }
}

fn rig_element(element: Element, matrix: Affine) -> Element {
    match element {
        Element::Shape(mut shape) => {
            let previous = shape.matrix.unwrap_or_default();
            if previous == matrix { return Element::Shape(shape); }
            if let Some(inverse) = crate::stroke::inverse(&matrix) {
                let delta = compose(&inverse, &previous);
                let sx = delta.a.hypot(delta.b);
                let sy = delta.c.hypot(delta.d);
                let uniform = (sx - sy).abs() <= 1e-9 * sx.max(sy).max(1.0) &&
                    (delta.a * delta.c + delta.b * delta.d).abs() <= 1e-9 * (sx * sy).max(1.0);
                let normal = shape.stroke_style.as_ref().is_some_and(|style| style.scale_mode == crate::stroke::StrokeScale::Normal);
                let profiled = shape.stroke_style.as_ref().is_some_and(|style| !style.widths.is_empty());
                if shape.stroke.is_none() || uniform || !normal && !profiled {
                    for contour in &mut shape.contours {
                        contour.start = apply(&delta, &contour.start);
                        for segment in &mut contour.segments {
                            segment.to = apply(&delta, &segment.to);
                            segment.control = segment.control.as_ref().map(|point| apply(&delta, point));
                        }
                    }
                    shape.gradient = crate::document::transformed_gradient(&shape.gradient, &delta, 0.0);
                    if normal {
                        if let Some((_, _, width)) = &mut shape.stroke { *width *= sx; }
                    }
                    if let Some(style) = &mut shape.stroke_style {
                        style.matrix = matrix;
                        if delta.a * delta.d - delta.b * delta.c < 0.0 {
                            for marker in &mut style.widths { std::mem::swap(&mut marker.left, &mut marker.right); }
                        }
                    }
                    shape.matrix = Some(matrix);
                    return Element::Shape(shape);
                }
            }
            rig_group(matrix, vec![Element::Shape(shape)])
        }
        Element::Instance(instance) if instance.matrix == matrix => Element::Instance(instance),
        Element::Text(text) if text.matrix == matrix => Element::Text(text),
        Element::Bitmap(bitmap) if bitmap.matrix == matrix => Element::Bitmap(bitmap),
        Element::Group(members) => rig_group(matrix, members),
        other => rig_group(matrix, vec![other]),
    }
}

fn driver_elements(key: &Keyframe, library: &mut Library, driver: bool) -> Vec<Element> {
    let mut elements = frame_elements(key, &key.transform, library);
    if driver && !elements.is_empty() {
        let local = match key.shapes.first() {
            Some(Shape::Instance { matrix, .. }) => matrix.unwrap_or_default(),
            _ => key.rig_matrix.unwrap_or_default(),
        };
        let matrix = compose(&transform_matrix(&key.transform), &local);
        let first = elements.remove(0);
        elements.insert(0, rig_element(first, matrix));
    }
    elements
}

fn push_elements(
    shapes: &[Shape],
    matrix: &Affine,
    transform: &Transform,
    out: &mut Vec<Element>,
    library: &mut Library,
) {
    for shape in shapes {
        match shape {
            Shape::Group { children, .. } => {
                let mut members = Vec::with_capacity(children.len());
                push_elements(children, matrix, transform, &mut members, library);
                if !members.is_empty() {
                    out.push(Element::Group(members));
                }
            }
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
                matrix: local,
            } => {
                let placed = local
                    .as_ref()
                    .map(|inner| compose(&matrix, inner))
                    .unwrap_or_else(|| {
                        let point = place(transform, &Point { x: *x, y: *y });
                        Affine {
                            a: matrix.a,
                            b: matrix.b,
                            c: matrix.c,
                            d: matrix.d,
                            e: point.x,
                            f: point.y,
                        }
                    });
                let (hex, channel) = color_alpha(color);
                out.push(Element::Text(XflText {
                    matrix: placed,
                    width: text_block_width(text, *size, *spacing),
                    height: text_block_height(text_lines(text).len(), *size, *leading),
                    text: text.clone(),
                    size: *size,
                    family: family.clone(),
                    color: hex,
                    alpha: channel * transform.opacity,
                    leading: *leading,
                    align: match align {
                        TextAlign::Left => "left",
                        TextAlign::Center => "center",
                        TextAlign::Right => "right",
                    },
                    spacing: *spacing,
                }));
            }
            Shape::Figure { figure } => {
                let places = crate::rig::places(figure);
                let scale = matrix.a.hypot(matrix.b);
                for (index, bone) in figure.bones.iter().enumerate() {
                    let place = &places[index];
                    if bone.length > 0.0 {
                        let (hex, channel) = color_alpha(&bone.color);
                        out.push(Element::Shape(XflShape {
                            stroke_style: Some(crate::stroke::StrokeStyle::default()),
                            matrix: None,
                            fill: None,
                            gradient: None,
                            stroke: Some((
                                hex,
                                channel * transform.opacity,
                                bone.width.max(0.05) * scale,
                            )),
                            contours: vec![Contour {
                                start: apply(matrix, &place.base),
                                segments: vec![Segment {
                                    control: None,
                                    to: apply(matrix, &place.tip),
                                }],
                            }],
                        }));
                    }
                    let frame = compose(matrix, &crate::rig::bone_matrix(place));
                    push_elements(&bone.art, &frame, transform, out, library);
                }
            }
            Shape::Bitmap {
                x,
                y,
                w,
                h,
                source,
                matrix: local,
            } => {
                let Some(item) = library.register(source) else {
                    continue;
                };
                if item.width == 0 || item.height == 0 {
                    continue;
                }
                let natural = compose(
                    &translate(*x, *y),
                    &scaled(*w / item.width as f64, *h / item.height as f64),
                );
                let placed = local
                    .as_ref()
                    .map_or(natural, |inner| compose(inner, &natural));
                out.push(Element::Bitmap(XflBitmapInstance {
                    item: item.name.clone(),
                    matrix: compose(matrix, &placed),
                }));
            }
            Shape::Instance {
                blend,
                symbol,
                name,
                matrix: local,
                visible,
                first_frame,
                looping,
                color,
                filters,
            } => {
                let Some(item) = library.symbol(symbol) else {
                    continue;
                };
                let placed = local
                    .as_ref()
                    .map_or_else(|| *matrix, |inner| compose(matrix, inner));
                let (item_name, kind, label) = (item.name.clone(), item.kind, name.clone());
                out.push(Element::Instance(XflInstance {
                    blend: *blend,
                    color: color.clone(),
                    filters: filters.clone(),
                    item: item_name,
                    kind,
                    label,
                    matrix: placed,
                    visible: *visible,
                    first_frame: *first_frame,
                    looping: loop_kind_name(*looping),
                }));
            }
            other => {
                let stroke_style = if let Shape::Path { stroke_style, .. } = other { stroke_style.clone() } else { None };
                let stroke_frame = stroke_style.as_ref().map(|style| compose(matrix, &style.matrix));
                let contour_matrix = stroke_style.as_ref().and_then(|style| crate::stroke::inverse(&style.matrix)).unwrap_or(*matrix);
                let Some(contour) = shape_contour(other, &contour_matrix) else {
                    continue;
                };
                let (fill, stroke) = ink_of(other, if stroke_style.is_some() { 1.0 } else { transform.scale }, transform.opacity);
                let mut gradient = if matches!(other, Shape::Path { closed: false, .. }) {
                    None
                } else {
                    shape_gradient(other).map(|gradient| {
                        let mapped = mapped_gradient(gradient, other);
                        let placed = crate::document::transformed_gradient(&Some(mapped), matrix, 0.0).unwrap();
                        tinted(&placed, transform.opacity)
                    })
                };
                if let Some(inv) = stroke_frame.as_ref().and_then(crate::stroke::inverse) {
                    gradient = crate::document::transformed_gradient(&gradient, &inv, 0.0);
                }
                if fill.is_none() && gradient.is_none() && stroke.is_none() {
                    continue;
                }
                let stroke_style = stroke_style.or_else(|| if matches!(other, Shape::Rect { .. }) { None } else { Some(crate::stroke::StrokeStyle::default()) });
                out.push(Element::Shape(XflShape {
                    fill,
                    gradient,
                    stroke,
                    stroke_style,
                    matrix: stroke_frame,
                    contours: vec![contour],
                }));
            }
        }
    }
}

pub fn export_scene(scene: &Scene, library: &mut Library) -> XflScene {
    let mut layers = export_layers(&scene.layers, library);
    if let Some(camera) = &scene.camera {
        for layer in &mut layers {
            layer.parent = layer.parent.map(|index| index + 1);
            layer.rigging = layer.rigging.map(|index| index + 1);
            for frame in &mut layer.frames {
                frame.parent = frame.parent.map(|index| index + 1);
            }
        }
        layers.insert(0, export_camera(camera));
    }
    XflScene {
        name: scene.name.clone(),
        layers,
    }
}

fn export_camera(camera: &CameraTrack) -> XflLayer {
    XflLayer {
        attached_to_camera: false,
        rigging: None,
        name: camera.name.clone(),
        color: "#0099FF".to_string(),
        visible: true,
        locked: false,
        kind: "camera".to_string(),
        parent: None,
        frames: camera.keys.iter().enumerate().map(|(index, key)| {
            let next = camera.keys.get(index + 1);
            XflFrame {
                parent: None,
                morph: None,
                sound: None,
                index: key.frame,
                duration: next.map_or(camera.length, |next| next.frame).saturating_sub(key.frame).max(1),
                tween: key.tween && key.matrix.is_some() && next.is_some_and(|next| next.matrix.is_some()),
                easing: key.easing.clone(),
                label: None,
                elements: key.matrix.map(Element::Camera).into_iter().collect(),
            }
        }).collect(),
    }
}

pub fn export_layers(layers: &[Layer], library: &mut Library) -> Vec<XflLayer> {
    let mut flat: Vec<(&Layer, Option<usize>)> = Vec::new();
    flatten_layers(layers, None, &mut flat);
    let drivers = flat.iter().flat_map(|(layer, _)| layer.keys.iter().filter_map(|key| key.parent_layer.as_deref())).collect::<HashSet<_>>();
    let indices = if drivers.is_empty() { HashMap::new() } else {
        flat.iter().enumerate().map(|(index, (layer, _))| (layer.id.as_str(), index)).collect::<HashMap<_, _>>()
    };
    flat
        .iter()
        .enumerate()
        .map(|(index, (layer, parent))| {
            let mut out = export_layer_with_driver(layer, index, library, drivers.contains(layer.id.as_str()));
            if drivers.contains(layer.id.as_str()) {
                out.rigging = Some(index);
            }
            if !drivers.is_empty() {
                for frame in &mut out.frames {
                    frame.parent = layer.keys.binary_search_by_key(&frame.index, |key| key.frame).ok()
                        .and_then(|index| layer.keys[index].parent_layer.as_deref()).and_then(|id| indices.get(id).copied());
                }
            }
            if layer.guide {
                out.kind = "guide".to_string();
            } else if layer.folder {
                out.kind = "folder".to_string();
            } else if layer.mask_provider || !layer.masked && flat.iter().skip(index + 1)
                .find(|(next, _)| !next.guide)
                .is_some_and(|(next, _)| next.masked && !next.folder)
            {
                out.kind = "mask".to_string();
            }
            let mask_parent = layer.masked.then(|| flat[..index].iter().rposition(|(provider, _)| !provider.masked && !provider.guide)).flatten();
            out.parent = match mask_parent {
                Some(at) => Some(at),
                None => match parent {
                    Some(at) => Some(*at),
                    None if layer.masked && index > 0 => Some(index - 1),
                    None => None,
                },
            };
            out
        })
        .collect()
}

fn flatten_layers<'a>(
    layers: &'a [Layer],
    folder: Option<usize>,
    out: &mut Vec<(&'a Layer, Option<usize>)>,
) {
    for layer in layers {
        let at = out.len();
        out.push((layer, folder));
        if layer.folder {
            flatten_layers(&layer.children, Some(at), out);
        }
    }
}

pub fn export_layer(layer: &Layer, index: usize, library: &mut Library) -> XflLayer {
    export_layer_with_driver(layer, index, library, layer.keys.iter().any(|key| key.rig_matrix.is_some()))
}

fn export_layer_with_driver(layer: &Layer, index: usize, library: &mut Library, driver: bool) -> XflLayer {
    XflLayer {
        attached_to_camera: layer.attached_to_camera,
        rigging: None,
        name: layer.name.clone(),
        color: layer_color(index),
        visible: layer.visible,
        locked: layer.locked,
        kind: "normal".to_string(),
        parent: None,
        frames: export_frames_with_driver(layer, library, driver),
    }
}

pub fn export_frames(layer: &Layer, library: &mut Library) -> Vec<XflFrame> {
    export_frames_with_driver(layer, library, layer.keys.iter().any(|key| key.rig_matrix.is_some()))
}

fn export_frames_with_driver(layer: &Layer, library: &mut Library, driver: bool) -> Vec<XflFrame> {
    let mut frames = Vec::new();
    for (position, key) in layer.keys.iter().enumerate() {
        if position == 0 && key.frame > 0 {
            frames.push(XflFrame {
                parent: None,
                morph: None,
                sound: None,
                index: 0,
                duration: key.frame,
                tween: false,
                easing: Easing::linear(),
                label: None,
                elements: Vec::new(),
            });
        }
        let end = layer
            .keys
            .get(position + 1)
            .map(|next| next.frame)
            .unwrap_or_else(|| layer.length.max(key.frame + 1));
        let elements = driver_elements(key, library, driver);
        frames.push(XflFrame {
            parent: None,
            morph: key.morph.as_ref().map(|morph| {
                let mut source = crate::morph::export_source(morph);
                let next = layer.keys.get(position + 1).unwrap_or(key);
                let next_elements = driver_elements(next, library, driver);
                let inverse_frame = |elements: &[Element]| {
                    let shapes: Vec<_> = elements.iter().filter_map(|element| if let Element::Shape(shape) = element { Some(shape) } else { None }).collect();
                    if shapes.len() == 1 { shapes[0].matrix.as_ref().and_then(crate::stroke::inverse).unwrap_or_default() } else { Affine::default() }
                };
                let a = inverse_frame(&elements);
                let b = inverse_frame(&next_elements);
                for segment in &mut source.segments {
                    segment.start_a = apply(&a,&place(&key.transform, &segment.start_a));
                    segment.start_b = apply(&b,&place(&next.transform, &segment.start_b));
                    for curve in &mut segment.curves {
                        curve.control_a = apply(&a,&place(&key.transform, &curve.control_a));
                        curve.anchor_a = apply(&a,&place(&key.transform, &curve.anchor_a));
                        curve.control_b = apply(&b,&place(&next.transform, &curve.control_b));
                        curve.anchor_b = apply(&b,&place(&next.transform, &curve.anchor_b));
                    }
                }
                for hint in &mut source.hints {
                    hint.start = apply(&a,&place(&key.transform, &hint.start));
                    hint.end = apply(&b,&place(&next.transform, &hint.end));
                }
                source
            }),
            sound: key.sound.clone().and_then(|mut cue| {
                cue.sound = library.sound_names.get(&cue.sound)?.clone();
                Some(cue)
            }),
            index: key.frame,
            duration: end.saturating_sub(key.frame).max(1),
            tween: key.tween && position + 1 < layer.keys.len(),
            easing: key.easing.clone(),
            label: key.label.clone(),
            elements,
        });
    }
    frames
}

pub fn export_package(doc: &Document) -> (String, Vec<(String, Vec<u8>)>) {
    let mut library = Library::default();
    library.sound_names = doc.sounds.iter().map(|sound| (sound.id.clone(), sound.name.clone())).collect();
    library.plan(&doc.symbols);
    let mut symbols = Vec::new();
    for symbol in &doc.symbols {
        let timeline = export_layers(&symbol.layers, &mut library);
        symbols.push(symbol_member(symbol, &timeline, &library));
    }
    let scenes = doc
        .scenes
        .iter()
        .map(|scene| export_scene(scene, &mut library))
        .collect();
    let model = XflDocument {
        sounds: doc.sounds.clone(),
        width: doc.width,
        height: doc.height,
        fps: doc.fps,
        background: doc.background.clone(),
        media: library.clone_items(),
        symbols: library.clone_symbols(),
        scenes,
    };
    let mut members = symbols;
    members.extend(library.members());
    for (index, sound) in doc.sounds.iter().enumerate() {
        if let Some(bytes) = crate::sound::payload(&sound.source) {
            if let Some((_, _, _, pcm)) = crate::sound::wave_data(&bytes) {
                members.push((format!("bin/Sound {}.dat", index + 1), pcm.to_vec()));
            } else {
                members.push((format!("{LIBRARY_FOLDER}Sound {}.{}", index + 1, sound_extension(sound)), bytes));
            }
        }
    }
    (render(&model), members)
}

fn symbol_member(symbol: &Symbol, timeline: &[XflLayer], library: &Library) -> (String, Vec<u8>) {
    let item = library.symbol(&symbol.id).expect("planned symbol");
    let leaf = item.name.rsplit('/').next().unwrap_or(&item.name);
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"no\"?>\n");
    out.push_str(&format!(
        "<DOMSymbolItem xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xmlns=\"http://ns.adobe.com/xfl/2008/\" name=\"{}\" itemID=\"{}\" symbolType=\"{}\" lastModified=\"0\">\n",
        escape(&item.name),
        item.item_id,
        item.kind
    ));
    out.push_str(&format!(
        "  <timeline>\n    <DOMTimeline name=\"{}\" currentFrame=\"0\" layerDepthEnabled=\"true\">\n      <layers>\n",
        escape(leaf)
    ));
    for (index, layer) in timeline.iter().enumerate() {
        out.push_str(&layer_xml(layer, "        ", index == 0));
    }
    out.push_str("      </layers>\n    </DOMTimeline>\n  </timeline>\n</DOMSymbolItem>\n");
    (
        format!("{LIBRARY_FOLDER}{}", item.href),
        out.into_bytes(),
    )
}

pub fn document_xml(doc: &Document) -> String {
    export_package(doc).0
}

pub fn library_members(doc: &Document) -> Vec<(String, Vec<u8>)> {
    export_package(doc).1
}

pub fn render(model: &XflDocument) -> String {
    let (background, _) = color_alpha(&model.background);
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"no\"?>\n");
    out.push_str(&format!(
        "<DOMDocument xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xmlns=\"http://ns.adobe.com/xfl/2008/\" backgroundColor=\"{background}\" width=\"{}\" height=\"{}\" currentTimeline=\"1\" xflVersion=\"2.971\" creatorInfo=\"StickMate\" platform=\"Windows\" versionInfo=\"Saved by StickMate\" majorVersion=\"20\" buildNumber=\"0\" frameRate=\"{:.4}\" nextSceneIdentifier=\"{}\" playOptionsPlayLoop=\"false\" playOptionsPlayPages=\"false\" playOptionsPlayFrameActions=\"false\">\n",
        model.width.max(1),
        model.height.max(1),
        model.fps as f64,
        model.scenes.len() + 1
    ));
    out.push_str(&media_xml(&model.media, &model.sounds));
    if model.symbols.is_empty() {
        out.push_str("     <symbols/>\n");
    } else {
        out.push_str("     <symbols>\n");
        for symbol in &model.symbols {
            out.push_str(&format!(
                "          <Include href=\"{}\" itemIcon=\"1\" loadImmediate=\"false\" itemID=\"{}\" lastModified=\"0\"/>\n",
                escape(&symbol.href),
                symbol.item_id
            ));
        }
        out.push_str("     </symbols>\n");
    }
    out.push_str("     <timelines>\n");
    for scene in &model.scenes {
        out.push_str(&format!(
            "          <DOMTimeline name=\"{}\" currentFrame=\"0\" layerDepthEnabled=\"true\">\n               <layers>\n",
            escape(&scene.name)
        ));
        for (index, layer) in scene.layers.iter().enumerate() {
            out.push_str(&layer_xml(layer, "                    ", index == 0));
        }
        out.push_str("               </layers>\n          </DOMTimeline>\n");
    }
    out.push_str("     </timelines>\n</DOMDocument>\n");
    out
}

fn sound_extension(sound: &crate::sound::SoundAsset) -> &'static str {
    if sound.source.starts_with("data:audio/mpeg;") { "mp3" }
    else if sound.source.starts_with("data:audio/flac;") { "flac" }
    else if sound.source.starts_with("data:audio/ogg;") { "ogg" } else { "wav" }
}

fn media_xml(items: &[XflBitmap], sounds: &[crate::sound::SoundAsset]) -> String {
    if items.is_empty() && sounds.is_empty() {
        return String::new();
    }
    let mut out = String::from("     <media>\n");
    for (index, sound) in sounds.iter().enumerate() {
        let bytes = crate::sound::payload(&sound.source).unwrap_or_default();
        let wave = crate::sound::wave_data(&bytes);
        let bits = wave.as_ref().map(|(_, _, bits, _)| *bits).unwrap_or(16);
        let length = wave.as_ref().map(|(_, _, _, pcm)| pcm.len()).unwrap_or(bytes.len());
        let channels = if sound.channels == 2 { "Stereo" } else { "Mono" };
        let data_href = if wave.is_some() { format!(" soundDataHRef=\"Sound {}.dat\"", index + 1) } else { String::new() };
        let rate = match sound.sample_rate { 5512 => "5".to_string(), 11025 => "11".to_string(), 22050 => "22".to_string(), 44100 => "44".to_string(), rate => (f64::from(rate) / 1000.0).to_string() };
        out.push_str(&format!("          <DOMSoundItem name=\"{}\" itemID=\"{}\" href=\"Sound {}.{}\"{data_href} format=\"{rate}kHz {bits}bit {channels}\" sampleCount=\"{}\" dataLength=\"{length}\"/>\n",
            escape(&sound.name), item_id(&sound.id), index + 1, sound_extension(sound), sound.samples));
    }
    for item in items {
        out.push_str(&format!(
            "          <DOMBitmapItem name=\"{}\" itemID=\"{}\" allowSmoothing=\"true\" originalCompressionType=\"lossless\" quality=\"50\" href=\"{}\" frameRight=\"{}\" frameBottom=\"{}\"/>\n",
            escape(&item.name),
            item.item_id,
            escape(&item.href),
            twips(item.width as f64),
            twips(item.height as f64)
        ));
    }
    out.push_str("     </media>\n");
    out
}

fn item_id(source: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in source.as_bytes() {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:08x}-{:08x}", hash >> 32, hash as u32)
}

fn layer_xml(layer: &XflLayer, indent: &str, current: bool) -> String {
    let mut flags = String::new();
    if !layer.visible {
        flags.push_str(" visible=\"false\"");
    }
    if layer.attached_to_camera {
        flags.push_str(" attachedToCamera=\"true\"");
    }
    if layer.locked {
        flags.push_str(" locked=\"true\"");
    }
    if layer.kind != "normal" {
        flags.push_str(&format!(" layerType=\"{}\"", escape(&layer.kind)));
    }
    if let Some(parent) = layer.parent {
        flags.push_str(&format!(" parentLayerIndex=\"{parent}\""));
    }
    if let Some(rigging) = layer.rigging {
        flags.push_str(&format!(" layerRiggingIndex=\"{rigging}\""));
    }
    if current {
        flags.push_str(" current=\"true\" isSelected=\"true\"");
    }
    let body = if layer.frames.is_empty() {
        format!(
            "{indent}     <frames>\n{indent}          <DOMFrame index=\"0\" duration=\"1\" keyMode=\"{KEY_MODE}\">\n{indent}               <elements/>\n{indent}          </DOMFrame>\n{indent}     </frames>\n"
        )
    } else {
        let mut inner = format!("{indent}     <frames>\n");
        for frame in &layer.frames {
            inner.push_str(&frame_xml(frame, &format!("{indent}          ")));
        }
        inner.push_str(&format!("{indent}     </frames>\n"));
        inner
    };
    format!(
        "{indent}<DOMLayer name=\"{}\" color=\"{}\" autoNamed=\"false\"{}>\n{body}{indent}</DOMLayer>\n",
        escape(&layer.name),
        layer.color,
        flags
    )
}

fn write_elements(out: &mut String, container: &str, elements: &[Element], indent: &str) {
    if elements.is_empty() {
        out.push_str(&format!("{indent}<{container}/>\n"));
        return;
    }
    out.push_str(&format!("{indent}<{container}>\n"));
    let child_indent = format!("{indent}     ");
    for element in elements {
        match element {
            Element::Shape(shape) => out.push_str(&shape_xml(shape, &child_indent)),
            Element::Text(text) => out.push_str(&text_xml(text, &child_indent)),
            Element::Bitmap(instance) => out.push_str(&bitmap_xml(instance, &child_indent)),
            Element::Instance(instance) => out.push_str(&instance_xml(instance, &child_indent)),
            Element::Camera(m) => {
                out.push_str(&format!(
                    "{child_indent}<DOMSymbolInstance libraryItemName=\"__Camera__\" name=\"___camera___instance\" centerPoint3DX=\"{}\" centerPoint3DY=\"{}\" isVisible=\"false\">\n{child_indent}     <matrix><Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/></matrix>\n{child_indent}     <transformationPoint><Point/></transformationPoint>\n{child_indent}</DOMSymbolInstance>\n",
                    m.e, m.f, m.a, m.b, m.c, m.d, m.e, m.f
                ));
            }
            Element::Group(members) => {
                out.push_str(&format!("{child_indent}<DOMGroup>\n"));
                write_elements(out, "members", members, &format!("{child_indent}     "));
                out.push_str(&format!("{child_indent}</DOMGroup>\n"));
            }
            Element::RigGroup { matrix: m, members } => {
                out.push_str(&format!("{child_indent}<DOMGroup>\n{child_indent}     <matrix><Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/></matrix>\n", m.a, m.b, m.c, m.d, m.e, m.f));
                write_elements(out, "members", members, &format!("{child_indent}     "));
                out.push_str(&format!("{child_indent}</DOMGroup>\n"));
            }
        }
    }
    out.push_str(&format!("{indent}</{container}>\n"));
}

fn frame_xml(frame: &XflFrame, indent: &str) -> String {
    let parent = frame.parent.map(|index| format!(" parentLayerIndex=\"{index}\"")).unwrap_or_default();
    let (sound_flags, envelope) = frame.sound.as_ref().map(|cue| {
        let sync = match cue.sync { crate::sound::SoundSync::Event => "event", crate::sound::SoundSync::Start => "start", crate::sound::SoundSync::Stop => "stop", crate::sound::SoundSync::Stream => "stream" };
        let mut flags = format!(" soundName=\"{}\" soundSync=\"{sync}\" soundLoop=\"{}\" soundLoopMode=\"{}\" inPoint44=\"{}\" soundEffect=\"{}\"", escape(&cue.sound), cue.loops, if cue.looping { "loop" } else { "repeat" }, cue.in_point, escape(&cue.effect));
        if let Some(out) = cue.out_point { flags.push_str(&format!(" outPoint44=\"{out}\"")); }
        let mut envelope = String::new();
        if !cue.envelope.is_empty() {
            envelope.push_str(&format!("{indent}     <SoundEnvelope>\n"));
            for point in &cue.envelope {
                envelope.push_str(&format!("{indent}          <SoundEnvelopePoint mark44=\"{}\" level0=\"{}\" level1=\"{}\"/>\n", point.mark, point.left, point.right));
            }
            envelope.push_str(&format!("{indent}     </SoundEnvelope>\n"));
        }
        (flags, envelope)
    }).unwrap_or_default();
    let mut elements = String::new();
    write_elements(&mut elements, "elements", &frame.elements, &format!("{indent}     "));
    let label = match &frame.label {
        Some(name) => format!(" name=\"{}\" labelType=\"name\"", escape(name)),
        None => String::new(),
    };
    let (mode, tween) = if frame.tween {
        let shape = frame.elements.iter().all(|element| matches!(element, Element::Shape(_)));
        let (mode, kind) = if shape { ("17922", "shape") } else { ("22017", "motion") };
        (mode, format!(" tweenType=\"{kind}\" hasCustomEase=\"{}\" useSingleEaseCurve=\"true\"", frame.easing.method.is_none()))
    } else {
        (KEY_MODE, String::new())
    };
    let easing = if frame.tween {
        let ease = &frame.easing;
        if !ease.points.is_empty() {
            let mut xml = format!("{indent}     <tweens><CustomEase target=\"all\">");
            for point in &ease.points {
                xml.push_str(&format!("<Point x=\"{}\" y=\"{}\"/>", point.x, point.y));
            }
            xml.push_str("</CustomEase></tweens>\n");
            xml
        } else if let Some(method) = ease.method {
            format!("{indent}     <tweens><Ease target=\"all\" method=\"{}\"/></tweens>\n", method.name())
        } else {
            format!(
                "{indent}     <tweens><CustomEase target=\"all\"><Point x=\"0\" y=\"0\"/><Point x=\"{}\" y=\"{}\"/><Point x=\"{}\" y=\"{}\"/><Point x=\"1\" y=\"1\"/></CustomEase></tweens>\n",
                ease.x1, ease.y1, ease.x2, ease.y2
            )
        }
    } else {
        String::new()
    };
    let morph = frame.morph.as_ref().filter(|_| frame.tween).map(|source| morph_xml(source, &format!("{indent}     "))).unwrap_or_default();
    format!(
        "{indent}<DOMFrame index=\"{}\" duration=\"{}\" keyMode=\"{mode}\"{parent}{tween}{sound_flags}{label}>\n{envelope}{easing}{morph}{elements}{indent}</DOMFrame>\n",
        frame.index,
        frame.duration.max(1)
    )
}

fn morph_xml(source: &crate::morph::MorphSource, indent: &str) -> String {
    let point = |p: &Point| format!("{}, {}", p.x * 20.0 / 256.0, p.y * 20.0 / 256.0);
    let mut out = format!("{indent}<MorphShape mappingType=\"{}\" acceleration=\"{}\"><morphSegments>\n", escape(&source.mapping), source.acceleration);
    for segment in &source.segments {
        out.push_str(&format!("{indent}<MorphSegment startPointA=\"{}\" startPointB=\"{}\" strokeIndex1=\"{}\" strokeIndex2=\"{}\" fillIndex1=\"{}\" fillIndex2=\"{}\">\n", point(&segment.start_a), point(&segment.start_b), segment.strokes[0], segment.strokes[1], segment.fills[0], segment.fills[1]));
        for curve in &segment.curves {
            out.push_str(&format!("{indent}<MorphCurves controlPointA=\"{}\" controlPointB=\"{}\" anchorPointA=\"{}\" anchorPointB=\"{}\" isLine=\"{}\"/>\n", point(&curve.control_a), point(&curve.control_b), point(&curve.anchor_a), point(&curve.anchor_b), curve.line));
        }
        out.push_str(&format!("{indent}</MorphSegment>\n"));
    }
    out.push_str(&format!("{indent}</morphSegments><morphHintsList>\n"));
    for hint in &source.hints {
        out.push_str(&format!("{indent}<MorphHint startPoint=\"{}\" endPoint=\"{}\" key=\"{}\"/>\n", point(&hint.start), point(&hint.end), hint.key));
    }
    out.push_str(&format!("{indent}</morphHintsList></MorphShape>\n"));
    out
}

fn shape_xml(shape: &XflShape, indent: &str) -> String {
    let mut out = format!("{indent}<DOMShape>\n");
    if let Some(m) = shape.matrix {
        out.push_str(&format!("{indent}     <matrix><Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/></matrix>\n",m.a,m.b,m.c,m.d,m.e,m.f));
    }
    let fill = match (&shape.gradient, &shape.fill) {
        (Some(gradient), _) => Some(gradient_fill(gradient)),
        (None, Some((color, alpha))) => Some(format!(
            "<SolidColor color=\"{color}\"{} />",
            alpha_attr(*alpha)
        )),
        (None, None) => None,
    };
    if let Some(fill) = &fill {
        out.push_str(&format!(
            "{indent}     <fills>\n{indent}          <FillStyle index=\"1\">\n{indent}               {fill}\n{indent}          </FillStyle>\n{indent}     </fills>\n"
        ));
    }
    if let Some((color, alpha, width)) = &shape.stroke {
        let style = shape.stroke_style.clone().unwrap_or(crate::stroke::StrokeStyle { cap: crate::stroke::StrokeCap::Butt, join: crate::stroke::StrokeJoin::Miter, ..Default::default() });
        let cap = match style.cap { crate::stroke::StrokeCap::Round => "round", crate::stroke::StrokeCap::Butt => "none", crate::stroke::StrokeCap::Square => "square" };
        let join = match style.join { crate::stroke::StrokeJoin::Round => "round", crate::stroke::StrokeJoin::Miter => "miter", crate::stroke::StrokeJoin::Bevel => "bevel" };
        let scale = match style.scale_mode { crate::stroke::StrokeScale::Normal => "normal", crate::stroke::StrokeScale::None => "none" };
        let markers = if style.widths.is_empty() { String::new() } else {
            format!("<VariablePointWidth>{}</VariablePointWidth>",style.widths.iter().map(|m| format!("<WidthMarker position=\"{}\" left=\"{}\" right=\"{}\"{}/>",m.position,m.left,m.right,if m.corner { " type=\"corner\"" } else { "" })).collect::<String>())
        };
        out.push_str(&format!(
            "{indent}     <strokes>\n{indent}          <StrokeStyle index=\"1\">\n{indent}               <SolidStroke scaleMode=\"{scale}\" caps=\"{cap}\" joints=\"{join}\" miterLimit=\"{}\" weight=\"{}\">\n{indent}                    <fill><SolidColor color=\"{}\"{} /></fill>{markers}\n{indent}               </SolidStroke>\n{indent}          </StrokeStyle>\n{indent}     </strokes>\n",
            style.miter_limit,
            width,
            color,
            alpha_attr(*alpha)
        ));
    }
    let mut styles = String::new();
    if fill.is_some() {
        styles.push_str("fillStyle1=\"1\" ");
    }
    if shape.stroke.is_some() {
        styles.push_str("strokeStyle=\"1\" ");
    }
    out.push_str(&format!("{indent}     <edges>\n"));
    for contour in &shape.contours {
        out.push_str(&format!(
            "{indent}          <Edge {styles}edges=\"{}\"/>\n",
            edge_string(contour)
        ));
    }
    out.push_str(&format!("{indent}     </edges>\n{indent}</DOMShape>\n"));
    out
}

pub(crate) fn mapped_gradient(gradient: &Gradient, shape: &Shape) -> Gradient {
    if gradient.space().is_some() { return gradient.clone(); }
    let mut bounds = crate::document::shape_bounds(shape);
    if let Shape::Path { nodes, .. } = shape {
        let points: Vec<_> = nodes.iter().flat_map(|node| std::iter::once(node.point).chain(node.handle_in).chain(node.handle_out)).collect();
        bounds.x = points.iter().map(|p| p.x).fold(f64::INFINITY, f64::min);
        bounds.y = points.iter().map(|p| p.y).fold(f64::INFINITY, f64::min);
        bounds.w = points.iter().map(|p| p.x).fold(f64::NEG_INFINITY, f64::max) - bounds.x;
        bounds.h = points.iter().map(|p| p.y).fold(f64::NEG_INFINITY, f64::max) - bounds.y;
    }
    let (a, b) = match gradient {
        Gradient::Linear { angle, .. } => {
            let angle = angle.to_radians();
            let half = ((angle.cos().abs() * bounds.w + angle.sin().abs() * bounds.h) / 2.0).max(0.001);
            (angle.cos() * half, angle.sin() * half)
        }
        Gradient::Radial { .. } => ((bounds.w / 2.0).hypot(bounds.h / 2.0).max(0.001), 0.0),
    };
    let space = Some(crate::document::GradientSpace { matrix: Affine { a, b, c: -b, d: a, e: bounds.x + bounds.w / 2.0, f: bounds.y + bounds.h / 2.0 }, spread: crate::document::GradientSpread::Pad, focal: 0.0 });
    match gradient {
        Gradient::Linear { angle, stops, .. } => Gradient::Linear { angle: *angle, stops: stops.clone(), space },
        Gradient::Radial { stops, .. } => Gradient::Radial { stops: stops.clone(), space },
    }
}

fn gradient_fill(gradient: &Gradient) -> String {
    if let Some(space) = gradient.space() {
        let m = space.matrix;
        let kind = if matches!(gradient, Gradient::Linear { .. }) { "LinearGradient" } else { "RadialGradient" };
        let spread = match space.spread { crate::document::GradientSpread::Pad => "pad", crate::document::GradientSpread::Repeat => "repeat", crate::document::GradientSpread::Reflect => "reflect" };
        let focal = if matches!(gradient, Gradient::Radial { .. }) { format!(" focalPointRatio=\"{}\"", space.focal) } else { String::new() };
        let mut xml = format!("<{kind} spreadMethod=\"{spread}\"{focal}><matrix><Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/></matrix>", m.a / 819.2, m.b / 819.2, m.c / 819.2, m.d / 819.2, m.e, m.f);
        for stop in gradient.stops() {
            let (color, alpha) = color_alpha(&stop.color);
            xml.push_str(&format!("<GradientEntry color=\"{}\" alpha=\"{alpha}\" ratio=\"{}\"/>", escape(&color), stop.offset));
        }
        xml.push_str(&format!("</{kind}>"));
        return xml;
    }
    let stops = gradient
        .stops()
        .iter()
        .map(|stop| {
            format!(
                "<GradientStop position=\"{}\" ratio=\"{}\" />",
                stop_position(&stop.color),
                (stop.offset.clamp(0.0, 1.0) * 255.0).round() as u32
            )
        })
        .collect::<Vec<String>>()
        .join("");
    match gradient {
        Gradient::Linear { angle, .. } => format!(
            "<LinearGradientFill focus=\"0\" angle=\"{}\"><Gradient interpolation=\"linear\" type=\"linear\" focus=\"0\">{stops}</Gradient></LinearGradientFill>",
            gradient_angle(*angle)
        ),
        Gradient::Radial { .. } => format!(
            "<RadialGradientFill focus=\"0\"><Gradient interpolation=\"linear\" type=\"radial\" focus=\"0\">{stops}</Gradient></RadialGradientFill>"
        ),
    }
}

fn gradient_angle(degrees: f64) -> i64 {
    (-degrees).to_radians().mul_add(65536.0, 0.0).round() as i64
}

fn tinted(gradient: &Gradient, opacity: f64) -> Gradient {
    if opacity >= 0.999 {
        return gradient.clone();
    }
    let mut tinted = gradient.clone();
    let stops = match &mut tinted {
        Gradient::Linear { stops, .. } | Gradient::Radial { stops, .. } => stops,
    };
    for stop in stops.iter_mut() {
        let (hex, channel) = color_alpha(&stop.color);
        stop.color = format!("{hex}{}", hex2((channel * opacity * 255.0).round() as u32));
    }
    tinted
}

fn stop_position(color: &str) -> String {
    let (hex, channel) = color_alpha(color);
    if channel >= 0.999 {
        return hex;
    }
    format!("{hex}{}", hex2((channel * 255.0).round() as u32))
}

fn alpha_attr(alpha: f64) -> String {
    if alpha >= 0.999 {
        String::new()
    } else {
        format!(" alpha=\"{}\"", num(alpha.clamp(0.0, 1.0)))
    }
}

fn text_xml(text: &XflText, indent: &str) -> String {
    format!(
        "{indent}<DOMStaticText width=\"{}\" height=\"{}\" autoExpand=\"true\" isSelectable=\"false\">\n{indent}     <matrix>\n{indent}          <Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/>\n{indent}     </matrix>\n{indent}     <textRuns>\n{indent}          <DOMTextRun>\n{indent}               <characters>{}</characters>\n{indent}               <textAttrs>\n{indent}                    <DOMTextAttrs aliasText=\"false\" lineHeight=\"{}\" size=\"{}\" face=\"{}\" fillColor=\"{}\" textAlign=\"{}\" letterSpacing=\"{}\"{} />\n{indent}               </textAttrs>\n{indent}          </DOMTextRun>\n{indent}     </textRuns>\n{indent}</DOMStaticText>\n",
        num(text.width.max(1.0)),
        num(text.height.max(1.0)),
        num(text.matrix.a),
        num(text.matrix.b),
        num(text.matrix.c),
        num(text.matrix.d),
        num(text.matrix.e),
        num(text.matrix.f),
        escape(&text.text).replace('\n', "&#xd;"),
        num((text.size * text.leading).max(text.size)),
        num(text.size),
        escape(&face(&text.family)),
        text.color,
        text.align,
        num(text.spacing),
        alpha_attr(text.alpha),
    )
}

fn bitmap_xml(instance: &XflBitmapInstance, indent: &str) -> String {
    format!(
        "{indent}<DOMBitmapInstance libraryItemName=\"{}\">\n{indent}     <matrix>\n{indent}          <Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/>\n{indent}     </matrix>\n{indent}</DOMBitmapInstance>\n",
        escape(&instance.item),
        num(instance.matrix.a),
        num(instance.matrix.b),
        num(instance.matrix.c),
        num(instance.matrix.d),
        num(instance.matrix.e),
        num(instance.matrix.f),
    )
}

fn instance_xml(instance: &XflInstance, indent: &str) -> String {
    let mut flags = format!(
        " libraryItemName=\"{}\" symbolType=\"{}\"",
        escape(&instance.item),
        instance.kind
    );
    if !instance.label.is_empty() {
        flags.push_str(&format!(" name=\"{}\"", escape(&instance.label)));
    }
    if !instance.visible {
        flags.push_str(" isVisible=\"false\"");
    }
    if let Some(blend) = instance.blend {
        flags.push_str(&format!(" blendMode=\"{}\"", blend.name()));
    }
    if instance.first_frame > 0 {
        flags.push_str(&format!(" firstFrame=\"{}\"", instance.first_frame));
    }
    flags.push_str(&format!(" loop=\"{}\"", instance.looping));
    let color = instance.color.as_ref().map_or(String::new(), |color| format!(
        "{indent}     <color><Color redMultiplier=\"{}\" greenMultiplier=\"{}\" blueMultiplier=\"{}\" alphaMultiplier=\"{}\" redOffset=\"{}\" greenOffset=\"{}\" blueOffset=\"{}\" alphaOffset=\"{}\"/></color>\n",
        color.mult[0], color.mult[1], color.mult[2], color.mult[3],
        color.offset[0], color.offset[1], color.offset[2], color.offset[3]
    ));
    let filters = symbol_filters_xml(&instance.filters, indent);
    format!(
        "{indent}<DOMSymbolInstance{flags}>\n{indent}     <matrix>\n{indent}          <Matrix a=\"{}\" b=\"{}\" c=\"{}\" d=\"{}\" tx=\"{}\" ty=\"{}\"/>\n{indent}     </matrix>\n{color}{filters}{indent}</DOMSymbolInstance>\n",
        num(instance.matrix.a),
        num(instance.matrix.b),
        num(instance.matrix.c),
        num(instance.matrix.d),
        num(instance.matrix.e),
        num(instance.matrix.f),
    )
}

fn symbol_filters_xml(filters: &[SymbolFilter], indent: &str) -> String {
    if filters.is_empty() { return String::new(); }
    let mut out = format!("{indent}     <filters>\n");
    for filter in filters {
        let tag = match filter.kind {
            SymbolFilterKind::Blur => "BlurFilter",
            SymbolFilterKind::Glow => "GlowFilter",
            SymbolFilterKind::DropShadow => "DropShadowFilter",
        };
        let mut attributes = format!("blurX=\"{}\" blurY=\"{}\" quality=\"{}\" isEnabled=\"{}\"", filter.blur_x, filter.blur_y, filter.quality, filter.enabled);
        if filter.kind != SymbolFilterKind::Blur {
            let (color, alpha) = color_alpha(&filter.color);
            attributes.push_str(&format!(" color=\"{}\" alpha=\"{}\" strength=\"{}\" inner=\"{}\" knockout=\"{}\"", escape(&color), alpha * filter.alpha, filter.strength, filter.inner, filter.knockout));
        }
        if filter.kind == SymbolFilterKind::DropShadow {
            attributes.push_str(&format!(" angle=\"{}\" distance=\"{}\" hideObject=\"{}\"", filter.angle, filter.distance, filter.hide_object));
        }
        out.push_str(&format!("{indent}          <{tag} {attributes}/>\n"));
    }
    out.push_str(&format!("{indent}     </filters>\n"));
    out
}

fn edge_string(contour: &Contour) -> String {
    let mut out = String::new();
    let mut current = contour.start.clone();
    for segment in &contour.segments {
        out.push('!');
        out.push_str(&twips(current.x));
        out.push(' ');
        out.push_str(&twips(current.y));
        match &segment.control {
            Some(control) => {
                out.push('[');
                out.push_str(&twips(control.x));
                out.push(' ');
                out.push_str(&twips(control.y));
                out.push(' ');
            }
            None => out.push('|'),
        }
        out.push_str(&twips(segment.to.x));
        out.push(' ');
        out.push_str(&twips(segment.to.y));
        current = segment.to.clone();
    }
    out
}

pub fn publish_settings(name: &str) -> String {
    format!(
        "<flash_profiles>\n<flash_profile version=\"1.0\" name=\"Default\" current=\"true\">\n  <PublishFormatProperties enabled=\"true\">\n    <defaultNames>1</defaultNames>\n    <flash>1</flash>\n    <projectorWin>0</projectorWin>\n    <projectorMac>0</projectorMac>\n    <html>0</html>\n    <gif>0</gif>\n    <jpeg>0</jpeg>\n    <png>0</png>\n    <swc>0</swc>\n    <oam>0</oam>\n    <flashDefaultName>1</flashDefaultName>\n    <projectorWinDefaultName>1</projectorWinDefaultName>\n    <projectorMacDefaultName>1</projectorMacDefaultName>\n    <htmlDefaultName>1</htmlDefaultName>\n    <gifDefaultName>1</gifDefaultName>\n    <jpegDefaultName>1</jpegDefaultName>\n    <pngDefaultName>1</pngDefaultName>\n    <swcDefaultName>1</swcDefaultName>\n    <oamDefaultName>1</oamDefaultName>\n    <flashFileName>{name}.swf</flashFileName>\n    <htmlFileName>{name}.html</htmlFileName>\n  </PublishFormatProperties>\n</flash_profile>\n</flash_profiles>\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{Easing, Keyframe, Transform};
    use crate::media::png;

    fn key(frame: u32, shapes: Vec<Shape>) -> Keyframe {
        Keyframe { parent_layer: None, rig_matrix: None, morph: None, sound: None,
            frame,
            shapes,
            transform: Transform::default(),
            tween: false,
            easing: Easing::linear(),
            label: None,
        }
    }

    fn layer(keys: Vec<Keyframe>, length: u32) -> Layer {
        Layer {
            attached_to_camera: false,
            id: "l1".to_string(),
            name: "Art".to_string(),
            visible: true,
            locked: false,
            opacity: 1.0,
            blend: crate::document::Blend::Normal,
            effects: Vec::new(),
            masked: false,
            guide: false, mask_provider: false,
            length,
            keys,
            folder: false,
            children: Vec::new(),
        }
    }

    fn rect(x: f64, y: f64, w: f64, h: f64) -> Shape {
        Shape::Rect {
            x,
            y,
            w,
            h,
            fill: "#ff0000".to_string(),
            stroke: "none".to_string(),
            width: 0.0,
            gradient: None,
        }
    }

    fn image(x: f64, y: f64, w: f64, h: f64, source: &str) -> Shape {
        Shape::Bitmap {
            x,
            y,
            w,
            h,
            source: source.to_string(),
            matrix: None,
        }
    }

    fn book(shapes: Vec<Shape>) -> Document {
        Document { sounds: Vec::new(),
            id: "d1".to_string(),
            name: "Book".to_string(),
            width: 640,
            height: 360,
            fps: 24,
            background: "#ffffff".to_string(),
            scenes: vec![Scene {
                camera: None,
                id: "s1".to_string(),
                name: "Scene 1".to_string(),
                layers: vec![layer(vec![key(0, shapes)], 1)],
            }],
            symbols: Vec::new().into(),
        }
    }

    fn bits() -> Library {
        Library::default()
    }

    #[test]
    fn numbers_drop_trailing_zeros() {
        assert_eq!(num(1.0), "1");
        assert_eq!(num(-0.0004), "0");
        assert_eq!(num(12.5), "12.5");
        assert_eq!(twips(197.4), "3948");
        assert_eq!(twips(0.025), "0.5");
    }

    #[test]
    fn colours_normalise_to_hex_and_alpha() {
        assert_eq!(color_alpha("#f00"), ("#ff0000".to_string(), 1.0));
        let (color, alpha) = color_alpha("#ff000080");
        assert_eq!(color, "#ff0000");
        assert!((alpha - 0.502).abs() < 0.001);
        assert_eq!(color_alpha("nope"), ("#000000".to_string(), 1.0));
        assert!(solid_present("#fff"));
        assert!(!solid_present("none"));
        assert!(!solid_present(""));
    }

    #[test]
    fn markup_escapes_text() {
        assert_eq!(escape("a<b>&\"'"), "a&lt;b&gt;&amp;&quot;&apos;");
    }

    #[test]
    fn fonts_use_the_postscript_names_animate_expects() {
        assert_eq!(face("Arial"), "ArialMT");
        assert_eq!(face("Times New Roman"), "TimesNewRomanPSMT");
        assert_eq!(face("Helvetica Neue"), "Helvetica Neue");
        assert_eq!(family("ArialMT"), "Arial");
        assert_eq!(family("TimesNewRomanPSMT"), "Times New Roman");
        assert_eq!(family("HelveticaNeue"), "HelveticaNeue");
    }

    #[test]
    fn quadratics_track_the_cubic() {
        let start = Point { x: 0.0, y: 0.0 };
        let one = Point { x: 0.0, y: 60.0 };
        let two = Point { x: 60.0, y: 60.0 };
        let end = Point { x: 60.0, y: 0.0 };
        let segments = cubic_to_quadratics(&start, &one, &two, &end);
        assert!(segments.len() > 2);
        assert_eq!(segments.last().unwrap().to, end);
        let mut worst: f64 = 0.0;
        for step in 0..=40 {
            let t = step as f64 / 40.0;
            let want = cubic_point(&start, &one, &two, &end, t);
            let got = quadratic_at(&start, &segments, t);
            worst = worst.max((want.x - got.x).hypot(want.y - got.y));
        }
        assert!(worst < 0.06, "max deviation {worst}");
    }

    fn cubic_point(a: &Point, one: &Point, two: &Point, b: &Point, t: f64) -> Point {
        let u = 1.0 - t;
        Point {
            x: u * u * u * a.x + 3.0 * u * u * t * one.x + 3.0 * u * t * t * two.x + t * t * t * b.x,
            y: u * u * u * a.y + 3.0 * u * u * t * one.y + 3.0 * u * t * t * two.y + t * t * t * b.y,
        }
    }

    fn quadratic_at(start: &Point, segments: &[Segment], t: f64) -> Point {
        let count = segments.len() as f64;
        let index = ((t * count).floor() as usize).min(segments.len() - 1);
        let local = t * count - index as f64;
        let from = if index == 0 {
            start.clone()
        } else {
            segments[index - 1].to.clone()
        };
        let segment = &segments[index];
        let control = segment.control.clone().unwrap();
        let u = 1.0 - local;
        Point {
            x: u * u * from.x + 2.0 * u * local * control.x + local * local * segment.to.x,
            y: u * u * from.y + 2.0 * u * local * control.y + local * local * segment.to.y,
        }
    }

    #[test]
    fn frames_cover_the_whole_layer() {
        let held = layer(vec![key(0, vec![rect(0.0, 0.0, 2.0, 2.0)]), key(5, Vec::new())], 8);
        let frames = export_frames(&held, &mut bits());
        assert_eq!(frames.len(), 2);
        assert_eq!((frames[0].index, frames[0].duration), (0, 5));
        assert_eq!((frames[1].index, frames[1].duration), (5, 3));

        let late = layer(vec![key(3, Vec::new())], 4);
        let frames = export_frames(&late, &mut bits());
        assert_eq!(frames.len(), 2);
        assert_eq!((frames[0].index, frames[0].duration), (0, 3));
        assert!(frames[0].elements.is_empty());
    }

    #[test]
    fn frame_labels_are_written_and_read_back() {
        let mut start = key(0, vec![rect(0.0, 0.0, 2.0, 2.0)]);
        start.label = Some("wind up".to_string());
        let mut hit = key(4, vec![rect(1.0, 1.0, 2.0, 2.0)]);
        hit.label = Some("hit & run".to_string());
        let held = layer(vec![start, hit, key(8, Vec::new())], 10);
        let mut doc = book(Vec::new());
        doc.scenes[0].layers = vec![held];
        let xml = document_xml(&doc);
        assert_eq!(xml.matches("labelType=\"name\"").count(), 2);
        assert!(xml.contains("name=\"wind up\" labelType=\"name\""));
        assert!(xml.contains("name=\"hit &amp; run\" labelType=\"name\""));
        let import = crate::xfl_read::parse(&xml, "Book", &[]).expect("parse");
        let imported = &import.doc.scenes[0].layers[0];
        let labels = imported
            .keys
            .iter()
            .map(|key| key.label.clone())
            .collect::<Vec<_>>();
        assert_eq!(
            labels,
            vec![
                Some("wind up".to_string()),
                Some("hit & run".to_string()),
                None
            ]
        );
        assert!(import.notes.is_empty());
    }

    #[test]
    fn rect_edges_use_twentieths_of_a_pixel() {
        let held = layer(vec![key(0, vec![rect(0.0, 0.0, 2.0, 2.0)])], 1);
        let xml = render(&XflDocument { sounds: Vec::new(),
            width: 640,
            height: 360,
            fps: 24,
            background: "#ffffff".to_string(),
            media: Vec::new(),
            symbols: Vec::new(),
            scenes: vec![XflScene {
                name: "Scene 1".to_string(),
                layers: vec![export_layer(&held, 0, &mut bits())],
            }],
        });
        assert!(
            xml.contains("<Edge fillStyle1=\"1\" edges=\"!0 0|40 0!40 0|40 40!40 40|0 40!0 40|0 0\"/>"),
            "{xml}"
        );
        assert!(xml.contains("<SolidColor color=\"#ff0000\" />"));
        assert!(xml.contains("frameRate=\"24.0000\""));
        assert!(xml.contains("xflVersion=\"2.971\""));
        assert!(xml.contains("backgroundColor=\"#ffffff\""));
    }

    #[test]
    fn transform_is_baked_into_edges() {
        let moved = Transform {
            x: 10.0,
            y: 0.0,
            rotation: 0.0,
            scale: 2.0,
            opacity: 1.0,
        };
        let contour = shape_contour(&rect(0.0, 0.0, 2.0, 2.0), &transform_matrix(&moved))
            .expect("contour");
        let string = edge_string(&contour);
        assert!(string.starts_with("!200 0|280 0"), "{string}");
    }

    #[test]
    fn ellipse_becomes_a_closed_curve_chain() {
        let shape = Shape::Ellipse {
            x: 0.0,
            y: 0.0,
            w: 20.0,
            h: 20.0,
            fill: "#00ff00".to_string(),
            stroke: "#000000".to_string(),
            width: 2.0,
            gradient: None,
        };
        let held = layer(vec![key(0, vec![shape])], 1);
        let frames = export_frames(&held, &mut bits());
        let Element::Shape(part) = &frames[0].elements[0] else {
            panic!("expected a shape");
        };
        assert_eq!(part.contours[0].segments.len(), 16);
        assert!(part.fill.is_some() && part.stroke.is_some());
        let xml = frame_xml(&frames[0], "");
        assert!(xml.contains("<Edge fillStyle1=\"1\" strokeStyle=\"1\""));
        assert!(xml.contains("weight=\"2\""));
    }

    #[test]
    fn text_runs_keep_font_colour_and_breaks() {
        let shape = Shape::Text {
            x: 4.0,
            y: 6.0,
            text: "hi\nthere".to_string(),
            size: 18.0,
            family: "Arial".to_string(),
            color: "#616161".to_string(),
            spacing: 0.0,
            leading: 1.2,
            align: TextAlign::Center,
            matrix: None,
        };
        let held = layer(vec![key(0, vec![shape])], 1);
        let xml = frame_xml(&export_frames(&held, &mut bits())[0], "");
        assert!(xml.contains("<characters>hi&#xd;there</characters>"));
        assert!(xml.contains("face=\"ArialMT\""));
        assert!(xml.contains("fillColor=\"#616161\""));
        assert!(xml.contains("textAlign=\"center\""));
        assert!(xml.contains("tx=\"4\" ty=\"6\""));
    }

    #[test]
    fn hidden_and_locked_layers_are_marked() {
        let mut held = layer(vec![key(0, Vec::new())], 1);
        held.visible = false;
        held.locked = true;
        let xml = layer_xml(&export_layer(&held, 0, &mut bits()), "", false);
        assert!(xml.contains("visible=\"false\""));
        assert!(xml.contains("locked=\"true\""));
        assert!(xml.contains("<DOMLayer name=\"Art\" color=\"#FF0000\" autoNamed=\"false\""));
    }

    #[test]
    fn folders_export_their_children_under_a_parent_index() {
        let mut folder = layer(Vec::new(), 1);
        folder.folder = true;
        folder.children = vec![
            layer(vec![key(0, vec![rect(0.0, 0.0, 2.0, 2.0)])], 4),
            layer(vec![key(0, Vec::new())], 4),
        ];
        let scene = Scene {
            camera: None,
            id: "s1".to_string(),
            name: "Scene 1".to_string(),
            layers: vec![folder],
        };
        let exported = export_scene(&scene, &mut bits());
        assert_eq!(exported.layers.len(), 3);
        assert_eq!(exported.layers[0].kind, "folder");
        assert_eq!(exported.layers[1].parent, Some(0));
        assert_eq!(exported.layers[2].parent, Some(0));
        assert!(!exported.layers[1].frames[0].elements.is_empty());
        assert!(layer_xml(&exported.layers[0], "", false).contains("layerType=\"folder\""));
        assert!(layer_xml(&exported.layers[1], "", false).contains("parentLayerIndex=\"0\""));
    }

    #[test]
    fn a_masked_layer_pairs_with_the_layer_above_it() {
        let mut clip = layer(vec![key(0, vec![rect(0.0, 0.0, 2.0, 2.0)])], 1);
        let mut art = layer(vec![key(0, Vec::new())], 1);
        art.masked = true;
        let scene = Scene {
            camera: None,
            id: "s1".to_string(),
            name: "Scene 1".to_string(),
            layers: vec![clip, art],
        };
        let exported = export_scene(&scene, &mut bits());
        assert_eq!(exported.layers[0].kind, "mask");
        assert_eq!(exported.layers[1].kind, "normal");
        assert_eq!(exported.layers[1].parent, Some(0));
        let xml = layer_xml(&exported.layers[0], "", false);
        assert!(xml.contains("layerType=\"mask\""));
        let clipped = layer_xml(&exported.layers[1], "", false);
        assert!(clipped.contains("parentLayerIndex=\"0\""));
        assert!(!clipped.contains("layerType"));
    }

    #[test]
    fn named_easing_survives_fla_exchange() {
        let samples: std::collections::HashMap<String, Vec<f64>> = serde_json::from_str(
            include_str!("../../src/test/animate-easing-samples.json")
        ).unwrap();
        for name in samples.keys() {
            let method = serde_json::from_value(serde_json::Value::String(name.clone())).unwrap();
            let mut first = key(0, vec![rect(0.0, 0.0, 20.0, 20.0)]);
            first.tween = true;
            first.easing.method = Some(method);
            let mut doc = book(Vec::new());
            doc.scenes[0].layers = vec![layer(vec![first, key(12, vec![rect(120.0, 0.0, 20.0, 20.0)])], 13)];
            let (xml, members) = export_package(&doc);
            assert!(xml.contains(&format!("method=\"{name}\"")));
            let imported = crate::xfl_read::parse(&xml, "Book", &members).expect("parse");
            assert_eq!(imported.doc.scenes[0].layers[0].keys[0].easing.method, Some(method));
        }
    }

    #[test]
    fn tween_spans_and_custom_easing_survive_export() {
        let mut first = key(0, vec![rect(0.0, 0.0, 20.0, 20.0)]);
        first.tween = true;
        first.easing = Easing { points: Vec::new(), method: None, x1: 0.123456, y1: -0.25, x2: 0.765432, y2: 1.4 };
        let mut last = key(12, vec![rect(120.0, 0.0, 20.0, 20.0)]);
        last.tween = true;
        let mut doc = book(Vec::new());
        doc.scenes[0].layers = vec![layer(vec![first.clone(), last], 24)];
        let (xml, members) = export_package(&doc);
        assert!(xml.contains("tweenType=\"shape\""));
        assert_eq!(xml.matches("<CustomEase").count(), 1);
        let imported = crate::xfl_read::parse(&xml, "Book", &members).expect("parse");
        let keys = &imported.doc.scenes[0].layers[0].keys;
        assert_eq!(keys.len(), 2);
        assert_eq!(keys[1].frame, 12);
        assert!(keys[0].tween);
        assert!(!keys[1].tween);
        assert_eq!(keys[0].easing, first.easing);
        let frame = imported.doc.evaluate(&imported.doc.scenes[0].id, 6).expect("evaluate");
        assert_ne!(frame.layers[0].shapes, keys[0].shapes);
        assert_ne!(frame.layers[0].shapes, keys[1].shapes);
    }

    #[test]
    fn folders_and_masks_survive_a_round_trip() {
        let mut clip = layer(vec![key(0, vec![rect(0.0, 0.0, 2.0, 2.0)])], 1);
        clip.name = "Clip".to_string();
        let mut art = layer(vec![key(0, vec![rect(1.0, 1.0, 2.0, 2.0)])], 1);
        art.name = "Art".to_string();
        art.masked = true;
        let mut folder = layer(Vec::new(), 1);
        folder.name = "Group".to_string();
        folder.folder = true;
        folder.children = vec![clip, art];
        let mut doc = book(Vec::new());
        doc.scenes[0].layers = vec![folder];
        let import = crate::xfl_read::parse(&document_xml(&doc), "Book", &[]).expect("parse");
        let layers = &import.doc.scenes[0].layers;
        assert_eq!(
            layers.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(),
            vec!["Group"]
        );
        assert!(layers[0].folder);
        assert_eq!(
            layers[0]
                .children
                .iter()
                .map(|l| l.name.as_str())
                .collect::<Vec<_>>(),
            vec!["Clip", "Art"]
        );
        assert!(!layers[0].children[0].masked);
        assert!(layers[0].children[1].masked);
        assert!(import.notes.is_empty());
    }

    #[test]
    fn nested_groups_keep_member_order_placement_and_tween_on_round_trip() {
        let source = crate::media::data_url("png", &png(20, 10));
        let group = Shape::Group { blend: None, clip: None,
            filters: Vec::new(),
            color: None,
            children: vec![
                rect(0.0, 0.0, 2.0, 2.0),
                Shape::Group { blend: None, clip: None,
                    filters: Vec::new(),
                    color: None,
                    children: vec![
                        image(4.0, 6.0, 20.0, 10.0, &source),
                        rect(3.0, 3.0, 1.0, 1.0),
                    ],
                },
            ],
        };
        let mut first = key(0, vec![group.clone()]);
        first.tween = true;
        first.transform.x = 10.0;
        let mut doc = book(Vec::new());
        doc.scenes[0].layers = vec![layer(vec![first, key(5, vec![group])], 6)];

        let (xml, members) = export_package(&doc);
        assert_eq!(xml.matches("<DOMGroup>").count(), 4);
        assert_eq!(xml.matches("<DOMBitmapItem ").count(), 1);
        assert!(xml.contains("tweenType=\"motion\""));
        let imported = crate::xfl_read::parse(&xml, "Book", &members).expect("parse");
        let keys = &imported.doc.scenes[0].layers[0].keys;
        assert!(keys[0].tween);
        assert_eq!(keys[1].frame, 5);
        let [Shape::Group { children, .. }] = keys[0].shapes.as_slice() else {
            panic!("expected one group on the keyframe");
        };
        let [Shape::Path { nodes, .. }, Shape::Group { children, .. }] = children.as_slice() else {
            panic!("expected a path followed by a nested group");
        };
        assert_eq!(nodes[0].point.x, 10.0);
        let [Shape::Bitmap { x, y, source: bitmap, .. }, Shape::Path { nodes, .. }] = children.as_slice() else {
            panic!("expected a bitmap followed by a path");
        };
        assert_eq!((*x, *y), (14.0, 6.0));
        assert_eq!(bitmap, &source);
        assert_eq!(nodes[0].point.x, 13.0);
    }

    #[test]
    fn the_same_image_is_only_in_the_library_once() {
        let shared = crate::media::data_url("png", &png(20, 10));
        let other = crate::media::data_url("png", &png(30, 15));
        let doc = book(vec![
            image(0.0, 0.0, 40.0, 20.0, &shared),
            image(15.0, 5.0, 40.0, 20.0, &shared),
            image(20.0, 30.0, 60.0, 30.0, &other),
        ]);
        let xml = document_xml(&doc);
        assert_eq!(xml.matches("<DOMBitmapItem").count(), 2);
        assert_eq!(xml.matches("<DOMBitmapInstance").count(), 3);
        assert!(xml.contains("name=\"Bitmap 1\" itemID=\""));
        assert!(xml.contains("href=\"Bitmap 1.png\" frameRight=\"400\" frameBottom=\"200\""));
        assert!(xml.contains("href=\"Bitmap 2.png\" frameRight=\"600\" frameBottom=\"300\""));
        assert!(xml.find("<media>").expect("media") < xml.find("<symbols/>").expect("symbols"));
        assert_eq!(
            library_members(&doc),
            vec![
                ("LIBRARY/Bitmap 1.png".to_string(), png(20, 10)),
                ("LIBRARY/Bitmap 2.png".to_string(), png(30, 15)),
            ]
        );
    }

    fn item_ids(xml: &str) -> Vec<String> {
        xml.split("itemID=\"")
            .skip(1)
            .map(|rest| rest[..rest.find('"').unwrap_or(0)].to_string())
            .collect()
    }

    #[test]
    fn library_items_keep_their_identity_between_saves() {
        let shared = crate::media::data_url("png", &png(20, 10));
        let other = crate::media::data_url("png", &png(30, 15));
        let first = document_xml(&book(vec![image(0.0, 0.0, 40.0, 20.0, &shared)]));
        let again = document_xml(&book(vec![image(0.0, 0.0, 40.0, 20.0, &shared)]));
        let changed = document_xml(&book(vec![image(0.0, 0.0, 40.0, 20.0, &other)]));
        let ids = item_ids(&first);
        assert_eq!(ids.len(), 1);
        assert_eq!(ids, item_ids(&again));
        assert_ne!(ids, item_ids(&changed));
        assert_eq!(
            ids[0].chars().filter(|value| value.is_ascii_hexdigit()).count(),
            16
        );
    }

    #[test]
    fn an_image_at_its_natural_size_lands_where_it_was_placed() {
        let shared = crate::media::data_url("png", &png(20, 10));
        let doc = book(vec![image(150.0, 60.0, 20.0, 10.0, &shared)]);
        let xml = document_xml(&doc);
        assert!(xml.contains("libraryItemName=\"Bitmap 1\""));
        assert!(xml.contains("<Matrix a=\"1\" b=\"0\" c=\"0\" d=\"1\" tx=\"150\" ty=\"60\"/>"));
    }

    #[test]
    fn a_scaled_image_carries_the_scale_of_its_box() {
        let shared = crate::media::data_url("png", &png(20, 10));
        let doc = book(vec![image(10.0, 20.0, 40.0, 30.0, &shared)]);
        let xml = document_xml(&doc);
        assert!(xml.contains("<Matrix a=\"2\" b=\"0\" c=\"0\" d=\"3\" tx=\"10\" ty=\"20\"/>"));
    }

    #[test]
    fn an_image_that_cannot_be_decoded_is_left_out() {
        let broken = "data:image/png;base64,iVBORw0KGgo=".to_string();
        let doc = book(vec![image(0.0, 0.0, 30.0, 30.0, &broken)]);
        let xml = document_xml(&doc);
        assert!(!xml.contains("<media>"));
        assert!(!xml.contains("DOMBitmapInstance"));
        assert!(library_members(&doc).is_empty());
    }
}

use std::collections::{HashMap, HashSet};
use tauri::State;

use crate::document::{
    clean_name, new_id, reseed_layers, transform_shape, Affine, DocStore, Document, Layer,
    LoopMode, Point, Shape, Symbol, SymbolKind,
};

fn references(shapes: &[Shape], out: &mut HashSet<String>) {
    for shape in shapes {
        match shape {
            Shape::Instance { symbol, .. } => { out.insert(symbol.clone()); }
            Shape::Group { children, clip, .. } => {
                references(children, out);
                if let Some(clip) = clip { references(clip, out); }
            }
            Shape::Figure { figure } => {
                for bone in &figure.bones { references(&bone.art, out); }
            }
            _ => {}
        }
    }
}

fn layer_references(layers: &[Layer], out: &mut HashSet<String>) {
    for layer in layers {
        for key in &layer.keys { references(&key.shapes, out); }
        layer_references(&layer.children, out);
    }
}

fn graph(doc: &Document) -> HashMap<String, HashSet<String>> {
    doc.symbols.iter().map(|symbol| {
        let mut refs = HashSet::new();
        layer_references(&symbol.layers, &mut refs);
        (symbol.id.clone(), refs)
    }).collect()
}

pub(crate) fn validate_edit(before: &Document, next: &Document) -> Result<(), String> {
    if before.symbols.shares_with(&next.symbols) || before.symbols == next.symbols { return Ok(()); }
    let old = graph(before);
    let new = graph(next);
    for (owner, refs) in &new {
        for added in refs.iter().filter(|item| !old.get(owner).is_some_and(|refs| refs.contains(*item))) {
            let mut pending = vec![added.as_str()];
            let mut visited = HashSet::new();
            while let Some(id) = pending.pop() {
                if id == owner { return Err("a symbol cannot contain itself".into()); }
                if visited.insert(id) {
                    if let Some(refs) = new.get(id) { pending.extend(refs.iter().map(String::as_str)); }
                }
            }
        }
    }
    Ok(())
}

fn symbol_name(doc: &Document, name: &str, except: Option<&str>) -> Result<String, String> {
    let name = clean_name(name).filter(|name| name.len() <= 512)
        .ok_or_else(|| "invalid symbol name".to_string())?;
    if doc.symbols.iter().any(|symbol| Some(symbol.id.as_str()) != except && symbol.name.to_lowercase() == name.to_lowercase()) {
        return Err("a symbol with that name already exists".into());
    }
    Ok(name)
}

fn instance(symbol: &str, origin: Point) -> Shape {
    Shape::Instance {
        blend: None,
        symbol: symbol.into(), name: String::new(), visible: true,
        matrix: Some(Affine { e: origin.x, f: origin.y, ..Affine::default() }),
        first_frame: 0, looping: LoopMode::Loop, color: None, filters: Vec::new(),
    }
}

fn remove_references(layers: &mut [Layer], id: &str) {
    fn remove(shapes: &mut Vec<Shape>, id: &str) {
        shapes.retain_mut(|shape| {
            match shape {
                Shape::Instance { symbol, .. } => return symbol != id,
                Shape::Group { children, clip, .. } => {
                    remove(children, id);
                    if let Some(clip) = clip { remove(clip, id); }
                    return !children.is_empty();
                }
                Shape::Figure { figure } => {
                    for bone in &mut figure.bones { remove(&mut bone.art, id); }
                }
                _ => {}
            }
            true
        });
    }
    for layer in layers {
        for key in &mut layer.keys { remove(&mut key.shapes, id); }
        remove_references(&mut layer.children, id);
    }
}

impl DocStore {
    pub(crate) fn create_symbol(&self, id: &str, name: String, kind: SymbolKind) -> Result<Document, String> {
        self.edit_named(id, "create_symbol", |doc| {
            let name = symbol_name(doc, &name, None)?;
            doc.symbols.push(Symbol { id: new_id("y"), name, kind, layers: vec![Layer::new("Layer 1".into())].into() });
            Ok(())
        })
    }

    pub(crate) fn set_symbol(&self, id: &str, symbol_id: &str, name: String, kind: SymbolKind) -> Result<Document, String> {
        self.edit_named(id, "set_symbol", |doc| {
            let name = symbol_name(doc, &name, Some(symbol_id))?;
            let symbol = doc.symbols.iter_mut().find(|symbol| symbol.id == symbol_id)
                .ok_or_else(|| "unknown symbol".to_string())?;
            symbol.name = name;
            symbol.kind = kind;
            Ok(())
        })
    }

    pub(crate) fn duplicate_symbol(&self, id: &str, symbol_id: &str) -> Result<Document, String> {
        self.edit_named(id, "duplicate_symbol", |doc| {
            let mut symbol = doc.symbols.iter().find(|symbol| symbol.id == symbol_id)
                .cloned().ok_or_else(|| "unknown symbol".to_string())?;
            let base = symbol.name.clone();
            let mut counter = 1;
            loop {
                let name = if counter == 1 { format!("{base} copy") } else { format!("{base} copy {counter}") };
                if symbol_name(doc, &name, None).is_ok() { symbol.name = name; break; }
                if counter > doc.symbols.len() + 1 { return Err("cannot duplicate symbol name".into()); }
                counter += 1;
            }
            symbol.id = new_id("y");
            reseed_layers(&mut symbol.layers);
            doc.symbols.push(symbol);
            Ok(())
        })
    }

    pub(crate) fn delete_symbol(&self, id: &str, symbol_id: &str, remove_instances: bool) -> Result<Document, String> {
        self.edit_named(id, "delete_symbol", |doc| {
            if !doc.symbols.iter().any(|symbol| symbol.id == symbol_id) { return Err("unknown symbol".into()); }
            let mut refs = HashSet::new();
            for scene in &doc.scenes { layer_references(&scene.layers, &mut refs); }
            for symbol in doc.symbols.iter().filter(|symbol| symbol.id != symbol_id) { layer_references(&symbol.layers, &mut refs); }
            if refs.contains(symbol_id) && !remove_instances { return Err("symbol is in use".into()); }
            doc.symbols.retain(|symbol| symbol.id != symbol_id);
            for scene in &mut doc.scenes { remove_references(&mut scene.layers, symbol_id); }
            for symbol in &mut doc.symbols { remove_references(&mut symbol.layers, symbol_id); }
            Ok(())
        })
    }

    pub(crate) fn place_symbol(&self, id: &str, scene_id: &str, layer_id: &str, frame: u32, symbol_id: &str, origin: Point) -> Result<Document, String> {
        self.edit_named(id, "place_symbol", |doc| {
            if !origin.x.is_finite() || !origin.y.is_finite() || frame > 1_000_000 { return Err("invalid symbol placement".into()); }
            if !doc.symbols.iter().any(|symbol| symbol.id == symbol_id) { return Err("unknown symbol".into()); }
            let layer = doc.leaf_mut(scene_id, layer_id)?;
            layer.writable()?;
            let index = layer.key_at(frame);
            layer.keys[index].shapes.push(instance(symbol_id, origin));
            Ok(())
        })
    }

    pub(crate) fn convert_symbol(&self, id: &str, scene_id: &str, layer_id: &str, frame: u32, indices: Vec<usize>, name: String, kind: SymbolKind, origin: Point) -> Result<Document, String> {
        self.edit_named(id, "convert_symbol", |doc| {
            let name = symbol_name(doc, &name, None)?;
            if !origin.x.is_finite() || !origin.y.is_finite() || frame > 1_000_000 { return Err("invalid symbol origin".into()); }
            let mut indices = indices;
            indices.sort_unstable();
            indices.dedup();
            if indices.is_empty() { return Err("select artwork to convert".into()); }
            let symbol_id = new_id("y");
            let layer = doc.leaf_mut(scene_id, layer_id)?;
            layer.writable()?;
            let index = layer.key_at(frame);
            let shapes = &mut layer.keys[index].shapes;
            if indices.last().is_some_and(|index| *index >= shapes.len()) { return Err("unknown shape".into()); }
            let matrix = Affine { e: -origin.x, f: -origin.y, ..Affine::default() };
            let converted = indices.iter().map(|index| transform_shape(&shapes[*index], &matrix, 1.0, 1.0, 0.0)).collect::<Result<Vec<_>, _>>()?;
            let first = indices[0];
            for index in indices.into_iter().rev() { shapes.remove(index); }
            shapes.insert(first, instance(&symbol_id, origin));
            let mut layer = Layer::new("Layer 1".into());
            layer.keys[0].shapes = converted;
            doc.symbols.push(Symbol { id: symbol_id, name, kind, layers: vec![layer].into() });
            Ok(())
        })
    }
}

#[tauri::command]
pub fn doc_create_symbol(store: State<'_, DocStore>, id: String, name: String, kind: SymbolKind) -> Result<Document, String> {
    store.create_symbol(&id, name, kind)
}

#[tauri::command]
pub fn doc_set_symbol(store: State<'_, DocStore>, id: String, symbol_id: String, name: String, kind: SymbolKind) -> Result<Document, String> {
    store.set_symbol(&id, &symbol_id, name, kind)
}

#[tauri::command]
pub fn doc_duplicate_symbol(store: State<'_, DocStore>, id: String, symbol_id: String) -> Result<Document, String> {
    store.duplicate_symbol(&id, &symbol_id)
}

#[tauri::command]
pub fn doc_delete_symbol(store: State<'_, DocStore>, id: String, symbol_id: String, remove_instances: bool) -> Result<Document, String> {
    store.delete_symbol(&id, &symbol_id, remove_instances)
}

#[tauri::command]
pub fn doc_place_symbol(store: State<'_, DocStore>, id: String, scene_id: String, layer_id: String, frame: u32, symbol_id: String, origin: Point) -> Result<Document, String> {
    store.place_symbol(&id, &scene_id, &layer_id, frame, &symbol_id, origin)
}

#[tauri::command]
pub fn doc_convert_symbol(store: State<'_, DocStore>, id: String, scene_id: String, layer_id: String, frame: u32, indices: Vec<usize>, name: String, kind: SymbolKind, origin: Point) -> Result<Document, String> {
    store.convert_symbol(&id, &scene_id, &layer_id, frame, indices, name, kind, origin)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture { dir: std::path::PathBuf, store: DocStore, doc: Document }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(new_id("symbol-tests"));
            let store = DocStore::load(dir.clone());
            let doc = store.create("Symbols".into(), 800, 600, 24, "#ffffff".into()).unwrap();
            Self { dir, store, doc }
        }

        fn symbol(&self, name: &str) -> Symbol {
            self.store.create_symbol(&self.doc.id, name.into(), SymbolKind::Graphic).unwrap().symbols.last().unwrap().clone()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); }
    }

    fn rect(x: f64) -> Shape {
        Shape::Rect { x, y: -20.0, w: 40.0, h: 30.0, fill: "#ff0000".into(), stroke: "#000000".into(), width: 2.0, gradient: None }
    }

    #[test]
    fn symbol_timeline_edits_update_all_placements_and_undo() {
        let f = Fixture::new();
        let symbol = f.symbol("Face");
        let scene = &f.doc.scenes[0];
        let layer = &scene.layers[0];
        for x in [100.0, 300.0] { f.store.place_symbol(&f.doc.id, &scene.id, &layer.id, 0, &symbol.id, Point { x, y: 100.0 }).unwrap(); }
        let timeline = format!("symbol:{}", symbol.id);
        let doc = f.store.draw(&f.doc.id, &timeline, &symbol.layers[0].id, 0, rect(-20.0)).unwrap();
        let result = doc.evaluate(&scene.id, 0).unwrap();
        for shape in &result.layers[0].shapes { assert!(matches!(shape, Shape::Group { children, .. } if children.len() == 1)); }
        assert_eq!(doc.evaluate(&timeline, 0).unwrap().layers[0].shapes, vec![rect(-20.0)]);
        let undo = f.store.undo(&f.doc.id).unwrap();
        assert!(undo.symbols[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(undo.scenes[0].layers[0].keys[0].shapes.len(), 2);
    }

    #[test]
    fn symbol_layers_frames_and_clipboard_use_the_symbol_timeline() {
        let f = Fixture::new();
        let symbol = f.symbol("Walk");
        let timeline = format!("symbol:{}", symbol.id);
        let layer = &symbol.layers[0].id;
        f.store.draw(&f.doc.id, &timeline, layer, 5, rect(10.0)).unwrap();
        let clip = f.store.copy_frames(&f.doc.id, &timeline, layer, 5, 1).unwrap();
        f.store.paste_frames(&f.doc.id, &timeline, layer, 0, clip).unwrap();
        let doc = f.store.duplicate_layer(&f.doc.id, &timeline, layer).unwrap();
        assert_eq!(doc.symbols[0].layers.len(), 2);
        assert_eq!(doc.symbols[0].layers[1].keys.last().unwrap().frame, 6);
        assert_ne!(doc.symbols[0].layers[0].id, doc.symbols[0].layers[1].id);
        assert!(doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        f.store.remove_layer(&f.doc.id, &timeline, layer).unwrap();
        assert!(f.store.remove_layer(&f.doc.id, &timeline, &doc.symbols[0].layers[1].id).is_err());
    }

    #[test]
    fn convert_preserves_registration_geometry_and_stacking() {
        let f = Fixture::new();
        let scene = &f.doc.scenes[0];
        let layer = &scene.layers[0];
        for x in [20.0, 80.0, 140.0] { f.store.draw(&f.doc.id, &scene.id, &layer.id, 0, rect(x)).unwrap(); }
        let doc = f.store.convert_symbol(&f.doc.id, &scene.id, &layer.id, 0, vec![0, 1], "Head".into(), SymbolKind::Graphic, Point { x: 60.0, y: 0.0 }).unwrap();
        assert_eq!(doc.symbols[0].layers[0].keys[0].shapes, vec![rect(-40.0), rect(20.0)]);
        let evaluated = doc.evaluate(&scene.id, 0).unwrap();
        let Shape::Group { children, .. } = &evaluated.layers[0].shapes[0] else { panic!("missing instance artwork"); };
        for (shape, x) in children.iter().zip([20.0, 80.0]) {
            assert!(matches!(shape, Shape::Path { nodes, .. } if nodes[0].point.x == x && nodes[0].point.y == -20.0));
        }
        assert_eq!(children.len(), 2);
        assert_eq!(evaluated.layers[0].shapes[1], rect(140.0));
        assert_eq!(f.store.undo(&f.doc.id).unwrap().scenes[0].layers[0].keys[0].shapes.len(), 3);
    }

    #[test]
    fn reject_nested_cycles_from_placement_drawing_and_replacement_atomically() {
        let f = Fixture::new();
        let a = f.symbol("A");
        let b = f.symbol("B");
        let ta = format!("symbol:{}", a.id);
        let tb = format!("symbol:{}", b.id);
        f.store.place_symbol(&f.doc.id, &ta, &a.layers[0].id, 0, &b.id, Point::default()).unwrap();
        let before = f.store.get(&f.doc.id).unwrap();
        assert!(f.store.place_symbol(&f.doc.id, &tb, &b.layers[0].id, 0, &a.id, Point::default()).is_err());
        assert!(f.store.draw(&f.doc.id, &tb, &b.layers[0].id, 0, Shape::Group { blend: None, children: vec![instance(&a.id, Point::default())], clip: None, color: None, filters: vec![] }).is_err());
        assert!(f.store.replace_shape(&f.doc.id, &ta, &a.layers[0].id, 0, 0, instance(&a.id, Point::default())).is_err());
        assert_eq!(f.store.get(&f.doc.id).unwrap(), before);
    }

    #[test]
    fn duplicate_has_independent_timelines_and_unique_names() {
        let f = Fixture::new();
        let a = f.symbol("Head");
        f.store.draw(&f.doc.id, &format!("symbol:{}", a.id), &a.layers[0].id, 0, rect(0.0)).unwrap();
        let doc = f.store.duplicate_symbol(&f.doc.id, &a.id).unwrap();
        let copy = &doc.symbols[1];
        assert_eq!(copy.name, "Head copy");
        assert_ne!(copy.layers[0].id, a.layers[0].id);
        assert!(!copy.layers.shares_with(&doc.symbols[0].layers));
        f.store.draw(&f.doc.id, &format!("symbol:{}", copy.id), &copy.layers[0].id, 0, rect(50.0)).unwrap();
        let doc = f.store.get(&f.doc.id).unwrap();
        assert_eq!(doc.symbols[0].layers[0].keys[0].shapes.len(), 1);
        assert_eq!(doc.symbols[1].layers[0].keys[0].shapes.len(), 2);
        assert!(f.store.set_symbol(&f.doc.id, &copy.id, "head".into(), SymbolKind::MovieClip).is_err());
    }

    #[test]
    fn deleting_used_symbol_requires_explicit_instance_removal_and_undo_restores_both() {
        let f = Fixture::new();
        let a = f.symbol("A");
        let b = f.symbol("B");
        let scene = &f.doc.scenes[0];
        f.store.place_symbol(&f.doc.id, &scene.id, &scene.layers[0].id, 0, &a.id, Point::default()).unwrap();
        f.store.place_symbol(&f.doc.id, &format!("symbol:{}", b.id), &b.layers[0].id, 0, &a.id, Point::default()).unwrap();
        let before = f.store.get(&f.doc.id).unwrap();
        assert!(f.store.delete_symbol(&f.doc.id, &a.id, false).is_err());
        let doc = f.store.delete_symbol(&f.doc.id, &a.id, true).unwrap();
        assert_eq!(doc.symbols.len(), 1);
        assert!(doc.scenes[0].layers[0].keys[0].shapes.is_empty());
        assert!(doc.symbols[0].layers[0].keys[0].shapes.is_empty());
        assert_eq!(f.store.undo(&f.doc.id).unwrap(), before);
    }

    #[test]
    fn cross_project_clipboards_include_nested_symbols_and_audio_with_one_undo_step() {
        let source = Fixture::new();
        let target = Fixture::new();
        let a = source.symbol("Head");
        let b = source.symbol("Eyes");
        source.store.draw(&source.doc.id, &format!("symbol:{}", b.id), &b.layers[0].id, 0, rect(-20.0)).unwrap();
        source.store.place_symbol(&source.doc.id, &format!("symbol:{}", a.id), &a.layers[0].id, 0, &b.id, Point::default()).unwrap();
        source.store.edit(&source.doc.id, |doc| {
            let wave = crate::sound::wave(&[0, 0, 0, 0], 44100, 1, 16).unwrap();
            doc.sounds.push(crate::sound::SoundAsset { id: "sound".into(), name: "Voice".into(),
                source: crate::sound::source("wav", &wave).into(), sample_rate: 44100, channels: 1, samples: 2 });
            doc.symbols[1].layers[0].keys[0].sound = Some(crate::sound::SoundCue {
                sound: "sound".into(), sync: crate::sound::SoundSync::Event, loops: 1, looping: false,
                in_point: 0, out_point: None, effect: "none".into(), envelope: vec![],
            });
            Ok(())
        }).unwrap();
        let s = &source.doc.scenes[0];
        source.store.place_symbol(&source.doc.id, &s.id, &s.layers[0].id, 0, &a.id, Point { x: 120.0, y: 80.0 }).unwrap();
        let clip = source.store.copy_shapes(&source.doc.id, &s.id, &s.layers[0].id, 0, vec![0]).unwrap();
        let t = &target.doc.scenes[0];
        let pasted = target.store.paste_shapes(&target.doc.id, &t.id, &t.layers[0].id, 0, clip.clone()).unwrap().document;
        assert_eq!(pasted.symbols.len(), 2);
        assert_eq!(pasted.sounds.len(), 1);
        assert!(pasted.symbols.iter().all(|symbol| symbol.id != a.id && symbol.id != b.id));
        let eyes = pasted.symbols.iter().find(|symbol| symbol.name == "Eyes").unwrap();
        assert_eq!(eyes.layers[0].keys[0].sound.as_ref().unwrap().sound, pasted.sounds[0].id);
        assert_ne!(pasted.sounds[0].id, "sound");
        let before = source.store.get(&source.doc.id).unwrap().evaluate(&s.id, 0).unwrap().layers[0].shapes.clone();
        assert_eq!(pasted.evaluate(&t.id, 0).unwrap().layers[0].shapes, before);
        assert_eq!(target.store.undo(&target.doc.id).unwrap(), target.doc);
        source.store.draw(&source.doc.id, &format!("symbol:{}", b.id), &b.layers[0].id, 0, rect(40.0)).unwrap();
        let same = source.store.paste_shapes(&source.doc.id, &s.id, &s.layers[0].id, 0, clip).unwrap().document;
        assert_eq!(same.symbols.len(), 2);
        assert_eq!(same.symbols[1].layers[0].keys[0].shapes.len(), 2);
        let frames = source.store.copy_frames(&source.doc.id, &s.id, &s.layers[0].id, 0, 1).unwrap();
        let pasted = target.store.paste_frames(&target.doc.id, &t.id, &t.layers[0].id, 0, frames).unwrap();
        assert_eq!(pasted.symbols.len(), 2);
        assert_eq!(pasted.sounds.len(), 1);
        assert_eq!(pasted.scenes[0].layers[0].keys[0].shapes.len(), 2);
    }

    #[test]
    fn clipboard_rejects_invalid_symbol_geometry_without_importing_partial_assets() {
        let source = Fixture::new();
        let target = Fixture::new();
        let symbol = source.symbol("Face");
        source.store.draw(&source.doc.id, &format!("symbol:{}", symbol.id), &symbol.layers[0].id, 0, rect(0.0)).unwrap();
        let s = &source.doc.scenes[0];
        source.store.place_symbol(&source.doc.id, &s.id, &s.layers[0].id, 0, &symbol.id, Point::default()).unwrap();
        let clip = source.store.copy_shapes(&source.doc.id, &s.id, &s.layers[0].id, 0, vec![0]).unwrap();
        let mut value = serde_json::to_value(clip).unwrap();
        value["symbols"][0]["layers"][0]["keys"][0]["shapes"][0]["width"] = serde_json::json!(-2.0);
        let clip = serde_json::from_value(value).unwrap();
        let t = &target.doc.scenes[0];
        assert!(target.store.paste_shapes(&target.doc.id, &t.id, &t.layers[0].id, 0, clip).is_err());
        assert_eq!(target.store.get(&target.doc.id).unwrap(), target.doc);
    }

    #[test]
    fn authored_symbol_timelines_round_trip_through_animate_exchange() {
        let f = Fixture::new();
        let symbol = f.symbol("Characters/Face");
        let timeline = format!("symbol:{}", symbol.id);
        for (frame, x) in [(0, -20.0), (5, 60.0)] {
            let mut artwork = rect(x);
            if let Shape::Rect { stroke, width, .. } = &mut artwork { *stroke = "none".into(); *width = 0.0; }
            f.store.draw(&f.doc.id, &timeline, &symbol.layers[0].id, frame, artwork).unwrap();
        }
        let scene = &f.doc.scenes[0];
        let doc = f.store.place_symbol(&f.doc.id, &scene.id, &scene.layers[0].id, 0, &symbol.id, Point { x: 100.0, y: 100.0 }).unwrap();
        let members = crate::fla::archive_members(&doc);
        let xml = crate::fla::member_bytes(&members, crate::xfl::DOM_DOCUMENT).unwrap();
        let imported = crate::xfl_read::parse(std::str::from_utf8(&xml).unwrap(), "Test", &members).unwrap().doc;
        assert_eq!(imported.scenes.len(), 1);
        assert_eq!(imported.symbols.len(), 1);
        assert_eq!(imported.symbols[0].name, "Characters/Face");
        assert_eq!(imported.symbols[0].layers[0].length, 6);
        let original = crate::document::shape_bounds(&doc.evaluate(&scene.id, 0).unwrap().layers[0].shapes[0]);
        let round_trip = crate::document::shape_bounds(&imported.evaluate(&imported.scenes[0].id, 0).unwrap().layers[0].shapes[0]);
        for (a, b) in [(original.x, round_trip.x), (original.y, round_trip.y), (original.w, round_trip.w), (original.h, round_trip.h)] { assert!((a - b).abs() < 0.01, "{original:?} differs from {round_trip:?}"); }
    }
}

use crate::document::{Affine, AlignMode, AlignReference, DocStore, Document, Gradient, GradientStop, LoopMode, Point, Shape, SymbolKind, Transform};

struct Fixture { dir: std::path::PathBuf, store: DocStore, doc: Document }

impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(crate::document::new_id("selection-tests"));
        let store = DocStore::load(dir.clone());
        let doc = store.create("Selection".into(), 800, 600, 24, "#ffffff".into()).unwrap();
        Self { dir, store, doc }
    }
    fn scene(&self) -> &str { &self.doc.scenes[0].id }
    fn layer(&self) -> &str { &self.doc.scenes[0].layers[0].id }
    fn draw(&self, frame: u32, shape: Shape) { self.store.draw(&self.doc.id, self.scene(), self.layer(), frame, shape).unwrap(); }
    fn symbol(&self, name: &str, shape: Shape) -> String {
        let doc = self.store.create_symbol(&self.doc.id, name.into(), SymbolKind::Graphic).unwrap();
        let symbol = doc.symbols.last().unwrap();
        self.store.draw(&self.doc.id, &format!("symbol:{}", symbol.id), &symbol.layers[0].id, 0, shape).unwrap();
        symbol.id.clone()
    }
}

impl Drop for Fixture { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.dir); } }

fn rect(x: f64, y: f64, w: f64, h: f64) -> Shape {
    Shape::Rect { x, y, w, h, fill: "#ff0000".into(), stroke: "none".into(), width: 0.0, gradient: None }
}

fn instance(id: &str, matrix: Affine, visible: bool) -> Shape {
    Shape::Instance { blend: None, symbol: id.into(), name: "Head".into(), matrix: Some(matrix), visible,
        first_frame: 0, looping: LoopMode::Loop, color: None, filters: vec![] }
}

fn close(a: f64, b: f64) { assert!((a - b).abs() < 1e-7, "{a} != {b}"); }

#[test]
fn hidden_instances_keep_indices_and_measure_their_real_artwork() {
    let f = Fixture::new();
    let id = f.symbol("Face", rect(-20.0, -10.0, 40.0, 20.0));
    f.draw(0, instance(&id, Affine { e: 100.0, f: 80.0, ..Affine::default() }, false));
    f.draw(0, rect(300.0, 100.0, 50.0, 30.0));
    let before = f.store.get(&f.doc.id).unwrap();
    let frame = before.evaluate(f.scene(), 0).unwrap();
    assert_eq!(frame.layers[0].shapes.len(), 2);
    assert!(matches!(&frame.layers[0].shapes[0], Shape::Group { children, .. } if children.is_empty()));
    assert_eq!(frame.layers[0].shapes[1], rect(300.0, 100.0, 50.0, 30.0));
    let bounds = f.store.measure_shapes(&f.doc.id, f.scene(), f.layer(), 0, &[0, 1]).unwrap();
    close(bounds[0].x, 80.0); close(bounds[0].y, 70.0); close(bounds[0].w, 40.0); close(bounds[0].h, 20.0);
    assert_eq!(f.store.get(&f.doc.id).unwrap(), before);
    let moved = f.store.transform_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![1], Point::default(), 10.0, 0.0, 1.0, 1.0, 0.0).unwrap();
    assert_eq!(moved.scenes[0].layers[0].keys[0].shapes[0], before.scenes[0].layers[0].keys[0].shapes[0]);
    assert_eq!(moved.scenes[0].layers[0].keys[0].shapes[1], rect(310.0, 100.0, 50.0, 30.0));
}

#[test]
fn animated_and_nested_symbol_bounds_follow_the_playhead_without_origin_pollution() {
    let f = Fixture::new();
    let child = f.symbol("Child", rect(100.0, 50.0, 40.0, 20.0));
    let doc = f.store.get(&f.doc.id).unwrap();
    let layer = &doc.symbols[0].layers[0].id;
    f.store.draw(&f.doc.id, &format!("symbol:{child}"), layer, 4, rect(200.0, 50.0, 20.0, 20.0)).unwrap();
    let group = Shape::Group { blend: None, children: vec![instance(&child, Affine::default(), false), instance(&child, Affine::default(), true)], clip: None, color: None, filters: vec![] };
    let parent = f.symbol("Parent", group);
    f.draw(0, instance(&parent, Affine::default(), true));
    let bounds = f.store.measure_shapes(&f.doc.id, f.scene(), f.layer(), 0, &[0]).unwrap()[0];
    close(bounds.x, 100.0); close(bounds.w, 40.0);
    let child_frame = f.store.measure_shapes(&f.doc.id, &format!("symbol:{child}"), layer, 4, &[0, 1]).unwrap();
    close(child_frame[0].x, 100.0); close(child_frame[1].x, 200.0);
}

#[test]
fn alignment_uses_symbol_artwork_in_stage_coordinates_and_keeps_references() {
    let f = Fixture::new();
    let id = f.symbol("Face", rect(-20.0, -10.0, 40.0, 20.0));
    f.draw(0, instance(&id, Affine { e: 100.0, f: 80.0, ..Affine::default() }, true));
    f.store.set_transform(&f.doc.id, f.scene(), f.layer(), 0, Transform { x: 100.0, y: 50.0, rotation: 90.0, scale: 2.0, opacity: 1.0 }).unwrap();
    let before = f.store.get(&f.doc.id).unwrap();
    let doc = f.store.align_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0], AlignMode::Right, AlignReference::Stage).unwrap();
    let local = doc.measure_shapes(f.scene(), f.layer(), 0, &[0]).unwrap()[0];
    close(100.0 - 2.0 * local.y, 800.0);
    assert_eq!(doc.symbols, before.symbols);
    assert!(matches!(&doc.scenes[0].layers[0].keys[0].shapes[0], Shape::Instance { symbol, .. } if symbol == &id));
    assert_eq!(f.store.undo(&f.doc.id).unwrap(), before);
}

#[test]
fn distribution_spaces_variable_width_instances_by_their_visible_edges() {
    let f = Fixture::new();
    let id = f.symbol("Bar", rect(0.0, 0.0, 10.0, 10.0));
    for (scale, x) in [(2.0, 100.0), (4.0, 160.0), (6.0, 350.0)] {
        f.draw(0, instance(&id, Affine { a: scale, e: x, ..Affine::default() }, true));
    }
    let doc = f.store.align_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0, 1, 2], AlignMode::DistributeH, AlignReference::Selection).unwrap();
    let bounds = doc.measure_shapes(f.scene(), f.layer(), 0, &[0, 1, 2]).unwrap();
    for (box_, x) in bounds.iter().zip([100.0, 215.0, 350.0]) { close(box_.x, x); }
}

#[test]
fn editing_a_tweened_held_frame_preserves_its_displayed_transform() {
    let f = Fixture::new();
    f.draw(0, rect(0.0, 0.0, 20.0, 20.0));
    f.store.set_transform(&f.doc.id, f.scene(), f.layer(), 10, Transform { x: 100.0, ..Transform::default() }).unwrap();
    f.store.set_tween(&f.doc.id, f.scene(), f.layer(), 0, true, None).unwrap();
    let before = f.store.get(&f.doc.id).unwrap();
    close(before.evaluate(f.scene(), 5).unwrap().layers[0].transform.x, 50.0);
    let doc = f.store.transform_shapes(&f.doc.id, f.scene(), f.layer(), 5, vec![0], Point::default(), 10.0, 0.0, 1.0, 1.0, 0.0).unwrap();
    close(doc.evaluate(f.scene(), 5).unwrap().layers[0].transform.x, 50.0);
    close(doc.measure_shapes(f.scene(), f.layer(), 5, &[0]).unwrap()[0].x, 10.0);
    assert_eq!(f.store.undo(&f.doc.id).unwrap(), before);
}

#[test]
fn flips_preserve_symbol_identity_gradient_placement_and_one_step_undo() {
    let f = Fixture::new();
    let id = f.symbol("Face", rect(0.0, 0.0, 40.0, 20.0));
    let mut painted = rect(20.0, 10.0, 80.0, 40.0);
    if let Shape::Rect { gradient, .. } = &mut painted {
        *gradient = Some(Gradient::Linear { angle: 35.0, stops: vec![GradientStop { offset: 0.0, color: "#ffffff".into() }, GradientStop { offset: 1.0, color: "#000000".into() }], space: None });
    }
    f.draw(0, painted.clone());
    f.draw(0, instance(&id, Affine { e: 40.0, f: 20.0, ..Affine::default() }, true));
    let before = f.store.get(&f.doc.id).unwrap();
    let doc = f.store.flip_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0, 1, 1], Point { x: 100.0, y: 80.0 }, true).unwrap();
    assert_eq!(doc.symbols, before.symbols);
    match &doc.scenes[0].layers[0].keys[0].shapes[0] {
        Shape::Rect { x, gradient: Some(gradient), .. } => { close(*x, 100.0); assert!(gradient.space().unwrap().matrix.a < 0.0); }
        _ => panic!("paint lost"),
    }
    assert!(matches!(&doc.scenes[0].layers[0].keys[0].shapes[1], Shape::Instance { symbol, matrix: Some(matrix), .. } if symbol == &id && matrix.a == -1.0 && matrix.e == 160.0));
    assert_eq!(f.store.undo(&f.doc.id).unwrap(), before);
}

#[test]
fn flipping_rigs_reflects_joint_positions_and_attached_art_without_baking() {
    let f = Fixture::new();
    let mut figure = crate::rig::humanoid(100.0, 80.0, 160.0);
    figure.rotation = 23.0;
    figure.bones[0].anchor = Point { x: 3.0, y: 7.0 };
    figure.bones[0].art.push(rect(-10.0, -5.0, 20.0, 10.0));
    let original = crate::rig::places(&figure);
    f.draw(0, Shape::Figure { figure });
    let doc = f.store.flip_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0], Point { x: 200.0, y: 0.0 }, true).unwrap();
    let Shape::Figure { figure } = &doc.scenes[0].layers[0].keys[0].shapes[0] else { panic!("rig baked"); };
    for (a, b) in original.iter().zip(crate::rig::places(figure)) {
        close(b.base.x, 400.0 - a.base.x); close(b.base.y, a.base.y);
        close(b.tip.x, 400.0 - a.tip.x); close(b.tip.y, a.tip.y);
    }
}

#[test]
fn arbitrary_ellipse_rotation_keeps_a_mapped_gradient_and_remains_editable() {
    let f = Fixture::new();
    let shape = serde_json::from_value(serde_json::json!({ "kind":"Ellipse", "x":20,"y":10,"w":80,"h":40,"fill":"#ffffff","stroke":"none","width":0,
        "gradient":{"kind":"linear","angle":0,"stops":[{"offset":0,"color":"#ffffff"},{"offset":1,"color":"#000000"}]} })).unwrap();
    f.draw(0, shape);
    let doc = f.store.transform_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0], Point { x: 60.0, y: 30.0 }, 0.0, 0.0, 1.0, 1.0, 37.0).unwrap();
    assert!(matches!(&doc.scenes[0].layers[0].keys[0].shapes[0], Shape::Path { nodes, gradient: Some(gradient), .. } if nodes.len() == 16 && gradient.space().is_some()));
}

#[test]
fn invalid_or_locked_flips_leave_the_document_unchanged() {
    let f = Fixture::new();
    f.draw(0, rect(0.0, 0.0, 20.0, 20.0));
    let before = f.store.get(&f.doc.id).unwrap();
    assert!(f.store.flip_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0, 9], Point::default(), true).is_err());
    assert_eq!(f.store.get(&f.doc.id).unwrap(), before);
    f.store.set_layer(&f.doc.id, f.scene(), f.layer(), None, None, Some(true), None, None, None, None).unwrap();
    assert!(f.store.flip_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0], Point::default(), false).is_err());
    assert!(f.store.measure_shapes(&f.doc.id, f.scene(), f.layer(), 0, &[0]).is_ok());
}

#[test]
fn outlined_symbol_dimensions_scale_continuously_from_the_untransformed_state() {
    let f = Fixture::new();
    let mut artwork = rect(0.0, 0.0, 40.0, 20.0);
    if let Shape::Rect { stroke, width, .. } = &mut artwork { *stroke = "#000000".into(); *width = 2.0; }
    let id = f.symbol("Outlined", artwork);
    f.draw(0, instance(&id, Affine { e: 100.0, f: 100.0, ..Affine::default() }, true));
    let before = f.store.measure_shapes(&f.doc.id, f.scene(), f.layer(), 0, &[0]).unwrap()[0];
    close(before.w, 42.0);
    f.store.transform_shapes(&f.doc.id, f.scene(), f.layer(), 0, vec![0], Point { x: before.x + before.w / 2.0, y: before.y + before.h / 2.0 }, 0.0, 0.0, 80.0 / before.w, 1.0, 0.0).unwrap();
    close(f.store.measure_shapes(&f.doc.id, f.scene(), f.layer(), 0, &[0]).unwrap()[0].w, 80.0);
}

#[test]
fn mirrored_and_skewed_symbols_keep_text_bitmap_and_rig_artwork_finite() {
    let f = Fixture::new();
    let text = serde_json::from_value(serde_json::json!({ "kind":"Text", "x":20,"y":80,"text":"ABC","size":20,"family":"Segoe UI","color":"#000000" })).unwrap();
    let bitmap = serde_json::from_value(serde_json::json!({ "kind":"Bitmap", "x":100,"y":60,"w":30,"h":20,
        "source":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7AAAAABJRU5ErkJggg==" })).unwrap();
    let id = f.symbol("Mixed", Shape::Group { blend: None, children: vec![text, bitmap, Shape::Figure { figure: crate::rig::humanoid(160.0, 80.0, 50.0) }], clip: None, color: None, filters: vec![] });
    let matrix = Affine { a: 1.0, b: 0.2, c: 0.6, d: -1.0, e: 100.0, f: 200.0 };
    f.draw(0, instance(&id, matrix, true));
    let doc = f.store.get(&f.doc.id).unwrap();
    let frame = doc.evaluate(f.scene(), 0).unwrap();
    fn inspect(shape: &Shape, matrices: &mut usize) {
        let bounds = crate::document::shape_bounds(shape);
        assert!([bounds.x, bounds.y, bounds.w, bounds.h].iter().all(|value| value.is_finite()));
        match shape {
            Shape::Group { children, .. } => { for shape in children { inspect(shape, matrices); } }
            Shape::Text { matrix: Some(matrix), .. } | Shape::Bitmap { matrix: Some(matrix), .. } => {
                close(matrix.a, 1.0); close(matrix.c, 0.6); close(matrix.d, -1.0); *matrices += 1;
            }
            Shape::Figure { .. } => panic!("unbaked affine rig"),
            _ => {}
        }
    }
    let mut matrices = 0;
    inspect(&frame.layers[0].shapes[0], &mut matrices);
    assert_eq!(matrices, 2);
}

#[test]
fn symbols_attached_to_bones_expand_without_losing_the_editable_definition() {
    let f = Fixture::new();
    let id = f.symbol("Eye", rect(0.0, 0.0, 10.0, 10.0));
    let mut figure = crate::rig::humanoid(100.0, 100.0, 100.0);
    figure.bones[0].art.push(instance(&id, Affine::default(), true));
    f.draw(0, Shape::Figure { figure });
    let doc = f.store.get(&f.doc.id).unwrap();
    let frame = doc.evaluate(f.scene(), 0).unwrap();
    assert!(matches!(&frame.layers[0].shapes[0], Shape::Figure { figure } if matches!(&figure.bones[0].art[0], Shape::Group { children, .. } if !children.is_empty())));
    assert!(matches!(&doc.scenes[0].layers[0].keys[0].shapes[0], Shape::Figure { figure } if matches!(&figure.bones[0].art[0], Shape::Instance { symbol, .. } if symbol == &id)));
}

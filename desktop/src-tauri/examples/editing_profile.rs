use std::{fs, io::{self, BufReader, BufWriter, Write}, path::Path, time::Instant};
use stickmate_lib::{document::{DocStore, Point, Shape}, fla, xfl, xfl_read};

#[derive(serde::Serialize)]
struct Recovery<'a> {
    document: &'a stickmate_lib::document::Document,
    updated_at: u64,
}

fn report(stage: &str, elapsed_ms: f64, bytes: usize, step: bool) {
    println!("{}", serde_json::json!({ "stage": stage, "elapsed_ms": elapsed_ms, "bytes": bytes }));
    io::stdout().flush().unwrap();
    if step { io::stdin().read_line(&mut String::new()).unwrap(); }
}

fn profile_reply<T: serde::Serialize>(reply: T, started: Instant, step: bool) {
    report("edit", started.elapsed().as_secs_f64() * 1000.0, 0, step);
    let started = Instant::now();
    let response = serde_json::to_vec(&reply).unwrap();
    report("response", started.elapsed().as_secs_f64() * 1000.0, response.len(), step);
    drop(response);
    drop(reply);
    report("settled", 0.0, 0, step);
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut inputs = Vec::new();
    let mut step = false;
    let mut compact = false;
    let mut document = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--step" => step = true,
            "--compact" => compact = true,
            "--document" => document = Some(args.next().expect("document output path is required")),
            _ => inputs.push(arg),
        }
    }
    assert!(document.is_none() || inputs.len() == 1, "document output requires exactly one input");
    for input in inputs {
        let path = Path::new(&input);
        let dir = tempfile::tempdir().unwrap();
        let (id, scene, sound_count, symbol_count) = {
            let members = fla::read_members(&fs::read(path).unwrap()).unwrap();
            let xml = String::from_utf8(fla::member_bytes(&members, xfl::DOM_DOCUMENT).unwrap()).unwrap();
            let doc = xfl_read::parse(&xml, "Profile", &members).unwrap().doc;
            if let Some(output) = &document {
                let mut file = BufWriter::new(fs::File::create(output).unwrap());
                serde_json::to_writer(&mut file, &doc).unwrap();
                file.flush().unwrap();
            }
            let recovery = Recovery { document: &doc, updated_at: 1 };
            let mut file = BufWriter::new(fs::File::create(dir.path().join(format!("{}.json", doc.id))).unwrap());
            serde_json::to_writer(&mut file, &recovery).unwrap();
            file.flush().unwrap();
            (doc.id.clone(), doc.scenes[0].id.clone(), doc.sounds.len(), doc.symbols.len())
        };
        let store = DocStore::load(dir.path().to_path_buf());
        let layer = store.add_layer(&id, &scene, "Timing".into(), None).unwrap().scenes[0].layers[0].id.clone();
        let mut resource_version = compact.then(|| store.get_update(&id).unwrap().resource_version);
        report("ready", 0.0, 0, step);
        for index in 0..3 {
            let started = Instant::now();
            let shape = Shape::Stroke {
                points: vec![Point { x: index as f64, y: 0.0 }, Point { x: index as f64, y: 10.0 }],
                color: "#000000".into(), width: 2.0,
            };
            if compact {
                let reply = store.draw_update(&id, &scene, &layer, 0, shape, resource_version.as_deref()).unwrap();
                resource_version = Some(reply.resource_version.clone());
                profile_reply(reply, started, step);
            } else {
                profile_reply(store.draw(&id, &scene, &layer, 0, shape).unwrap(), started, step);
            }
        }
        let started = Instant::now();
        let undone = store.undo(&id).unwrap();
        assert_eq!(undone.scenes[0].layers[0].keys[0].shapes.len(), 2);
        drop(undone);
        report("undo", started.elapsed().as_secs_f64() * 1000.0, 0, step);
        let started = Instant::now();
        let redone = store.redo(&id).unwrap();
        assert_eq!(redone.scenes[0].layers[0].keys[0].shapes.len(), 3);
        drop(redone);
        report("redo", started.elapsed().as_secs_f64() * 1000.0, 0, step);
        let recovered: serde_json::Value = serde_json::from_reader(BufReader::new(fs::File::open(dir.path().join(format!("{id}.json"))).unwrap())).unwrap();
        assert_eq!(recovered["document"]["scenes"][0]["layers"][0]["keys"][0]["shapes"].as_array().unwrap().len(), 3);
        assert_eq!(recovered["document"]["sounds"].as_array().map_or(0, Vec::len), sound_count);
        assert_eq!(recovered["document"]["symbols"].as_array().unwrap().len(), symbol_count);
        println!("{}", serde_json::json!({ "stage": "verified", "file": path.file_name().unwrap().to_string_lossy() }));
    }
}

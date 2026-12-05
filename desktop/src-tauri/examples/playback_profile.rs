use std::{fs, path::{Path, PathBuf}, time::Instant};
use stickmate_lib::{fla, xfl, xfl_read};

fn length(layers: &[stickmate_lib::document::Layer]) -> u32 {
    layers.iter().map(|layer| layer.length.max(length(&layer.children))).max().unwrap_or(1)
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut inputs = Vec::new();
    let mut sequence = None;
    while let Some(input) = args.next() {
        if input == "--sequence" {
            let start = args.next().expect("sequence start is required").parse::<u32>().expect("sequence start must be a frame number");
            let dir = PathBuf::from(args.next().expect("sequence output directory is required"));
            fs::create_dir_all(&dir).unwrap();
            sequence = Some((start, dir));
        } else {
            inputs.push(input);
        }
    }
    for input in inputs {
        let path = Path::new(&input);
        let members = fla::read_members(&fs::read(path).unwrap()).unwrap();
        let xml = String::from_utf8(fla::member_bytes(&members, xfl::DOM_DOCUMENT).unwrap()).unwrap();
        let imported = xfl_read::parse(&xml, "Profile", &members).unwrap();
        let doc = imported.doc;
        for (scene_index, scene) in doc.scenes.iter().enumerate() {
            let mut timings = Vec::new();
            let mut bytes = 0;
            let mut serialization = 0.0;
            let mut largest = 0;
            for sample in 0..48 {
                let frame = sequence.as_ref().map_or_else(
                    || ((u64::from(length(&scene.layers).saturating_sub(1)) * sample) / 47) as u32,
                    |(start, _)| start.saturating_add(sample as u32),
                );
                if frame >= length(&scene.layers) { break; }
                let started = Instant::now();
                let evaluated = doc.evaluate(&scene.id, frame).unwrap();
                timings.push(started.elapsed().as_secs_f64() * 1000.0);
                let started = Instant::now();
                let json = serde_json::to_vec(&evaluated).unwrap();
                serialization += started.elapsed().as_secs_f64() * 1000.0;
                bytes += json.len();
                if let Some((_, dir)) = &sequence {
                    fs::write(dir.join(format!("scene-{scene_index}-frame-{frame}.json")), &json).unwrap();
                } else if json.len() > largest {
                    largest = json.len();
                    fs::write(std::env::temp_dir().join(format!("stickmate-profile-{}.json", path.file_stem().unwrap().to_string_lossy())), &json).unwrap();
                }
            }
            if timings.is_empty() { continue; }
            timings.sort_by(f64::total_cmp);
            let count = timings.len();
            println!("{} scene={} symbols={} frames={} evaluation_ms_mean={:.2} p95={:.2} max={:.2} serialization_ms_mean={:.2} bytes_per_frame={}", path.display(), scene.name, doc.symbols.len(), count, timings.iter().sum::<f64>() / count as f64, timings[(count * 95 / 100).min(count - 1)], timings[count - 1], serialization / count as f64, bytes / count);
        }
    }
}

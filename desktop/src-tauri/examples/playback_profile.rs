use std::{fs, path::Path, time::Instant};
use stickmate_lib::{fla, xfl, xfl_read};

fn length(layers: &[stickmate_lib::document::Layer]) -> u32 {
    layers.iter().map(|layer| layer.length.max(length(&layer.children))).max().unwrap_or(1)
}

fn main() {
    for input in std::env::args().skip(1) {
        let path = Path::new(&input);
        let members = fla::read_members(&fs::read(path).unwrap()).unwrap();
        let xml = String::from_utf8(fla::member_bytes(&members, xfl::DOM_DOCUMENT).unwrap()).unwrap();
        let imported = xfl_read::parse(&xml, "Profile", &members).unwrap();
        let doc = imported.doc;
        for scene in &doc.scenes {
            let mut timings = Vec::new();
            let mut bytes = 0;
            let mut serialization = 0.0;
            let mut largest = 0;
            for sample in 0..48 {
                let frame = ((u64::from(length(&scene.layers).saturating_sub(1)) * sample) / 47) as u32;
                let started = Instant::now();
                let evaluated = doc.evaluate(&scene.id, frame).unwrap();
                timings.push(started.elapsed().as_secs_f64() * 1000.0);
                let started = Instant::now();
                let json = serde_json::to_vec(&evaluated).unwrap();
                serialization += started.elapsed().as_secs_f64() * 1000.0;
                bytes += json.len();
                if json.len() > largest {
                    largest = json.len();
                    fs::write(std::env::temp_dir().join(format!("stickmate-profile-{}.json", path.file_stem().unwrap().to_string_lossy())), &json).unwrap();
                }
            }
            timings.sort_by(f64::total_cmp);
            println!("{} scene={} symbols={} evaluation_ms_mean={:.2} p95={:.2} max={:.2} serialization_ms_mean={:.2} bytes_per_frame={}", path.display(), scene.name, doc.symbols.len(), timings.iter().sum::<f64>() / 48.0, timings[45], timings[47], serialization / 48.0, bytes / 48);
        }
    }
}

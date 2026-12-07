use std::{fs, io::{BufWriter, Write}, time::Instant};
use stickmate_lib::{document::Document, fla, xfl, xfl_read};

#[derive(serde::Serialize)]
struct Recovery<'a> {
    document: &'a Document,
    updated_at: u64,
}

fn main() {
    for input in std::env::args().skip(1) {
        let doc = {
            let members = fla::read_members(&fs::read(&input).unwrap()).unwrap();
            let xml = String::from_utf8(fla::member_bytes(&members, xfl::DOM_DOCUMENT).unwrap()).unwrap();
            xfl_read::parse(&xml, "Profile", &members).unwrap().doc
        };
        let recovery = Recovery { document: &doc, updated_at: 1 };
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("recovery.json");
        for round in 0..3 {
            let sizes = if round % 2 == 0 { vec![0, 65536, 262144, 1048576, 4194304] } else { vec![4194304, 1048576, 262144, 65536, 0] };
            for size in sizes {
                let started = Instant::now();
                if size == 0 {
                    fs::write(&target, serde_json::to_vec(&recovery).unwrap()).unwrap();
                } else {
                    let mut writer = BufWriter::with_capacity(size, fs::File::create(&target).unwrap());
                    serde_json::to_writer(&mut writer, &recovery).unwrap();
                    writer.flush().unwrap();
                }
                println!("{}", serde_json::json!({ "file": std::path::Path::new(&input).file_name().unwrap().to_string_lossy(), "round": round, "buffer_bytes": size, "elapsed_ms": started.elapsed().as_secs_f64() * 1000.0, "bytes": fs::metadata(&target).unwrap().len() }));
            }
        }
    }
}

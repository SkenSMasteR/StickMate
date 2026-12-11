use std::io::{self, Write};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{ser::SerializeSeq, Serialize};
use serde_json::value::RawValue;

use crate::document::{Document, Layer, Scene, Symbol, SymbolKind, SymbolLayers};
use crate::sound::SoundAsset;

const CACHE_LIMIT: usize = 32 * 1024 * 1024;
const FRAGMENT_LIMIT: usize = 1024 * 1024;
static BUDGET: OnceLock<Arc<Budget>> = OnceLock::new();

struct Budget {
    used: AtomicUsize,
    limit: usize,
}

impl Budget {
    fn new(limit: usize) -> Self { Self { used: AtomicUsize::new(0), limit } }

    fn reserve(self: &Arc<Self>) -> Option<Reservation> {
        let mut used = self.used.load(Ordering::Relaxed);
        loop {
            let bytes = FRAGMENT_LIMIT.min(self.limit.checked_sub(used)?);
            if bytes == 0 { return None; }
            match self.used.compare_exchange_weak(used, used + bytes, Ordering::Relaxed, Ordering::Relaxed) {
                Ok(_) => return Some(Reservation { budget: self.clone(), bytes }),
                Err(actual) => used = actual,
            }
        }
    }
}

struct Reservation {
    budget: Arc<Budget>,
    bytes: usize,
}

impl Reservation {
    fn shrink(&mut self, bytes: usize) {
        self.budget.used.fetch_sub(self.bytes - bytes, Ordering::Relaxed);
        self.bytes = bytes;
    }
}

impl Drop for Reservation {
    fn drop(&mut self) { self.budget.used.fetch_sub(self.bytes, Ordering::Relaxed); }
}

struct Fragment {
    raw: Box<RawValue>,
    _reservation: Reservation,
}

enum CacheState { Empty, Waiting(usize), Skipped, Ready(Fragment) }

pub(crate) struct LayerCache {
    budget: Arc<Budget>,
    state: Mutex<CacheState>,
}

impl Default for LayerCache {
    fn default() -> Self {
        Self { budget: BUDGET.get_or_init(|| Arc::new(Budget::new(CACHE_LIMIT))).clone(), state: Mutex::new(CacheState::Empty) }
    }
}

impl Clone for LayerCache {
    fn clone(&self) -> Self { Self { budget: self.budget.clone(), state: Mutex::new(CacheState::Empty) } }
}

impl std::fmt::Debug for LayerCache {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { formatter.write_str("LayerCache") }
}

impl LayerCache {
    pub(crate) fn clear(&mut self) { self.state = Mutex::new(CacheState::Empty); }

    pub(crate) fn serialize<S: serde::Serializer>(&self, layers: &[Layer], serializer: S) -> Result<S::Ok, S::Error> {
        let Ok(mut state) = self.state.lock() else { return layers.serialize(serializer); };
        let previous_limit = match *state { CacheState::Empty => Some(0), CacheState::Waiting(limit) => Some(limit), _ => None };
        if let Some(previous_limit) = previous_limit {
            if let Some(mut reservation) = self.budget.reserve() {
                let limit = reservation.bytes;
                if limit > previous_limit {
                    let mut buffer = LimitedBuffer { bytes: Vec::new(), limit };
                    if serde_json::to_writer(&mut buffer, layers).is_ok() {
                        let json = String::from_utf8(buffer.bytes).expect("layer JSON is UTF-8");
                        let raw = RawValue::from_string(json).expect("layer JSON is valid");
                        reservation.shrink(raw.get().len());
                        *state = CacheState::Ready(Fragment { raw, _reservation: reservation });
                    } else if limit == FRAGMENT_LIMIT.min(self.budget.limit) {
                        *state = CacheState::Skipped;
                    } else {
                        *state = CacheState::Waiting(limit);
                    }
                }
            }
        }
        match &*state {
            CacheState::Ready(fragment) => fragment.raw.serialize(serializer),
            _ => layers.serialize(serializer),
        }
    }
}

struct LimitedBuffer {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for LimitedBuffer {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let needed = self.bytes.len().checked_add(bytes.len()).filter(|needed| *needed <= self.limit)
            .ok_or_else(|| io::Error::other("recovery cache limit"))?;
        if needed > self.bytes.capacity() {
            let capacity = needed.max(self.bytes.capacity().saturating_mul(2).max(4096)).min(self.limit);
            self.bytes.reserve_exact(capacity - self.bytes.len());
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

#[derive(Serialize)]
struct Snapshot<'a> {
    document: DocumentRef<'a>,
    updated_at: u64,
}

#[derive(Serialize)]
struct DocumentRef<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    sounds: Option<&'a [SoundAsset]>,
    id: &'a str,
    name: &'a str,
    width: u32,
    height: u32,
    fps: u32,
    background: &'a str,
    scenes: &'a [Scene],
    symbols: SymbolsRef<'a>,
}

struct SymbolsRef<'a>(&'a [Symbol]);

impl Serialize for SymbolsRef<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut sequence = serializer.serialize_seq(Some(self.0.len()))?;
        for symbol in self.0 {
            let Symbol { id, name, kind, layers } = symbol;
            sequence.serialize_element(&SymbolRef { id, name, kind, layers: LayersRef(layers) })?;
        }
        sequence.end()
    }
}

#[derive(Serialize)]
struct SymbolRef<'a> {
    id: &'a str,
    name: &'a str,
    kind: &'a SymbolKind,
    layers: LayersRef<'a>,
}

struct LayersRef<'a>(&'a SymbolLayers);

impl Serialize for LayersRef<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        self.0.serialize_recovery(serializer)
    }
}

pub(crate) fn write(writer: impl Write, document: &Document, updated_at: u64) -> serde_json::Result<()> {
    let Document { sounds, id, name, width, height, fps, background, scenes, symbols } = document;
    serde_json::to_writer(writer, &Snapshot { document: DocumentRef {
        sounds: (!sounds.is_empty()).then_some(sounds.as_slice()),
        id, name, width: *width, height: *height, fps: *fps, background, scenes,
        symbols: SymbolsRef(symbols),
    }, updated_at })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{DocStore, Point, Shape};

    struct Cached<'a> { cache: &'a LayerCache, layers: &'a [Layer] }

    impl Serialize for Cached<'_> {
        fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            self.cache.serialize(self.layers, serializer)
        }
    }

    fn cache(budget: &Arc<Budget>) -> LayerCache {
        LayerCache { budget: budget.clone(), state: Mutex::new(CacheState::Empty) }
    }

    fn matches_ordinary(document: &Document) {
        let mut expected = b"{\"document\":".to_vec();
        expected.extend(serde_json::to_vec(document).unwrap());
        expected.extend(b",\"updated_at\":7}");
        let mut actual = Vec::new();
        write(&mut actual, document, 7).unwrap();
        assert_eq!(actual, expected);
        let recovered: serde_json::Value = serde_json::from_slice(&actual).unwrap();
        assert_eq!(serde_json::from_value::<Document>(recovered["document"].clone()).unwrap(), *document);
    }

    #[test]
    fn snapshots_keep_bytes_metadata_and_mutated_artwork_current() {
        let dir = tempfile::tempdir().unwrap();
        let store = DocStore::load(dir.path().to_path_buf());
        let initial = store.create("Quotes \" and 🖌".into(), 321, 123, 37, "#123abc".into()).unwrap();
        matches_ordinary(&initial);
        let mut document = store.create_symbol(&initial.id, "Character".into(), SymbolKind::MovieClip).unwrap();
        let wave = crate::sound::wave(&[0; 4], 44100, 1, 16).unwrap();
        document.sounds.push(SoundAsset { id: "voice".into(), name: "Voice".into(), source: crate::sound::source("wav", &wave).into(),
            sample_rate: 44100, channels: 1, samples: 2 });
        matches_ordinary(&document);
        document.symbols[0].name = "Renamed".into();
        document.symbols[0].kind = SymbolKind::Graphic;
        matches_ordinary(&document);
        document.symbols[0].layers[0].name = "First edit".into();
        matches_ordinary(&document);
        document.symbols[0].layers[0].name = "Unique edit".into();
        matches_ordinary(&document);
        let before = document.clone();
        document.symbols[0].layers[0].keys[0].shapes.push(Shape::Stroke {
            points: vec![Point::default(), Point { x: 10.5, y: 20.25 }], color: "#abcdef".into(), width: 2.5,
        });
        matches_ordinary(&document);
        matches_ordinary(&before);
        assert!(before.symbols[0].layers[0].keys[0].shapes.is_empty());
    }

    #[test]
    fn cached_fragments_release_their_budget_on_clear_and_drop() {
        let budget = Arc::new(Budget::new(64 * 1024));
        let mut first = cache(&budget);
        let layers = vec![Layer::new("Art".into())];
        let expected = serde_json::to_vec(&layers).unwrap();
        assert_eq!(serde_json::to_vec(&Cached { cache: &first, layers: &layers }).unwrap(), expected);
        assert_eq!(budget.used.load(Ordering::Relaxed), expected.len());
        let cloned = first.clone();
        first.clear();
        assert_eq!(budget.used.load(Ordering::Relaxed), 0);
        assert_eq!(serde_json::to_vec(&Cached { cache: &cloned, layers: &layers }).unwrap(), expected);
        assert_eq!(budget.used.load(Ordering::Relaxed), expected.len());
        drop(cloned);
        assert_eq!(budget.used.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn a_full_budget_falls_back_and_can_cache_after_space_returns() {
        let budget = Arc::new(Budget::new(64 * 1024));
        let mut occupied = budget.reserve().unwrap();
        let cache = cache(&budget);
        let layers = vec![Layer::new("Art".into())];
        let expected = serde_json::to_vec(&layers).unwrap();
        assert_eq!(serde_json::to_vec(&Cached { cache: &cache, layers: &layers }).unwrap(), expected);
        assert!(matches!(*cache.state.lock().unwrap(), CacheState::Empty));
        occupied.shrink(budget.limit - 32);
        assert_eq!(serde_json::to_vec(&Cached { cache: &cache, layers: &layers }).unwrap(), expected);
        assert!(matches!(*cache.state.lock().unwrap(), CacheState::Waiting(32)));
        assert_eq!(serde_json::to_vec(&Cached { cache: &cache, layers: &layers }).unwrap(), expected);
        assert!(matches!(*cache.state.lock().unwrap(), CacheState::Waiting(32)));
        drop(occupied);
        assert_eq!(serde_json::to_vec(&Cached { cache: &cache, layers: &layers }).unwrap(), expected);
        assert!(matches!(*cache.state.lock().unwrap(), CacheState::Ready(_)));
        assert_eq!(budget.used.load(Ordering::Relaxed), expected.len());
    }

    #[test]
    fn oversized_fragments_keep_complete_json_without_consuming_the_budget() {
        let budget = Arc::new(Budget::new(32));
        let cache = cache(&budget);
        let layers = vec![Layer::new("Art".into())];
        let expected = serde_json::to_vec(&layers).unwrap();
        assert!(expected.len() > budget.limit);
        for _ in 0..2 {
            assert_eq!(serde_json::to_vec(&Cached { cache: &cache, layers: &layers }).unwrap(), expected);
            assert_eq!(budget.used.load(Ordering::Relaxed), 0);
        }
        assert!(matches!(*cache.state.lock().unwrap(), CacheState::Skipped));
    }

    #[test]
    fn simultaneous_reservations_cannot_exceed_the_budget() {
        let budget = Arc::new(Budget::new(4 * FRAGMENT_LIMIT));
        let threads: Vec<_> = (0..16).map(|_| {
            let budget = budget.clone();
            std::thread::spawn(move || budget.reserve())
        }).collect();
        let reservations: Vec<_> = threads.into_iter().filter_map(|thread| thread.join().unwrap()).collect();
        assert_eq!(reservations.len(), 4);
        assert_eq!(budget.used.load(Ordering::Relaxed), budget.limit);
        drop(reservations);
        assert_eq!(budget.used.load(Ordering::Relaxed), 0);
    }
}

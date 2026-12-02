use std::collections::{HashMap, HashSet};
use serde::{Deserialize, Serialize};
use crate::document::{leaf_count, new_id, reseed_layer, validate_timeline_layers, Document, Keyframe, Layer, Shape, Symbol};
use crate::sound::SoundAsset;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryClip {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source_document: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    symbols: Vec<Symbol>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sounds: Vec<SoundAsset>,
}

fn shape_refs(shapes: &[Shape], symbols: &mut HashSet<String>) {
    for shape in shapes {
        match shape {
            Shape::Instance { symbol, .. } => { symbols.insert(symbol.clone()); }
            Shape::Group { children, clip, .. } => {
                shape_refs(children, symbols);
                if let Some(clip) = clip { shape_refs(clip, symbols); }
            }
            Shape::Figure { figure } => { for bone in &figure.bones { shape_refs(&bone.art, symbols); } }
            _ => {}
        }
    }
}

fn key_refs(keys: &[Keyframe], symbols: &mut HashSet<String>, sounds: &mut HashSet<String>) {
    for key in keys {
        shape_refs(&key.shapes, symbols);
        if let Some(cue) = &key.sound { sounds.insert(cue.sound.clone()); }
    }
}

fn layer_refs(layers: &[Layer], symbols: &mut HashSet<String>, sounds: &mut HashSet<String>) {
    for layer in layers {
        key_refs(&layer.keys, symbols, sounds);
        layer_refs(&layer.children, symbols, sounds);
    }
}

impl LibraryClip {
    pub(crate) fn collect(doc: &Document, shapes: &[Shape], keys: &[Keyframe]) -> Self {
        let mut symbols = HashSet::new();
        let mut sounds = HashSet::new();
        shape_refs(shapes, &mut symbols);
        key_refs(keys, &mut symbols, &mut sounds);
        let mut visited = HashSet::new();
        let mut definitions = Vec::new();
        let lookup: HashMap<_, _> = doc.symbols.iter().map(|symbol| (symbol.id.as_str(), symbol)).collect();
        loop {
            let pending: Vec<_> = symbols.iter().filter(|id| !visited.contains(*id)).cloned().collect();
            if pending.is_empty() { break; }
            for id in pending {
                visited.insert(id.clone());
                if let Some(symbol) = lookup.get(id.as_str()) {
                    layer_refs(&symbol.layers, &mut symbols, &mut sounds);
                    definitions.push((*symbol).clone());
                }
            }
        }
        definitions.sort_by(|a, b| a.id.cmp(&b.id));
        Self { source_document: Some(doc.id.clone()), symbols: definitions,
            sounds: doc.sounds.iter().filter(|sound| sounds.contains(&sound.id)).cloned().collect() }
    }

    pub(crate) fn import(&self, doc: &mut Document) -> Result<LibraryRemap, String> {
        if self.symbols.len() > 4096 || self.sounds.len() > 4096 { return Err("clipboard library is too large".into()); }
        let mut definitions = self.symbols.clone();
        let mut unique = HashSet::new();
        for symbol in &mut definitions {
            if symbol.id.is_empty() || symbol.id.len() > 1024 || symbol.name.len() > 1024 || !unique.insert(symbol.id.clone()) {
                return Err("invalid clipboard symbol".into());
            }
            validate_timeline_layers(&mut symbol.layers)?;
            if leaf_count(&symbol.layers) == 0 { return Err("clipboard symbol has no artwork layer".into()); }
            fn validate(layers: &[Layer]) -> Result<(), String> {
                for layer in layers {
                    if layer.length > 1_000_001 || layer.keys.len() > 100_000 { return Err("clipboard timeline is too large".into()); }
                    for key in &layer.keys {
                        if key.frame > 1_000_000 || key.shapes.len() > 10_000 { return Err("invalid clipboard frame".into()); }
                        if ![key.transform.x, key.transform.y, key.transform.rotation, key.transform.scale, key.transform.opacity].iter().all(|value| value.is_finite()) {
                            return Err("invalid clipboard transform".into());
                        }
                        for shape in &key.shapes { crate::shapes::check_shape(shape)?; }
                        if let Some(sound) = &key.sound { sound.validate()?; }
                    }
                    validate(&layer.children)?;
                }
                Ok(())
            }
            validate(&symbol.layers)?;
        }
        unique.clear();
        for sound in &self.sounds {
            sound.validate()?;
            if !unique.insert(sound.id.clone()) { return Err("duplicate clipboard sound".into()); }
        }
        let same = self.source_document.as_deref() == Some(doc.id.as_str());
        let mut remap = LibraryRemap::default();
        for symbol in &definitions {
            let id = if same { symbol.id.clone() } else { new_id("y") };
            remap.symbols.insert(symbol.id.clone(), id);
        }
        for sound in &self.sounds {
            let id = if same { sound.id.clone() } else { new_id("a") };
            remap.sounds.insert(sound.id.clone(), id.clone());
            if !doc.sounds.iter().any(|existing| existing.id == id) {
                let mut copy = sound.clone(); copy.id = id; doc.sounds.push(copy);
            }
        }
        for mut symbol in definitions {
            symbol.id = remap.symbols[&symbol.id].clone();
            if same && doc.symbols.iter().any(|existing| existing.id == symbol.id) { continue; }
            let base: String = symbol.name.chars().take(450).collect();
            let mut count = 1;
            while doc.symbols.iter().any(|existing| existing.name.to_lowercase() == symbol.name.to_lowercase()) {
                symbol.name = format!("{base} copy {count}"); count += 1;
            }
            for layer in &mut symbol.layers { reseed_layer(layer); }
            remap.layers(&mut symbol.layers);
            doc.symbols.push(symbol);
        }
        Ok(remap)
    }
}

#[derive(Default)]
pub(crate) struct LibraryRemap { symbols: HashMap<String, String>, sounds: HashMap<String, String> }

impl LibraryRemap {
    pub(crate) fn shapes(&self, shapes: &mut [Shape]) {
        for shape in shapes {
            match shape {
                Shape::Instance { symbol, .. } => { if let Some(id) = self.symbols.get(symbol) { *symbol = id.clone(); } }
                Shape::Group { children, clip, .. } => {
                    self.shapes(children);
                    if let Some(clip) = clip { self.shapes(clip); }
                }
                Shape::Figure { figure } => { for bone in &mut figure.bones { self.shapes(&mut bone.art); } }
                _ => {}
            }
        }
    }

    pub(crate) fn keys(&self, keys: &mut [Keyframe]) {
        for key in keys {
            self.shapes(&mut key.shapes);
            if let Some(sound) = &mut key.sound { if let Some(id) = self.sounds.get(&sound.sound) { sound.sound = id.clone(); } }
        }
    }

    fn layers(&self, layers: &mut [Layer]) {
        for layer in layers { self.keys(&mut layer.keys); self.layers(&mut layer.children); }
    }
}

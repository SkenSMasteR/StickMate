use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub struct SoundSource(Arc<SourceData>);

#[derive(Debug)]
enum SourceData {
    Json(Box<serde_json::value::RawValue>),
    Text(Box<str>),
}

impl From<String> for SoundSource {
    fn from(mut source: String) -> Self {
        let data = if source.bytes().any(|byte| byte < 0x20 || byte == b'"' || byte == b'\\') {
            SourceData::Text(source.into_boxed_str())
        } else {
            source.reserve_exact(2);
            source.insert(0, '"');
            source.push('"');
            SourceData::Json(serde_json::value::RawValue::from_string(source).expect("source is a JSON string"))
        };
        Self(Arc::new(data))
    }
}

impl From<&str> for SoundSource {
    fn from(source: &str) -> Self { source.to_string().into() }
}

impl std::ops::Deref for SoundSource {
    type Target = str;
    fn deref(&self) -> &Self::Target {
        match &*self.0 {
            SourceData::Json(raw) => &raw.get()[1..raw.get().len() - 1],
            SourceData::Text(text) => text,
        }
    }
}

impl AsRef<str> for SoundSource {
    fn as_ref(&self) -> &str { self }
}

impl PartialEq for SoundSource {
    fn eq(&self, other: &Self) -> bool { Arc::ptr_eq(&self.0, &other.0) || self.as_ref() == other.as_ref() }
}

impl Serialize for SoundSource {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match &*self.0 {
            SourceData::Json(raw) => raw.serialize(serializer),
            SourceData::Text(text) => text.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for SoundSource {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundAsset {
    pub id: String,
    pub name: String,
    pub source: SoundSource,
    pub sample_rate: u32,
    pub channels: u16,
    pub samples: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SoundSync { Event, Start, Stop, Stream }

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundEnvelopePoint {
    pub mark: u64,
    pub left: u16,
    pub right: u16,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundCue {
    pub sound: String,
    pub sync: SoundSync,
    pub loops: u32,
    pub looping: bool,
    pub in_point: u64,
    pub out_point: Option<u64>,
    pub effect: String,
    pub envelope: Vec<SoundEnvelopePoint>,
}

impl SoundAsset {
    pub fn validate(&self) -> Result<(), String> {
        if self.id.is_empty() || self.id.len() > 1024 || self.name.len() > 1024
            || !(4000..=192000).contains(&self.sample_rate) || !matches!(self.channels, 1 | 2)
            || self.samples == 0 || self.source.len() > 350 * 1024 * 1024 || payload(&self.source).is_none() {
            return Err("sound asset is invalid".into());
        }
        Ok(())
    }
}

impl SoundCue {
    pub fn validate(&self) -> Result<(), String> {
        if self.sound.is_empty() || self.sound.len() > 1024 || self.loops == 0 || self.loops > 32767
            || self.envelope.len() > 16384 || !matches!(self.effect.as_str(), "none" | "left channel" | "right channel" | "fade left to right" | "fade right to left" | "fade in" | "fade out" | "custom") {
            return Err("sound cue is invalid".into());
        }
        Ok(())
    }
}

pub fn source(kind: &str, bytes: &[u8]) -> String {
    format!("data:audio/{kind};base64,{}", STANDARD.encode(bytes))
}

pub fn payload(source: &str) -> Option<Vec<u8>> {
    let (header, data) = source.split_once(',')?;
    matches!(header, "data:audio/wav;base64" | "data:audio/mpeg;base64" | "data:audio/flac;base64" | "data:audio/ogg;base64")
        .then(|| STANDARD.decode(data).ok()).flatten()
}

pub fn wave(pcm: &[u8], sample_rate: u32, channels: u16, bits: u16) -> Option<Vec<u8>> {
    let block = channels.checked_mul(bits / 8)?;
    if !matches!(bits, 8 | 16) || !matches!(channels, 1 | 2) || !(4000..=192000).contains(&sample_rate)
        || pcm.is_empty() || pcm.len() % usize::from(block) != 0 || pcm.len() > 256 * 1024 * 1024 { return None; }
    let length = u32::try_from(pcm.len()).ok()?;
    let mut out = Vec::with_capacity(pcm.len() + 44);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(length + 36 + length % 2).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * u32::from(block)).to_le_bytes());
    out.extend_from_slice(&block.to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&length.to_le_bytes());
    out.extend_from_slice(pcm);
    if length % 2 != 0 { out.push(0); }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_sources_preserve_string_encoding_and_clone_without_copying() {
        let mut values = vec![String::new(), "data:audio/wav;base64,AA+/==".into(),
            "Unicode 🖌 \u{2028}\u{2029}".into(), "slash \\ and quote \"".into(),
            "\"},\"injected\":true".into()];
        values.extend((0u8..32).map(|byte| format!("before{}after", char::from(byte))));
        for value in values {
            let source: SoundSource = value.clone().into();
            assert_eq!(&*source, value);
            assert_eq!(serde_json::to_vec(&source).unwrap(), serde_json::to_vec(&value).unwrap());
            assert_eq!(serde_json::to_string_pretty(&source).unwrap(), serde_json::to_string_pretty(&value).unwrap());
            assert_eq!(serde_json::to_value(&source).unwrap(), serde_json::Value::String(value.clone()));
            let restored: SoundSource = serde_json::from_slice(&serde_json::to_vec(&value).unwrap()).unwrap();
            assert_eq!(restored, source);
            let cloned = source.clone();
            assert_eq!(source.as_ptr(), cloned.as_ptr());
        }
    }

    #[test]
    fn legacy_escaped_sources_decode_and_non_strings_are_rejected() {
        for json in [r#""data:audio/wav;base64,AA\/==""#, r#""\u0061\u002f\u0022\n""#] {
            let expected: String = serde_json::from_str(json).unwrap();
            let source: SoundSource = serde_json::from_str(json).unwrap();
            assert_eq!(&*source, expected);
            assert_eq!(serde_json::to_vec(&source).unwrap(), serde_json::to_vec(&expected).unwrap());
        }
        for json in ["null", "true", "42", "[]", "{}"] {
            assert!(serde_json::from_str::<SoundSource>(json).is_err());
        }
    }

    #[test]
    fn encoded_sources_keep_wave_payloads_and_asset_json_compatible() {
        let pcm = [0, 1, 2, 3];
        let bytes = wave(&pcm, 44100, 1, 16).unwrap();
        let text = source("wav", &bytes);
        let legacy = serde_json::json!({ "id": "voice", "name": "Voice", "source": text,
            "sampleRate": 44100, "channels": 1, "samples": 2 });
        let asset: SoundAsset = serde_json::from_value(legacy.clone()).unwrap();
        asset.validate().unwrap();
        assert_eq!(payload(&asset.source).unwrap(), bytes);
        assert_eq!(serde_json::to_value(&asset).unwrap(), legacy);
        let restored: SoundAsset = serde_json::from_slice(&serde_json::to_vec(&asset).unwrap()).unwrap();
        let decoded = payload(&restored.source).unwrap();
        assert_eq!(wave_data(&decoded), Some((44100, 1, 16, pcm.as_slice())));
    }

    #[test]
    fn wave_header_preserves_sample_rate_channels_and_odd_length_pcm() {
        let bytes = wave(&[0, 128, 255], 11025, 1, 8).unwrap();
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize, bytes.len() - 8);
        assert_eq!(wave_data(&bytes), Some((11025, 1, 8, [0, 128, 255].as_slice())));
        assert!(wave(&[1, 2, 3], 44100, 2, 16).is_none());
        let mut invalid = bytes;
        invalid[22..24].copy_from_slice(&0u16.to_le_bytes());
        assert!(wave_data(&invalid).is_none());
    }
}

pub fn wave_data(bytes: &[u8]) -> Option<(u32, u16, u16, &[u8])> {
    if bytes.get(..4)? != b"RIFF" || bytes.get(8..12)? != b"WAVE" { return None; }
    let mut at = 12usize;
    let mut format = None;
    while at + 8 <= bytes.len() {
        let length = u32::from_le_bytes(bytes[at + 4..at + 8].try_into().ok()?) as usize;
        let body = bytes.get(at + 8..at.checked_add(8 + length)?)?;
        match &bytes[at..at + 4] {
            b"fmt " if length >= 16 && body[..2] == [1, 0] => {
                format = Some((u32::from_le_bytes(body[4..8].try_into().ok()?), u16::from_le_bytes(body[2..4].try_into().ok()?), u16::from_le_bytes(body[14..16].try_into().ok()?)));
            }
            b"data" => {
                let (rate, channels, bits) = format?;
                if !matches!(channels, 1 | 2) || !matches!(bits, 8 | 16) || !(4000..=192000).contains(&rate)
                    || body.len() % usize::from(channels * (bits / 8)) != 0 { return None; }
                return Some((rate, channels, bits, body));
            }
            _ => {}
        }
        at = at.checked_add(8 + length + length % 2)?;
    }
    None
}

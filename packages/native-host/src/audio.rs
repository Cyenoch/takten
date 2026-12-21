//! Pure-Rust software audio mixer with Symphonia decoding (WAV/PCM/OGG/Vorbis/MP3)
//! and CPAL output with graceful silent fallback when no output device is available.

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream, StreamConfig};
use symphonia::core::codecs::audio::AudioDecoderOptions;
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, TrackType};
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;

const DEFAULT_SAMPLE_RATE: u32 = 48_000;
const MAX_BUSES: usize = 32;

/// Decoded interleaved stereo `f32` audio buffer at `sample_rate`.
#[derive(Clone, Debug)]
pub struct SoundBuffer {
    pub sample_rate: u32,
    /// Interleaved stereo frames: `[L0, R0, L1, R1, ...]`.
    pub samples: Arc<[f32]>,
    pub is_stream: bool,
}

impl SoundBuffer {
    #[inline]
    pub fn frame_count(&self) -> usize {
        self.samples.len() / 2
    }

    #[inline]
    pub fn duration_sec(&self) -> f32 {
        if self.sample_rate == 0 {
            0.0
        } else {
            self.frame_count() as f32 / self.sample_rate as f32
        }
    }
}

/// Linearly ramped scalar parameter.
#[derive(Clone, Copy, Debug)]
struct Ramp {
    current: f32,
    target: f32,
    step: f32,
    remaining: u32,
}

impl Ramp {
    fn new(value: f32) -> Self {
        Self {
            current: value,
            target: value,
            step: 0.0,
            remaining: 0,
        }
    }

    fn set(&mut self, target: f32, seconds: f32, sample_rate: u32) {
        if !seconds.is_finite() || seconds <= 0.0 || sample_rate == 0 {
            self.current = target;
            self.target = target;
            self.step = 0.0;
            self.remaining = 0;
            return;
        }
        let frames = (seconds * sample_rate as f32).round().max(1.0) as u32;
        self.target = target;
        self.step = (target - self.current) / frames as f32;
        self.remaining = frames;
    }

    #[inline]
    fn next(&mut self) -> f32 {
        if self.remaining > 0 {
            self.current += self.step;
            self.remaining -= 1;
            if self.remaining == 0 {
                self.current = self.target;
            }
        }
        self.current
    }
}

#[derive(Clone, Copy, Debug)]
struct BusState {
    gain: Ramp,
}

impl Default for BusState {
    fn default() -> Self {
        Self {
            gain: Ramp::new(1.0),
        }
    }
}

#[derive(Clone, Debug)]
struct Voice {
    sound: SoundBuffer,
    bus_id: usize,
    frame_pos: f64,
    volume: Ramp,
    pan: Ramp,
    pitch: Ramp,
    fade: Ramp,
    stopping: bool,
    looping: bool,
}

/// Self-contained stereo f32 mixer decoupled from hardware I/O for deterministic unit testing.
pub struct Mixer {
    sample_rate: u32,
    suspended: bool,
    sounds: HashMap<u32, SoundBuffer>,
    voices: HashMap<u32, Voice>,
    buses: Vec<BusState>,
    finished_scratch: Vec<u32>,
}

impl Mixer {
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        Self {
            sample_rate: sr,
            suspended: false,
            sounds: HashMap::new(),
            voices: HashMap::new(),
            buses: vec![BusState::default(); MAX_BUSES],
            finished_scratch: Vec::with_capacity(64),
        }
    }

    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    pub fn insert_sound(&mut self, sound_id: u32, buffer: SoundBuffer) {
        self.sounds.insert(sound_id, buffer);
    }

    pub fn remove_sound(&mut self, sound_id: u32) {
        self.sounds.remove(&sound_id);
    }

    pub fn play(
        &mut self,
        voice_id: u32,
        sound_id: u32,
        bus_id: u32,
        volume: f32,
        pan: f32,
        pitch: f32,
        looping: bool,
        fade_sec: f32,
    ) -> Result<(), String> {
        let Some(sound) = self.sounds.get(&sound_id).cloned() else {
            return Err(format!("sound id {sound_id} is not loaded"));
        };
        let bus = (bus_id as usize).min(MAX_BUSES - 1);
        let init_fade = if fade_sec > 0.0 { 0.0 } else { 1.0 };
        let mut fade = Ramp::new(init_fade);
        if fade_sec > 0.0 {
            fade.set(1.0, fade_sec, self.sample_rate);
        }
        self.voices.insert(
            voice_id,
            Voice {
                sound,
                bus_id: bus,
                frame_pos: 0.0,
                volume: Ramp::new(volume.max(0.0)),
                pan: Ramp::new(pan.clamp(-1.0, 1.0)),
                pitch: Ramp::new(pitch.clamp(0.01, 16.0)),
                fade,
                stopping: false,
                looping,
            },
        );
        Ok(())
    }

    pub fn set_voice(&mut self, voice_id: u32, volume: f32, pan: f32, pitch: f32, seconds: f32) {
        if let Some(voice) = self.voices.get_mut(&voice_id) {
            voice.volume.set(volume.max(0.0), seconds, self.sample_rate);
            voice
                .pan
                .set(pan.clamp(-1.0, 1.0), seconds, self.sample_rate);
            voice
                .pitch
                .set(pitch.clamp(0.01, 16.0), seconds, self.sample_rate);
        }
    }

    pub fn stop_voice(&mut self, voice_id: u32, fade_sec: f32) {
        if fade_sec <= 0.0 || !fade_sec.is_finite() {
            self.voices.remove(&voice_id);
            return;
        }
        if let Some(voice) = self.voices.get_mut(&voice_id) {
            voice.stopping = true;
            voice.fade.set(0.0, fade_sec, self.sample_rate);
        }
    }

    pub fn seek_voice(&mut self, voice_id: u32, seconds: f32) {
        if let Some(voice) = self.voices.get_mut(&voice_id) {
            let frames = voice.sound.frame_count();
            if frames == 0 {
                voice.frame_pos = 0.0;
                return;
            }
            let target = (seconds.max(0.0) as f64) * voice.sound.sample_rate as f64;
            voice.frame_pos = if voice.looping {
                target % frames as f64
            } else {
                target.min(frames as f64)
            };
        }
    }

    pub fn voice_pos(&self, voice_id: u32) -> f32 {
        let Some(voice) = self.voices.get(&voice_id) else {
            return 0.0;
        };
        if voice.sound.sample_rate == 0 {
            return 0.0;
        }
        (voice.frame_pos / voice.sound.sample_rate as f64) as f32
    }

    pub fn set_bus_gain(&mut self, bus_id: u32, gain: f32, seconds: f32) {
        let idx = (bus_id as usize).min(MAX_BUSES - 1);
        self.buses[idx]
            .gain
            .set(gain.max(0.0), seconds, self.sample_rate);
    }

    pub fn set_suspended(&mut self, suspended: bool) {
        self.suspended = suspended;
    }

    pub fn active_voice_count(&self) -> usize {
        self.voices.len()
    }

    /// Mixes interleaved output frames for `channels` output channels (clamped to [-1.0, 1.0]).
    pub fn render(&mut self, out: &mut [f32], channels: usize) {
        out.fill(0.0);
        if channels == 0 || self.suspended {
            return;
        }
        let frames = out.len() / channels;
        let out_sr = self.sample_rate as f64;

        self.finished_scratch.clear();
        for f in 0..frames {
            let master_gain = self.buses[0].gain.next();
            let mut bus_gains = [1.0f32; MAX_BUSES];
            bus_gains[0] = master_gain;
            for b in 1..MAX_BUSES {
                bus_gains[b] = self.buses[b].gain.next() * master_gain;
            }

            let mut mix_l = 0.0f32;
            let mut mix_r = 0.0f32;
            for (&voice_id, voice) in self.voices.iter_mut() {
                let frame_count = voice.sound.frame_count();
                if frame_count == 0 {
                    self.finished_scratch.push(voice_id);
                    continue;
                }

                let vol = voice.volume.next();
                let pan = voice.pan.next();
                let pitch = voice.pitch.next();
                let fade = voice.fade.next();

                if voice.stopping && voice.fade.remaining == 0 && fade <= 0.0001 {
                    self.finished_scratch.push(voice_id);
                    continue;
                }

                let pos = voice.frame_pos;
                let idx0 = pos.floor() as usize;
                if idx0 >= frame_count {
                    self.finished_scratch.push(voice_id);
                    continue;
                }
                let frac = (pos - idx0 as f64) as f32;
                let idx1 = if idx0 + 1 < frame_count {
                    idx0 + 1
                } else if voice.looping {
                    0
                } else {
                    idx0
                };

                let s0_l = voice.sound.samples[idx0 * 2];
                let s0_r = voice.sound.samples[idx0 * 2 + 1];
                let s1_l = voice.sound.samples[idx1 * 2];
                let s1_r = voice.sound.samples[idx1 * 2 + 1];
                let sample_l = s0_l + (s1_l - s0_l) * frac;
                let sample_r = s0_r + (s1_r - s0_r) * frac;

                // Equal-power stereo pan law over [-1, 1].
                let angle = (pan + 1.0) * 0.25 * std::f32::consts::PI;
                let gain_l = angle.cos() * std::f32::consts::SQRT_2;
                let gain_r = angle.sin() * std::f32::consts::SQRT_2;
                let total = vol * fade * bus_gains[voice.bus_id];

                mix_l += sample_l * gain_l * total;
                mix_r += sample_r * gain_r * total;

                let step = (voice.sound.sample_rate as f64 / out_sr) * pitch as f64;
                voice.frame_pos += step;
                if voice.frame_pos >= frame_count as f64 {
                    if voice.looping {
                        voice.frame_pos %= frame_count as f64;
                    } else {
                        self.finished_scratch.push(voice_id);
                    }
                }
            }

            if !self.finished_scratch.is_empty() {
                for id in self.finished_scratch.drain(..) {
                    self.voices.remove(&id);
                }
            }

            let base = f * channels;
            if channels == 1 {
                out[base] = ((mix_l + mix_r) * 0.5).clamp(-1.0, 1.0);
            } else {
                out[base] = mix_l.clamp(-1.0, 1.0);
                out[base + 1] = mix_r.clamp(-1.0, 1.0);
                for ch in 2..channels {
                    out[base + ch] = 0.0;
                }
            }
        }
    }
}

/// Decodes encoded audio bytes (WAV/PCM, OGG/Vorbis, MP3) into interleaved stereo `f32`.
pub fn decode_audio_bytes(bytes: &[u8], is_stream: bool) -> Result<SoundBuffer, String> {
    if bytes.is_empty() {
        return Err("audio buffer is empty".to_string());
    }
    let cursor = Cursor::new(bytes.to_vec());
    let mss = MediaSourceStream::new(Box::new(cursor), Default::default());
    let hint = Hint::new();

    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| format!("failed to probe audio format: {e}"))?;

    let track = format
        .default_track(TrackType::Audio)
        .ok_or_else(|| "no playable audio track found".to_string())?;
    let track_id = track.id;
    let audio_params = track
        .codec_params
        .as_ref()
        .and_then(|p| p.audio())
        .ok_or_else(|| "audio track missing codec parameters".to_string())?;
    let sample_rate = audio_params.sample_rate.unwrap_or(DEFAULT_SAMPLE_RATE);

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(audio_params, &AudioDecoderOptions::default())
        .map_err(|e| format!("failed to create audio decoder: {e}"))?;

    let mut stereo_samples: Vec<f32> = Vec::new();
    let mut interleaved: Vec<f32> = Vec::new();

    loop {
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(SymphoniaError::IoError(err))
                if err.kind() == std::io::ErrorKind::UnexpectedEof =>
            {
                break;
            }
            Err(SymphoniaError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(err) => return Err(format!("audio demux error: {err}")),
        };
        if packet.track_id != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SymphoniaError::DecodeError(_)) => continue,
            Err(err) => return Err(format!("audio decode error: {err}")),
        };
        let channels = decoded.spec().channels().count();
        let frames = decoded.frames();
        if channels == 0 || frames == 0 {
            continue;
        }
        interleaved.resize(frames * channels, 0.0);
        decoded.copy_to_slice_interleaved(&mut interleaved);
        stereo_samples.reserve(frames * 2);
        for f in 0..frames {
            let base = f * channels;
            if channels == 1 {
                let s = interleaved[base];
                stereo_samples.push(s);
                stereo_samples.push(s);
            } else {
                stereo_samples.push(interleaved[base]);
                stereo_samples.push(interleaved[base + 1]);
            }
        }
    }

    Ok(SoundBuffer {
        sample_rate,
        samples: stereo_samples.into(),
        is_stream,
    })
}

/// Hardware-backed audio engine with silent fallback if no output device is available.
pub struct AudioEngine {
    mixer: Arc<Mutex<Mixer>>,
    _stream: Option<Stream>,
    pub device_available: bool,
}

impl AudioEngine {
    pub fn init() -> Result<Self, String> {
        let host = cpal::default_host();
        let Some(device) = host.default_output_device() else {
            return Ok(Self {
                mixer: Arc::new(Mutex::new(Mixer::new(DEFAULT_SAMPLE_RATE))),
                _stream: None,
                device_available: false,
            });
        };
        let Ok(supported) = device.default_output_config() else {
            return Ok(Self {
                mixer: Arc::new(Mutex::new(Mixer::new(DEFAULT_SAMPLE_RATE))),
                _stream: None,
                device_available: false,
            });
        };
        let sample_rate = supported.sample_rate();
        let channels = supported.channels() as usize;
        let config: StreamConfig = supported.clone().into();
        let mixer = Arc::new(Mutex::new(Mixer::new(sample_rate)));
        let mixer_cb = Arc::clone(&mixer);
        let err_fn = |err| {
            eprintln!("[takten_native] audio stream error: {err}");
        };

        let stream_res = match supported.sample_format() {
            SampleFormat::F32 => device.build_output_stream(
                config,
                move |data: &mut [f32], _| {
                    if let Ok(mut m) = mixer_cb.try_lock() {
                        m.render(data, channels);
                    } else {
                        data.fill(0.0);
                    }
                },
                err_fn,
                None,
            ),
            SampleFormat::I16 => {
                let mut tmp = Vec::<f32>::with_capacity(4096);
                device.build_output_stream(
                    config,
                    move |data: &mut [i16], _| {
                        if tmp.len() < data.len() {
                            tmp.resize(data.len(), 0.0);
                        }
                        let buf = &mut tmp[..data.len()];
                        if let Ok(mut m) = mixer_cb.try_lock() {
                            m.render(buf, channels);
                            for (dst, &src) in data.iter_mut().zip(buf.iter()) {
                                *dst = (src * i16::MAX as f32) as i16;
                            }
                        } else {
                            data.fill(0);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            SampleFormat::U16 => {
                let mut tmp = Vec::<f32>::with_capacity(4096);
                device.build_output_stream(
                    config,
                    move |data: &mut [u16], _| {
                        if tmp.len() < data.len() {
                            tmp.resize(data.len(), 0.0);
                        }
                        let buf = &mut tmp[..data.len()];
                        if let Ok(mut m) = mixer_cb.try_lock() {
                            m.render(buf, channels);
                            for (dst, &src) in data.iter_mut().zip(buf.iter()) {
                                *dst = ((src * 0.5 + 0.5) * u16::MAX as f32) as u16;
                            }
                        } else {
                            data.fill((0.5 * u16::MAX as f32) as u16);
                        }
                    },
                    err_fn,
                    None,
                )
            }
            _ => {
                return Ok(Self {
                    mixer,
                    _stream: None,
                    device_available: false,
                });
            }
        };

        match stream_res {
            Ok(stream) => {
                if stream.play().is_ok() {
                    Ok(Self {
                        mixer,
                        _stream: Some(stream),
                        device_available: true,
                    })
                } else {
                    Ok(Self {
                        mixer,
                        _stream: None,
                        device_available: false,
                    })
                }
            }
            Err(_) => Ok(Self {
                mixer,
                _stream: None,
                device_available: false,
            }),
        }
    }

    pub fn load_bytes(&self, sound_id: u32, bytes: &[u8], is_stream: bool) -> Result<(), String> {
        let buffer = decode_audio_bytes(bytes, is_stream)?;
        let mut mixer = self
            .mixer
            .lock()
            .map_err(|_| "audio mixer mutex poisoned".to_string())?;
        mixer.insert_sound(sound_id, buffer);
        Ok(())
    }

    pub fn unload(&self, sound_id: u32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.remove_sound(sound_id);
        }
    }

    pub fn play(
        &self,
        voice_id: u32,
        sound_id: u32,
        bus_id: u32,
        volume: f32,
        pan: f32,
        pitch: f32,
        looping: bool,
        fade_sec: f32,
    ) -> Result<(), String> {
        let mut mixer = self
            .mixer
            .lock()
            .map_err(|_| "audio mixer mutex poisoned".to_string())?;
        mixer.play(voice_id, sound_id, bus_id, volume, pan, pitch, looping, fade_sec)
    }

    pub fn set_voice(&self, voice_id: u32, volume: f32, pan: f32, pitch: f32, seconds: f32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.set_voice(voice_id, volume, pan, pitch, seconds);
        }
    }

    pub fn stop_voice(&self, voice_id: u32, fade_sec: f32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.stop_voice(voice_id, fade_sec);
        }
    }

    pub fn seek_voice(&self, voice_id: u32, seconds: f32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.seek_voice(voice_id, seconds);
        }
    }

    pub fn voice_pos(&self, voice_id: u32) -> f32 {
        self.mixer
            .lock()
            .map(|m| m.voice_pos(voice_id))
            .unwrap_or(0.0)
    }

    pub fn set_bus_gain(&self, bus_id: u32, gain: f32, seconds: f32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.set_bus_gain(bus_id, gain, seconds);
        }
    }

    pub fn set_suspended(&self, suspended: bool) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.set_suspended(suspended);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn constant_sound(sr: u32, frames: usize, value: f32) -> SoundBuffer {
        let mut samples = Vec::with_capacity(frames * 2);
        for _ in 0..frames {
            samples.push(value);
            samples.push(value);
        }
        SoundBuffer {
            sample_rate: sr,
            samples: samples.into(),
            is_stream: false,
        }
    }

    #[test]
    fn mixer_applies_bus_and_master_gain() {
        let mut mixer = Mixer::new(48_000);
        mixer.insert_sound(1, constant_sound(48_000, 128, 0.5));
        mixer.set_bus_gain(0, 0.5, 0.0);
        mixer.set_bus_gain(1, 0.5, 0.0);
        mixer.play(10, 1, 1, 1.0, 0.0, 1.0, false, 0.0).unwrap();

        let mut out = vec![0.0f32; 16];
        mixer.render(&mut out, 2);
        // Center pan equal-power gain is ~1.0; 0.5 * 0.5 * 0.5 = 0.125.
        assert!((out[0] - 0.125).abs() < 1e-3, "got {}", out[0]);
        assert!((out[1] - 0.125).abs() < 1e-3, "got {}", out[1]);
    }

    #[test]
    fn mixer_fade_out_stops_and_removes_voice() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 10_000, 0.8));
        mixer.play(1, 1, 0, 1.0, 0.0, 1.0, true, 0.0).unwrap();
        mixer.stop_voice(1, 0.01); // 100 frames

        let mut out = vec![0.0f32; 400]; // 200 stereo frames
        mixer.render(&mut out, 2);
        assert_eq!(mixer.active_voice_count(), 0);
        assert!(out[0] > 0.7);
        assert_eq!(out[398], 0.0);
    }

    #[test]
    fn mixer_fade_out_continues_after_remove_sound() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 10_000, 0.8));
        mixer.play(1, 1, 0, 1.0, 0.0, 1.0, true, 0.0).unwrap();
        mixer.stop_voice(1, 0.01); // 100 frames
        mixer.remove_sound(1);

        let mut out = vec![0.0f32; 400]; // 200 stereo frames
        mixer.render(&mut out, 2);
        assert_eq!(mixer.active_voice_count(), 0);
        assert!(out[0] > 0.7, "expected non-zero fading start sample, got {}", out[0]);
        assert!(out[100] > 0.2, "expected non-zero mid-fade sample, got {}", out[100]);
        assert_eq!(out[398], 0.0);
    }

    #[test]
    fn mixer_loops_seek_and_reports_position() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 100, 0.5));
        mixer.play(7, 1, 0, 1.0, 0.0, 1.0, true, 0.0).unwrap();
        mixer.seek_voice(7, 0.008); // frame 80
        assert!((mixer.voice_pos(7) - 0.008).abs() < 1e-4);

        let mut out = vec![0.0f32; 80]; // 40 frames -> wraps to frame 20
        mixer.render(&mut out, 2);
        assert!((mixer.voice_pos(7) - 0.002).abs() < 1e-4);
    }

    #[test]
    fn mixer_suspension_outputs_silence() {
        let mut mixer = Mixer::new(48_000);
        mixer.insert_sound(1, constant_sound(48_000, 128, 0.9));
        mixer.play(1, 1, 0, 1.0, 0.0, 1.0, false, 0.0).unwrap();
        mixer.set_suspended(true);

        let mut out = vec![1.0f32; 16];
        mixer.render(&mut out, 2);
        assert!(out.iter().all(|&s| s == 0.0));
    }

    #[test]
    fn decodes_minimal_pcm_wav() {
        let sr: u32 = 8_000;
        let frames: u32 = 16;
        let data_len = frames * 2; // mono i16
        let mut wav = Vec::with_capacity(44 + data_len as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&sr.to_le_bytes());
        wav.extend_from_slice(&(sr * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for _ in 0..frames {
            wav.extend_from_slice(&16384i16.to_le_bytes());
        }

        let buf = decode_audio_bytes(&wav, false).expect("wav decode should succeed");
        assert_eq!(buf.sample_rate, sr);
        assert_eq!(buf.frame_count(), frames as usize);
        assert!((buf.samples[0] - 0.5).abs() < 1e-2);
    }
}

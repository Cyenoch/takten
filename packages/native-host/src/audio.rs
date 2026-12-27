//! Pure-Rust software audio mixer with Symphonia decoding (WAV/PCM/OGG/Vorbis/MP3)
//! and CPAL output.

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

mod effects;

const DEFAULT_SAMPLE_RATE: u32 = 48_000;
const MAX_BUSES: usize = 256;

#[inline]
fn sanitize_gain(value: f32) -> f32 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

#[inline]
fn sanitize_pan(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

#[inline]
fn sanitize_pitch(value: f32) -> f32 {
    if value.is_finite() && value > 0.0 {
        value.clamp(0.01, 16.0)
    } else {
        1.0
    }
}

#[inline]
fn sanitize_seconds(value: f32) -> f32 {
    if value.is_finite() && value > 0.0 {
        value
    } else {
        0.0
    }
}

/// Decoded interleaved stereo `f32` audio buffer at `sample_rate`.
#[derive(Clone, Debug)]
pub struct SoundBuffer {
    pub sample_rate: u32,
    /// Interleaved stereo frames: `[L0, R0, L1, R1, ...]`.
    pub samples: Arc<[f32]>,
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
        if !target.is_finite() {
            return;
        }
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

struct BusState {
    gain: Ramp,
    parent: usize,
    input: [f32; 2],
    effects: effects::Effects,
}

impl Default for BusState {
    fn default() -> Self {
        Self {
            gain: Ramp::new(1.0),
            parent: 0,
            input: [0.0; 2],
            effects: effects::Effects::default(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct VoiceStart {
    pub bus_id: u32,
    pub volume: f32,
    pub pan: f32,
    pub pitch: f32,
    pub looping: bool,
    pub fade_sec: f32,
    pub from_sec: f32,
    pub loop_start_sec: f32,
    pub end_sec: f32,
}

#[derive(Clone, Debug)]
struct Voice {
    sound: SoundBuffer,
    bus_id: usize,
    frame_pos: f64,
    loop_start_frame: f64,
    end_frame: f64,
    volume: Ramp,
    pan: Ramp,
    pitch: Ramp,
    fade: Ramp,
    stopping: bool,
    stop_delay_frames: u32,
    pending_stop_fade_sec: f32,
    looping: bool,
}

/// Self-contained stereo f32 mixer decoupled from hardware I/O for deterministic unit testing.
pub struct Mixer {
    sample_rate: u32,
    suspended: bool,
    sounds: HashMap<u32, SoundBuffer>,
    voices: HashMap<u32, Voice>,
    buses: Vec<BusState>,
    finished_scratch: Vec<(u32, bool)>,
    finished_voices: Vec<u32>,
}

impl Mixer {
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8_000);
        Self {
            sample_rate: sr,
            suspended: false,
            sounds: HashMap::new(),
            voices: HashMap::new(),
            buses: vec![BusState::default()],
            finished_scratch: Vec::with_capacity(64),
            finished_voices: Vec::with_capacity(64),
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

    /// Returns decoded sound duration in seconds, or `-1.0` if `sound_id` is not loaded.
    pub fn sound_duration(&self, sound_id: u32) -> f32 {
        self.sounds
            .get(&sound_id)
            .map(SoundBuffer::duration_sec)
            .unwrap_or(-1.0)
    }

    /// Drains naturally finished voice IDs into `out`, returning the number of IDs written.
    pub fn drain_finished_voices(&mut self, out: &mut [u32]) -> usize {
        let count = out.len().min(self.finished_voices.len());
        if count == 0 {
            return 0;
        }
        for (dst, id) in out.iter_mut().zip(self.finished_voices.drain(..count)) {
            *dst = id;
        }
        count
    }

    fn bus(&mut self, index: usize) -> &mut BusState {
        if index >= self.buses.len() {
            self.buses.resize_with(index + 1, BusState::default);
        }
        &mut self.buses[index]
    }

    /// Sets the parent bus for `bus_id` (`0 < bus_id < MAX_BUSES`, `parent_id < bus_id`).
    pub fn set_bus_parent(&mut self, bus_id: u32, parent_id: u32) {
        let idx = bus_id as usize;
        let parent = parent_id as usize;
        if idx > 0 && idx < MAX_BUSES && parent < idx {
            self.bus(idx).parent = parent;
        }
    }

    pub fn play(&mut self, voice_id: u32, sound_id: u32, start: VoiceStart) -> Result<(), String> {
        let Some(sound) = self.sounds.get(&sound_id).cloned() else {
            return Err(format!("sound id {sound_id} is not loaded"));
        };
        let sample_rate = sound.sample_rate as f64;
        let frame_count = sound.frame_count() as f64;
        let end_frame = if start.end_sec.is_finite() && start.end_sec > 0.0 {
            (start.end_sec as f64 * sample_rate).min(frame_count)
        } else {
            frame_count
        };
        let loop_start_frame =
            (sanitize_seconds(start.loop_start_sec) as f64 * sample_rate).min(end_frame);
        let bus = (start.bus_id as usize).min(MAX_BUSES - 1);
        self.bus(bus);
        let safe_fade = sanitize_seconds(start.fade_sec);
        let init_fade = if safe_fade > 0.0 { 0.0 } else { 1.0 };
        let mut fade = Ramp::new(init_fade);
        if safe_fade > 0.0 {
            fade.set(1.0, safe_fade, self.sample_rate);
        }
        self.voices.insert(
            voice_id,
            Voice {
                sound,
                bus_id: bus,
                frame_pos: 0.0,
                loop_start_frame,
                end_frame,
                volume: Ramp::new(sanitize_gain(start.volume)),
                pan: Ramp::new(sanitize_pan(start.pan)),
                pitch: Ramp::new(sanitize_pitch(start.pitch)),
                fade,
                stopping: false,
                stop_delay_frames: 0,
                pending_stop_fade_sec: 0.0,
                looping: start.looping,
            },
        );
        if start.from_sec > 0.0 {
            self.seek_voice(voice_id, start.from_sec);
        }
        Ok(())
    }

    pub fn set_voice(&mut self, voice_id: u32, volume: f32, pan: f32, pitch: f32, seconds: f32) {
        if let Some(voice) = self.voices.get_mut(&voice_id) {
            let safe_sec = sanitize_seconds(seconds);
            voice
                .volume
                .set(sanitize_gain(volume), safe_sec, self.sample_rate);
            voice.pan.set(sanitize_pan(pan), safe_sec, self.sample_rate);
            voice
                .pitch
                .set(sanitize_pitch(pitch), safe_sec, self.sample_rate);
        }
    }

    pub fn stop_voice(&mut self, voice_id: u32, fade_sec: f32, delay_sec: f32) {
        // A pause can reuse this ID before the next poll sees its natural completion.
        self.finished_voices.retain(|&id| id != voice_id);
        let safe_delay = sanitize_seconds(delay_sec);
        let safe_fade = sanitize_seconds(fade_sec);
        if safe_delay > 0.0 {
            if let Some(voice) = self.voices.get_mut(&voice_id) {
                let delay_frames = (safe_delay * self.sample_rate as f32).round().max(1.0) as u32;
                voice.stop_delay_frames = delay_frames;
                voice.pending_stop_fade_sec = safe_fade;
            }
            return;
        }
        if safe_fade <= 0.0 {
            self.voices.remove(&voice_id);
            return;
        }
        if let Some(voice) = self.voices.get_mut(&voice_id) {
            voice.stop_delay_frames = 0;
            voice.stopping = true;
            voice.fade.set(0.0, safe_fade, self.sample_rate);
        }
    }

    pub fn seek_voice(&mut self, voice_id: u32, seconds: f32) {
        if let Some(voice) = self.voices.get_mut(&voice_id) {
            let frames = voice.sound.frame_count();
            if frames == 0 {
                voice.frame_pos = 0.0;
                return;
            }
            let target = (sanitize_seconds(seconds) as f64) * voice.sound.sample_rate as f64;
            let limit = voice.end_frame.min(frames as f64);
            voice.frame_pos = if voice.looping {
                let loop_start = voice.loop_start_frame.min(limit);
                let loop_len = limit - loop_start;
                if target >= limit && loop_len > 0.0 {
                    loop_start + ((target - loop_start) % loop_len)
                } else {
                    target.min(limit)
                }
            } else {
                target.min(limit)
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
        let sample_rate = self.sample_rate;
        self.bus(idx)
            .gain
            .set(sanitize_gain(gain), sanitize_seconds(seconds), sample_rate);
    }

    pub fn set_bus_effects(
        &mut self,
        bus_id: u32,
        records: &[f32],
        seconds: f32,
    ) -> Result<(), String> {
        let index = bus_id as usize;
        if index >= MAX_BUSES {
            return Err(format!("audio bus {bus_id} is out of range"));
        }
        let sample_rate = self.sample_rate;
        self.bus(index).effects.set(records, seconds, sample_rate)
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
            for (&voice_id, voice) in self.voices.iter_mut() {
                if voice.stop_delay_frames > 0 {
                    voice.stop_delay_frames -= 1;
                    if voice.stop_delay_frames == 0 {
                        if voice.pending_stop_fade_sec <= 0.0 {
                            self.finished_scratch.push((voice_id, false));
                            continue;
                        }
                        voice.stopping = true;
                        voice
                            .fade
                            .set(0.0, voice.pending_stop_fade_sec, self.sample_rate);
                    }
                }

                let frame_count = voice.sound.frame_count();
                if frame_count == 0 {
                    self.finished_scratch.push((voice_id, !voice.stopping));
                    continue;
                }

                let vol = voice.volume.next();
                let pan = voice.pan.next();
                let pitch = voice.pitch.next();
                let fade = voice.fade.next();

                if voice.stopping && voice.fade.remaining == 0 && fade <= 0.0001 {
                    self.finished_scratch.push((voice_id, false));
                    continue;
                }

                let end_frame = voice.end_frame.min(frame_count as f64);
                let pos = voice.frame_pos;
                if !pos.is_finite() || pos < 0.0 {
                    self.finished_scratch.push((voice_id, !voice.stopping));
                    continue;
                }
                let idx0 = pos.floor() as usize;
                if idx0 >= frame_count || (!voice.looping && pos >= end_frame) {
                    self.finished_scratch.push((voice_id, !voice.stopping));
                    continue;
                }
                let frac = (pos - idx0 as f64) as f32;
                let loop_start = voice.loop_start_frame.min(end_frame);
                let loop_len = end_frame - loop_start;
                let idx1 = if (idx0 + 1) < frame_count && ((idx0 + 1) as f64) < end_frame {
                    idx0 + 1
                } else if voice.looping && loop_len > 0.0 {
                    (loop_start.floor() as usize).min(frame_count - 1)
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
                let total = vol * fade;
                let bus = &mut self.buses[voice.bus_id];
                bus.input[0] += sample_l * gain_l * total;
                bus.input[1] += sample_r * gain_r * total;

                let step = (voice.sound.sample_rate as f64 / out_sr) * pitch as f64;
                voice.frame_pos += step;
                if voice.frame_pos >= end_frame {
                    if voice.looping {
                        if loop_len > 0.0 {
                            voice.frame_pos =
                                loop_start + ((voice.frame_pos - loop_start) % loop_len);
                        } else {
                            voice.frame_pos = 0.0;
                        }
                    } else {
                        self.finished_scratch.push((voice_id, !voice.stopping));
                    }
                }
            }

            if !self.finished_scratch.is_empty() {
                for (id, notify) in self.finished_scratch.drain(..) {
                    if let Some(voice) = self.voices.remove(&id)
                        && notify
                        && voice.stop_delay_frames == 0
                    {
                        self.finished_voices.push(id);
                    }
                }
            }

            // Parent IDs precede their children. Process each sum once, before its fader.
            let mut output = [0.0; 2];
            for index in (0..self.buses.len()).rev() {
                let bus = &mut self.buses[index];
                let [left, right] = bus.effects.process(std::mem::take(&mut bus.input));
                let gain = bus.gain.next();
                if index == 0 {
                    output = [left * gain, right * gain];
                } else {
                    let parent = bus.parent;
                    self.buses[parent].input[0] += left * gain;
                    self.buses[parent].input[1] += right * gain;
                }
            }
            let [mix_l, mix_r] = output;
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
pub fn decode_audio_bytes(bytes: &[u8]) -> Result<SoundBuffer, String> {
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
    })
}

/// Holds the output stream alive for the lifetime of the mixer.
pub struct AudioEngine {
    mixer: Arc<Mutex<Mixer>>,
    _stream: Stream,
}

impl AudioEngine {
    pub fn init() -> Result<Self, String> {
        let host = cpal::default_host();
        let device = host
            .default_output_device()
            .ok_or("no default audio output device")?;
        let supported = device
            .default_output_config()
            .map_err(|err| format!("cannot query output configuration: {err}"))?;
        let sample_rate = supported.sample_rate();
        let channels = supported.channels() as usize;
        let config: StreamConfig = supported.into();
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
            format => return Err(format!("unsupported output sample format {format}")),
        };
        let stream = stream_res.map_err(|err| format!("cannot open output stream: {err}"))?;
        stream
            .play()
            .map_err(|err| format!("cannot start output stream: {err}"))?;
        Ok(Self {
            mixer,
            _stream: stream,
        })
    }

    pub fn load_bytes(&self, sound_id: u32, bytes: &[u8]) -> Result<(), String> {
        let buffer = decode_audio_bytes(bytes)?;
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

    pub fn sound_duration(&self, sound_id: u32) -> f32 {
        self.mixer
            .lock()
            .map(|m| m.sound_duration(sound_id))
            .unwrap_or(-1.0)
    }

    pub fn drain_finished_voices(&self, out: &mut [u32]) -> usize {
        self.mixer
            .lock()
            .map(|mut m| m.drain_finished_voices(out))
            .unwrap_or(0)
    }

    pub fn set_bus_parent(&self, bus_id: u32, parent_id: u32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.set_bus_parent(bus_id, parent_id);
        }
    }

    pub fn play(&self, voice_id: u32, sound_id: u32, start: VoiceStart) -> Result<(), String> {
        let mut mixer = self
            .mixer
            .lock()
            .map_err(|_| "audio mixer mutex poisoned".to_string())?;
        mixer.play(voice_id, sound_id, start)
    }

    pub fn set_voice(&self, voice_id: u32, volume: f32, pan: f32, pitch: f32, seconds: f32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.set_voice(voice_id, volume, pan, pitch, seconds);
        }
    }

    pub fn stop_voice(&self, voice_id: u32, fade_sec: f32, delay_sec: f32) {
        if let Ok(mut mixer) = self.mixer.lock() {
            mixer.stop_voice(voice_id, fade_sec, delay_sec);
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

    pub fn set_bus_effects(
        &self,
        bus_id: u32,
        records: &[f32],
        seconds: f32,
    ) -> Result<(), String> {
        self.mixer
            .lock()
            .map_err(|e| e.to_string())?
            .set_bus_effects(bus_id, records, seconds)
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

    const START: VoiceStart = VoiceStart {
        bus_id: 0,
        volume: 1.0,
        pan: 0.0,
        pitch: 1.0,
        looping: false,
        fade_sec: 0.0,
        from_sec: 0.0,
        loop_start_sec: 0.0,
        end_sec: -1.0,
    };

    fn constant_sound(sr: u32, frames: usize, value: f32) -> SoundBuffer {
        let mut samples = Vec::with_capacity(frames * 2);
        for _ in 0..frames {
            samples.push(value);
            samples.push(value);
        }
        SoundBuffer {
            sample_rate: sr,
            samples: samples.into(),
        }
    }

    #[test]
    fn mixer_applies_bus_and_master_gain() {
        let mut mixer = Mixer::new(48_000);
        mixer.insert_sound(1, constant_sound(48_000, 128, 0.5));
        mixer.set_bus_gain(0, 0.5, 0.0);
        mixer.set_bus_gain(1, 0.5, 0.0);
        mixer
            .play(10, 1, VoiceStart { bus_id: 1, ..START })
            .unwrap();

        let mut out = vec![0.0f32; 16];
        mixer.render(&mut out, 2);
        // Center pan equal-power gain is ~1.0; 0.5 * 0.5 * 0.5 = 0.125.
        assert!((out[0] - 0.125).abs() < 1e-3, "got {}", out[0]);
        assert!((out[1] - 0.125).abs() < 1e-3, "got {}", out[1]);
    }

    #[test]
    fn mixer_propagates_multi_level_bus_parent_hierarchy() {
        let mut mixer = Mixer::new(48_000);
        mixer.insert_sound(1, constant_sound(48_000, 128, 0.8));
        // Bus 0 (master) -> Bus 1 (sfx) -> Bus 2 (ui_sfx)
        mixer.set_bus_parent(1, 0);
        mixer.set_bus_parent(2, 1);
        mixer.set_bus_gain(0, 0.5, 0.0);
        mixer.set_bus_gain(1, 0.5, 0.0);
        mixer.set_bus_gain(2, 0.5, 0.0);
        mixer.play(1, 1, VoiceStart { bus_id: 2, ..START }).unwrap();

        let mut out = vec![0.0f32; 8];
        mixer.render(&mut out, 2);
        // 0.8 * (0.5 * 0.5 * 0.5) = 0.1
        assert!((out[0] - 0.1).abs() < 1e-3, "got {}", out[0]);
    }

    #[test]
    fn bus_filters_work_on_children_before_the_parent_fader() {
        let mut mixer = Mixer::new(48_000);
        let mut tone = constant_sound(48_000, 2048, 0.5);
        for frame in Arc::make_mut(&mut tone.samples).as_chunks_mut::<4>().0 {
            frame[2] = -0.5;
            frame[3] = -0.5;
        }
        mixer.insert_sound(1, tone);
        mixer.set_bus_parent(2, 1);
        mixer.play(1, 1, VoiceStart { bus_id: 2, ..START }).unwrap();
        let mut out = [0.0; 512];
        mixer
            .set_bus_effects(1, &[1.0, 940.0, -3.0, 0.0, 0.0], 0.0)
            .unwrap();
        mixer.render(&mut out, 2);
        assert!(out[256..].iter().all(|x| x.abs() < 0.001));
        mixer.set_bus_effects(1, &[], 0.004).unwrap();
        mixer.render(&mut out, 2);
        assert!(out[0].abs() < 0.01);
        assert!((out[508] - 0.5).abs() < 0.001);
        assert!((out[510] + 0.5).abs() < 0.001);
    }

    #[test]
    fn compression_links_channels_and_uses_the_combined_bus_signal() {
        let mut mixer = Mixer::new(48_000);
        let mut sound = constant_sound(48_000, 512, 0.4);
        for frame in Arc::make_mut(&mut sound.samples).as_chunks_mut::<2>().0 {
            frame[1] *= 0.25;
        }
        mixer.insert_sound(1, sound);
        mixer.set_bus_parent(2, 1);
        for id in [1, 2] {
            mixer
                .play(
                    id,
                    1,
                    VoiceStart {
                        bus_id: id,
                        ..START
                    },
                )
                .unwrap();
        }
        mixer.set_bus_gain(1, 0.5, 0.0);
        mixer
            .set_bus_effects(1, &[3.0, -20.0, 2.0, 0.0, 0.0], 0.0)
            .unwrap();
        assert!(mixer.set_bus_effects(1, &[4.0, 1.0], 0.0).is_err());
        let mut out = [0.0; 128];
        mixer.render(&mut out, 2);
        let expected = (0.8f32 * 0.1).sqrt() * 0.5;
        assert!((out[126] - expected).abs() < 0.001);
        assert!((out[127] - expected * 0.25).abs() < 0.001);
    }

    #[test]
    fn mixer_reports_natural_completion_and_duration_without_reporting_explicit_stop() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 50, 0.5));
        assert!((mixer.sound_duration(1) - 0.005).abs() < 1e-6);
        assert_eq!(mixer.sound_duration(99), -1.0);

        mixer.play(10, 1, START).unwrap();
        mixer.play(11, 1, START).unwrap();
        mixer.play(12, 1, START).unwrap();
        mixer.play(13, 1, START).unwrap();
        mixer.stop_voice(13, 0.0, 0.01); // The clip ends before the scheduled stop.
        mixer.stop_voice(11, 0.001, 0.0); // explicit stop -> should NOT appear in finished_voices

        let mut out = vec![0.0f32; 200]; // 100 stereo frames
        mixer.render(&mut out, 2);
        assert_eq!(mixer.active_voice_count(), 0);

        // Pause after the last sample, then resume before the next poll using the same music ID.
        mixer.stop_voice(12, 0.0, 0.0);
        mixer.play(12, 1, START).unwrap();
        let mut finished = [0u32; 8];
        let count = mixer.drain_finished_voices(&mut finished);
        assert_eq!(count, 1);
        assert_eq!(finished[0], 10);
        assert_eq!(mixer.drain_finished_voices(&mut finished), 0);
        mixer.render(&mut out, 2);
        assert_eq!(mixer.drain_finished_voices(&mut finished), 1);
        assert_eq!(finished[0], 12);
    }

    #[test]
    fn mixer_supports_loop_start_and_loop_end_and_delayed_stop() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 200, 0.5));
        // Intro 0..40, loop [40, 100) (4ms..10ms)
        mixer
            .play(
                5,
                1,
                VoiceStart {
                    looping: true,
                    loop_start_sec: 0.004,
                    end_sec: 0.010,
                    ..START
                },
            )
            .unwrap();

        let mut out = vec![0.0f32; 240]; // 120 frames: 0..100 then wraps to 40 + 20 = 60
        mixer.render(&mut out, 2);
        assert!(
            (mixer.voice_pos(5) - 0.006).abs() < 1e-4,
            "got {}",
            mixer.voice_pos(5)
        );

        // Delayed stop: wait 50 frames (0.005s), then fade 20 frames (0.002s)
        mixer.stop_voice(5, 0.002, 0.005);
        let mut during_delay = vec![0.0f32; 80]; // 40 frames: still playing at full gain
        mixer.render(&mut during_delay, 2);
        assert_eq!(mixer.active_voice_count(), 1);
        assert!(during_delay[78] > 0.45);

        let mut after_fade = vec![0.0f32; 100]; // 50 more frames: finishes delay + fade
        mixer.render(&mut after_fade, 2);
        assert_eq!(mixer.active_voice_count(), 0);
        assert_eq!(after_fade[98], 0.0);
    }

    #[test]
    fn mixer_sanitizes_nan_and_non_finite_parameters() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 20, 0.5));
        mixer
            .play(
                1,
                1,
                VoiceStart {
                    volume: f32::NAN,
                    pan: f32::NAN,
                    pitch: f32::NAN,
                    fade_sec: f32::NAN,
                    ..START
                },
            )
            .unwrap();
        mixer.set_voice(1, 0.5, f32::INFINITY, f32::NEG_INFINITY, f32::NAN);

        let mut out = vec![0.0f32; 80]; // 40 stereo frames
        mixer.render(&mut out, 2);
        assert!(out.iter().all(|s| s.is_finite()), "output must stay finite");
        assert_eq!(mixer.active_voice_count(), 0);
    }

    #[test]
    fn mixer_fades_out_and_stops_even_if_sound_is_removed() {
        for remove_sound in [false, true] {
            let mut mixer = Mixer::new(10_000);
            mixer.insert_sound(1, constant_sound(10_000, 10_000, 0.8));
            mixer
                .play(
                    1,
                    1,
                    VoiceStart {
                        looping: true,
                        ..START
                    },
                )
                .unwrap();
            mixer.stop_voice(1, 0.01, 0.0); // 100 frames
            if remove_sound {
                mixer.remove_sound(1);
            }

            let mut out = vec![0.0f32; 400]; // 200 stereo frames
            mixer.render(&mut out, 2);
            assert_eq!(mixer.active_voice_count(), 0);
            assert!(
                out[0] > 0.7,
                "expected non-zero fading start sample, got {}",
                out[0]
            );
            assert!(
                out[100] > 0.2,
                "expected non-zero mid-fade sample, got {}",
                out[100]
            );
            assert_eq!(out[398], 0.0);
        }
    }

    #[test]
    fn mixer_loops_seek_and_reports_position() {
        let mut mixer = Mixer::new(10_000);
        mixer.insert_sound(1, constant_sound(10_000, 100, 0.5));
        mixer
            .play(
                7,
                1,
                VoiceStart {
                    looping: true,
                    ..START
                },
            )
            .unwrap();
        mixer.seek_voice(7, 0.008); // frame 80
        assert!((mixer.voice_pos(7) - 0.008).abs() < 1e-4);

        let mut out = vec![0.0f32; 80]; // 40 frames -> wraps to frame 20
        mixer.render(&mut out, 2);
        assert!((mixer.voice_pos(7) - 0.002).abs() < 1e-4);
    }

    #[test]
    fn positioned_loop_starts_at_offset_and_releases_both_channels() {
        let mut mixer = Mixer::new(10_000);
        // The intro is silent. A late seek would make the first output block silent.
        let mut samples = vec![0.5; 200];
        samples[..100].fill(0.0);
        mixer.insert_sound(
            3,
            SoundBuffer {
                sample_rate: 10_000,
                samples: samples.into(),
            },
        );
        for (id, pan, channel) in [(1, -1.0, 0), (2, 1.0, 1)] {
            mixer
                .play(
                    id,
                    3,
                    VoiceStart {
                        volume: 0.5,
                        pan,
                        looping: true,
                        from_sec: 0.006,
                        loop_start_sec: 0.002,
                        end_sec: 0.008,
                        ..START
                    },
                )
                .unwrap();
            let mut output = [0.0; 20];
            mixer.render(&mut output, 2);
            assert!((mixer.voice_pos(id) - 0.007).abs() < 1e-5);
            for pair in output.as_chunks::<2>().0 {
                assert!(pair[channel] > 0.3);
                assert!(pair[1 - channel].abs() < 1e-5);
            }
            mixer.stop_voice(id, 0.0, 0.0);
            mixer.render(&mut output, 2);
            assert!(output.iter().all(|sample| *sample == 0.0));
        }
    }

    #[test]
    fn mixer_suspension_outputs_silence() {
        let mut mixer = Mixer::new(48_000);
        mixer.insert_sound(1, constant_sound(48_000, 128, 0.9));
        mixer.play(1, 1, START).unwrap();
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

        let buf = decode_audio_bytes(&wav).expect("wav decode should succeed");
        assert_eq!(buf.sample_rate, sr);
        assert_eq!(buf.frame_count(), frames as usize);
        assert!((buf.samples[0] - 0.5).abs() < 1e-2);
    }
}

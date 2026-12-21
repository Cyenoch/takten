//! Pure-Rust native desktop host for Takten games.
//!
//! Field drop order in [`Host`] is load-bearing: `gpu` (which owns `wgpu::Surface`) MUST drop
//! before `window`, and `window` MUST drop before `_sdl`.

pub mod abi;
pub mod audio;
pub mod gpu;
pub mod input;
pub mod media;
pub mod text;

use sdl3::video::Window;
use sdl3::{EventPump, Sdl, VideoSubsystem};

use crate::audio::AudioEngine;
use crate::gpu::GpuState;
use crate::input::GamepadTracker;
use crate::text::TextEngine;

pub struct Host {
    // Drop order is top-to-bottom: surface inside `gpu` drops before `window`, then `_sdl`.
    pub gpu: GpuState,
    pub text: TextEngine,
    pub audio: Option<AudioEngine>,
    pub gamepads: GamepadTracker,
    pub event_pump: EventPump,
    pub window: Window,
    pub video: VideoSubsystem,
    pub _sdl: Sdl,
    pub quit_requested: bool,
    pub resized: bool,
    pub refresh_hz: f32,
    pub last_error: String,
}

impl Host {
    pub fn set_error(&mut self, msg: impl Into<String>) {
        self.last_error = msg.into();
    }

    pub fn clear_error(&mut self) {
        self.last_error.clear();
    }
}

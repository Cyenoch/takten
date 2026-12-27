//! SDL3 event polling, gamepad lifecycle, clipboard, and IME text-input helpers.

use std::collections::HashMap;

use sdl3::event::{Event, WindowEvent};
use sdl3::gamepad::{Axis, Button, Gamepad};
use sdl3::keyboard::Scancode;
use sdl3::mouse::MouseButton;
use sdl3::rect::Rect;
use sdl3::video::Window;
use sdl3::{EventPump, GamepadSubsystem, VideoSubsystem};

pub const EV_QUIT: i32 = 1;
pub const EV_KEY_DOWN: i32 = 2;
pub const EV_KEY_UP: i32 = 3;
pub const EV_MOUSE_MOTION: i32 = 4;
pub const EV_MOUSE_BUTTON: i32 = 5;
pub const EV_MOUSE_WHEEL: i32 = 6;
pub const EV_RESIZED: i32 = 7;
pub const EV_FOCUS: i32 = 8;
pub const EV_TEXT_INPUT: i32 = 9;
pub const EV_GAMEPAD_AXIS: i32 = 10;
pub const EV_GAMEPAD_BUTTON: i32 = 11;
pub const EV_GAMEPAD_CONNECTED: i32 = 12;

/// Pure ABI-encoded event quadruple `[kind, a, b, c]`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EncodedEvent {
    pub kind: i32,
    pub a: i32,
    pub b: i32,
    pub c: i32,
}

impl EncodedEvent {
    #[inline]
    pub const fn new(kind: i32, a: i32, b: i32, c: i32) -> Self {
        Self { kind, a, b, c }
    }

    #[inline]
    pub fn write_into(self, out: &mut [i32], index: usize) {
        let base = index * 4;
        out[base] = self.kind;
        out[base + 1] = self.a;
        out[base + 2] = self.b;
        out[base + 3] = self.c;
    }
}

/// Scales a floating-point coordinate or wheel delta by 100 and rounds to `i32`.
#[inline]
pub fn scale_x100(value: f32) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    (value * 100.0).round() as i32
}

/// Maps an SDL3 `Gamepad` axis to a stable ABI axis index:
/// `0..=3` are W3C standard stick axes (`LeftX, LeftY, RightX, RightY`),
/// `4..=5` are analog triggers (`TriggerLeft, TriggerRight`, mapped to W3C buttons 6/7).
#[inline]
pub fn gamepad_axis_code(axis: Axis) -> i32 {
    match axis {
        Axis::LeftX => 0,
        Axis::LeftY => 1,
        Axis::RightX => 2,
        Axis::RightY => 3,
        Axis::TriggerLeft => 4,
        Axis::TriggerRight => 5,
    }
}

/// Maps an SDL3 `Gamepad` button to its W3C Standard Gamepad button index (`0..=16`).
/// Returns `None` for non-standard extra buttons (paddles, misc, touchpad).
#[inline]
pub fn gamepad_button_to_w3c(button: Button) -> Option<i32> {
    match button {
        Button::South => Some(0),
        Button::East => Some(1),
        Button::West => Some(2),
        Button::North => Some(3),
        Button::LeftShoulder => Some(4),
        Button::RightShoulder => Some(5),
        Button::Back => Some(8),
        Button::Start => Some(9),
        Button::LeftStick => Some(10),
        Button::RightStick => Some(11),
        Button::DPadUp => Some(12),
        Button::DPadDown => Some(13),
        Button::DPadLeft => Some(14),
        Button::DPadRight => Some(15),
        Button::Guide => Some(16),
        _ => None,
    }
}

#[inline]
pub fn encode_gamepad_axis(which: i32, axis: Axis, value: i16) -> EncodedEvent {
    EncodedEvent::new(
        EV_GAMEPAD_AXIS,
        which,
        gamepad_axis_code(axis),
        value as i32,
    )
}

#[inline]
pub fn encode_gamepad_button(which: i32, button: Button, pressed: bool) -> Option<EncodedEvent> {
    gamepad_button_to_w3c(button)
        .map(|idx| EncodedEvent::new(EV_GAMEPAD_BUTTON, which, idx, i32::from(pressed)))
}

/// Maps an SDL3 `MouseButton` to a stable ABI button index.
#[inline]
pub fn mouse_button_code(btn: MouseButton) -> i32 {
    match btn {
        MouseButton::Left => 1,
        MouseButton::Middle => 2,
        MouseButton::Right => 3,
        MouseButton::X1 => 4,
        MouseButton::X2 => 5,
        MouseButton::Unknown => 0,
    }
}

/// Appends UTF-8 text into `text_buf` starting at `cursor`, truncating cleanly on a UTF-8 char
/// boundary if `text_buf` runs out of space. Returns `(offset, bytes_written)`.
pub fn append_utf8_text(text_buf: &mut [u8], cursor: &mut usize, text: &str) -> (i32, i32) {
    let remaining = text_buf.len().saturating_sub(*cursor);
    if remaining == 0 || text.is_empty() {
        return (*cursor as i32, 0);
    }
    let mut len = text.len().min(remaining);
    while len > 0 && !text.is_char_boundary(len) {
        len -= 1;
    }
    if len == 0 {
        return (*cursor as i32, 0);
    }
    let offset = *cursor;
    text_buf[offset..offset + len].copy_from_slice(&text.as_bytes()[..len]);
    *cursor += len;
    (offset as i32, len as i32)
}

/// Tracks open SDL3 gamepads so SDL delivers axis/button events for them.
pub struct GamepadTracker {
    subsystem: Option<GamepadSubsystem>,
    open: HashMap<u32, Gamepad>,
}

impl GamepadTracker {
    pub fn new(subsystem: Option<GamepadSubsystem>) -> Self {
        let mut tracker = Self {
            subsystem,
            open: HashMap::new(),
        };
        tracker.open_existing();
        tracker
    }

    fn open_existing(&mut self) {
        let Some(sub) = &self.subsystem else {
            return;
        };
        if let Ok(ids) = sub.gamepads() {
            for id in ids {
                if let Ok(gp) = sub.open(id) {
                    self.open.insert(id.raw(), gp);
                }
            }
        }
    }

    pub fn handle_added(&mut self, id: sdl3::joystick::JoystickId) {
        let Some(sub) = &self.subsystem else {
            return;
        };
        if let Ok(gp) = sub.open(id) {
            self.open.insert(id.raw(), gp);
        }
    }

    pub fn handle_removed(&mut self, raw_id: u32) {
        self.open.remove(&raw_id);
    }
}

/// Encodes a single SDL event and tracks window and gamepad lifecycle changes.
pub fn encode_sdl_event(
    ev: Event,
    window: &Window,
    gamepads: &mut GamepadTracker,
    text_buf: &mut [u8],
    text_cursor: &mut usize,
    quit_requested: &mut bool,
    resized: &mut bool,
) -> Option<EncodedEvent> {
    match ev {
        Event::Quit { .. } => {
            *quit_requested = true;
            Some(EncodedEvent::new(EV_QUIT, 0, 0, 0))
        }
        Event::KeyDown {
            scancode: Some(sc),
            repeat,
            keymod,
            ..
        } => Some(encode_key_down(sc, repeat, keymod.bits() as i32)),
        Event::KeyUp {
            scancode: Some(sc),
            keymod,
            ..
        } => Some(encode_key_up(sc, keymod.bits() as i32)),
        Event::MouseMotion {
            x, y, xrel, yrel, ..
        } => {
            let relative =
                unsafe { sdl3::sys::mouse::SDL_GetWindowRelativeMouseMode(window.raw()) };
            let (dx, dy) = if relative { (xrel, yrel) } else { (x, y) };
            Some(EncodedEvent::new(
                EV_MOUSE_MOTION,
                scale_x100(dx),
                scale_x100(dy),
                i32::from(relative),
            ))
        }
        Event::MouseButtonDown {
            mouse_btn, x, y, ..
        } => Some(EncodedEvent::new(
            EV_MOUSE_BUTTON,
            mouse_button_code(mouse_btn),
            scale_x100(x),
            scale_x100(y),
        )),
        Event::MouseButtonUp {
            mouse_btn, x, y, ..
        } => Some(EncodedEvent::new(
            EV_MOUSE_BUTTON,
            -mouse_button_code(mouse_btn),
            scale_x100(x),
            scale_x100(y),
        )),
        // SDL wheel steps are positive up. WheelNotches consumes 100 CSS px per step, positive down.
        Event::MouseWheel { x, y, .. } => Some(EncodedEvent::new(
            EV_MOUSE_WHEEL,
            scale_x100(x * 100.0),
            scale_x100(y * -100.0),
            0,
        )),
        Event::Window { win_event, .. } => match win_event {
            WindowEvent::Resized(_, _) | WindowEvent::PixelSizeChanged(_, _) => {
                *resized = true;
                let (pw, ph) = window.size_in_pixels();
                Some(EncodedEvent::new(EV_RESIZED, pw as i32, ph as i32, 0))
            }
            WindowEvent::FocusGained => Some(EncodedEvent::new(EV_FOCUS, 1, 0, 0)),
            WindowEvent::FocusLost => Some(EncodedEvent::new(EV_FOCUS, 0, 0, 0)),
            _ => None,
        },
        Event::TextInput { text, .. } => {
            let (offset, len) = append_utf8_text(text_buf, text_cursor, &text);
            if len > 0 {
                Some(EncodedEvent::new(EV_TEXT_INPUT, offset, len, 0))
            } else {
                None
            }
        }
        Event::GamepadAxisMotion {
            which, axis, value, ..
        } => Some(encode_gamepad_axis(which.raw() as i32, axis, value)),
        Event::GamepadButtonDown { which, button, .. } => {
            encode_gamepad_button(which.raw() as i32, button, true)
        }
        Event::GamepadButtonUp { which, button, .. } => {
            encode_gamepad_button(which.raw() as i32, button, false)
        }
        Event::GamepadAdded { which, .. } => {
            gamepads.handle_added(which);
            Some(EncodedEvent::new(
                EV_GAMEPAD_CONNECTED,
                which.raw() as i32,
                1,
                0,
            ))
        }
        Event::GamepadRemoved { which, .. } => {
            let raw = which.raw();
            gamepads.handle_removed(raw);
            Some(EncodedEvent::new(EV_GAMEPAD_CONNECTED, raw as i32, 0, 0))
        }
        _ => None,
    }
}

#[inline]
pub fn encode_key_down(scancode: Scancode, repeat: bool, mods: i32) -> EncodedEvent {
    EncodedEvent::new(EV_KEY_DOWN, scancode as i32, i32::from(repeat), mods)
}

#[inline]
pub fn encode_key_up(scancode: Scancode, mods: i32) -> EncodedEvent {
    EncodedEvent::new(EV_KEY_UP, scancode as i32, 0, mods)
}

/// Leave overflow in SDL's queue for the next batch so a burst of motion cannot lose a key release.
pub fn poll_events(
    event_pump: &mut EventPump,
    window: &Window,
    gamepads: &mut GamepadTracker,
    out: &mut [i32],
    max_events: u32,
    text_buf: &mut [u8],
    quit_requested: &mut bool,
    resized: &mut bool,
) -> u32 {
    let cap = max_events.min((out.len() / 4) as u32);
    let mut count: u32 = 0;
    let mut text_cursor: usize = 0;
    while count < cap {
        let Some(ev) = event_pump.poll_event() else {
            break;
        };
        if let Some(encoded) = encode_sdl_event(
            ev,
            window,
            gamepads,
            text_buf,
            &mut text_cursor,
            quit_requested,
            resized,
        ) {
            encoded.write_into(out, count as usize);
            count += 1;
        }
    }
    count
}

pub fn set_text_input(
    video: &VideoSubsystem,
    window: &Window,
    active: bool,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
) {
    let text_input = video.text_input();
    if active {
        if w > 0 && h > 0 {
            text_input.set_rect(window, Rect::new(x, y, w as u32, h as u32), 0);
        }
        text_input.start(window);
    } else {
        text_input.stop(window);
    }
}

pub fn copy_utf8_truncated(text: &str, out: &mut [u8]) -> usize {
    if out.is_empty() || text.is_empty() {
        return 0;
    }
    let mut len = text.len().min(out.len());
    while len > 0 && !text.is_char_boundary(len) {
        len -= 1;
    }
    out[..len].copy_from_slice(&text.as_bytes()[..len]);
    len
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_events_into_quadruples() {
        let mut buf = [0i32; 12];
        encode_key_down(Scancode::A, true, 0x40).write_into(&mut buf, 0);
        encode_key_up(Scancode::A, 0).write_into(&mut buf, 1);
        EncodedEvent::new(EV_MOUSE_WHEEL, scale_x100(1.25), scale_x100(-2.5), 0)
            .write_into(&mut buf, 2);

        assert_eq!(&buf[0..4], &[EV_KEY_DOWN, Scancode::A as i32, 1, 0x40]);
        assert_eq!(&buf[4..8], &[EV_KEY_UP, Scancode::A as i32, 0, 0]);
        assert_eq!(&buf[8..12], &[EV_MOUSE_WHEEL, 125, -250, 0]);
    }

    #[test]
    fn scale_x100_handles_non_finite() {
        assert_eq!(scale_x100(f32::NAN), 0);
        assert_eq!(scale_x100(f32::INFINITY), 0);
        assert_eq!(scale_x100(12.345), 1235);
        assert_eq!(scale_x100(-0.5), -50);
    }

    #[test]
    fn append_utf8_text_respects_char_boundaries() {
        let mut text_buf = [0u8; 5];
        let mut cursor = 0usize;
        // "é" is 2 bytes, "你" is 3 bytes.
        let (off1, len1) = append_utf8_text(&mut text_buf, &mut cursor, "a你");
        assert_eq!((off1, len1), (0, 4));
        assert_eq!(std::str::from_utf8(&text_buf[0..4]).unwrap(), "a你");

        // Only 1 byte left; a 2-byte char must not split mid-codepoint.
        let (off2, len2) = append_utf8_text(&mut text_buf, &mut cursor, "é");
        assert_eq!((off2, len2), (4, 0));
        assert_eq!(cursor, 4);
    }

    #[test]
    fn mouse_button_codes_are_stable() {
        assert_eq!(mouse_button_code(MouseButton::Left), 1);
        assert_eq!(mouse_button_code(MouseButton::Middle), 2);
        assert_eq!(mouse_button_code(MouseButton::Right), 3);
        assert_eq!(mouse_button_code(MouseButton::X1), 4);
        assert_eq!(mouse_button_code(MouseButton::X2), 5);
        assert_eq!(mouse_button_code(MouseButton::Unknown), 0);
    }

    #[test]
    fn maps_sdl3_gamepad_buttons_and_axes_to_w3c_standard_layout() {
        assert_eq!(gamepad_button_to_w3c(Button::South), Some(0));
        assert_eq!(gamepad_button_to_w3c(Button::East), Some(1));
        assert_eq!(gamepad_button_to_w3c(Button::West), Some(2));
        assert_eq!(gamepad_button_to_w3c(Button::North), Some(3));
        assert_eq!(gamepad_button_to_w3c(Button::LeftShoulder), Some(4));
        assert_eq!(gamepad_button_to_w3c(Button::RightShoulder), Some(5));
        assert_eq!(gamepad_button_to_w3c(Button::Back), Some(8));
        assert_eq!(gamepad_button_to_w3c(Button::Start), Some(9));
        assert_eq!(gamepad_button_to_w3c(Button::LeftStick), Some(10));
        assert_eq!(gamepad_button_to_w3c(Button::RightStick), Some(11));
        assert_eq!(gamepad_button_to_w3c(Button::DPadUp), Some(12));
        assert_eq!(gamepad_button_to_w3c(Button::DPadDown), Some(13));
        assert_eq!(gamepad_button_to_w3c(Button::DPadLeft), Some(14));
        assert_eq!(gamepad_button_to_w3c(Button::DPadRight), Some(15));
        assert_eq!(gamepad_button_to_w3c(Button::Guide), Some(16));
        assert_eq!(gamepad_button_to_w3c(Button::Misc1), None);

        assert_eq!(
            encode_gamepad_button(3, Button::RightShoulder, true),
            Some(EncodedEvent::new(EV_GAMEPAD_BUTTON, 3, 5, 1))
        );
        assert_eq!(
            encode_gamepad_button(3, Button::Guide, false),
            Some(EncodedEvent::new(EV_GAMEPAD_BUTTON, 3, 16, 0))
        );
        assert_eq!(encode_gamepad_button(3, Button::Touchpad, true), None);

        assert_eq!(gamepad_axis_code(Axis::LeftX), 0);
        assert_eq!(gamepad_axis_code(Axis::LeftY), 1);
        assert_eq!(gamepad_axis_code(Axis::RightX), 2);
        assert_eq!(gamepad_axis_code(Axis::RightY), 3);
        assert_eq!(gamepad_axis_code(Axis::TriggerLeft), 4);
        assert_eq!(gamepad_axis_code(Axis::TriggerRight), 5);
        assert_eq!(
            encode_gamepad_axis(1, Axis::TriggerRight, 16384),
            EncodedEvent::new(EV_GAMEPAD_AXIS, 1, 5, 16384)
        );
    }
}

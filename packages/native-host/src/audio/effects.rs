use super::Ramp;
use dsp_core::biquad::{Biquad, Coefficients, Resonant};
use dsp_core::dynamics::{Compressor, CompressorParams};
use dsp_core::math::db_to_linear;

enum Effect {
    Filter([Biquad; 2]),
    Compressor(Compressor),
    Silence,
}

fn compile(records: &[f32], sample_rate: f64) -> Result<Vec<Effect>, String> {
    let (records, remainder) = records.as_chunks::<5>();
    if !remainder.is_empty() {
        return Err("each audio effect requires five floats".into());
    }
    let mut chain = Vec::with_capacity(records.len());
    for record in records {
        let effect = match *record {
            [kind @ (1.0 | 2.0), frequency, resonance, _, _] => {
                let params = Resonant {
                    sample_rate,
                    frequency: frequency as f64,
                    q: db_to_linear(resonance as f64),
                };
                if params.frequency >= sample_rate * 0.5 {
                    if kind == 1.0 {
                        continue;
                    }
                    Effect::Silence
                } else {
                    let coefficients = if kind == 1.0 {
                        Coefficients::lowpass(params)
                    } else {
                        Coefficients::highpass(params)
                    };
                    Effect::Filter([Biquad::new(coefficients.map_err(|e| e.to_string())?); 2])
                }
            }
            [3.0, threshold, ratio, attack, release] => {
                let compressor = Compressor::new(CompressorParams {
                    sample_rate,
                    threshold_db: threshold as f64,
                    ratio: ratio as f64,
                    knee_db: 6.0,
                    attack_ms: attack as f64 * 1000.0,
                    release_ms: release as f64 * 1000.0,
                    makeup_db: 0.0,
                })
                .map_err(|e| e.to_string())?;
                Effect::Compressor(compressor)
            }
            _ => return Err(format!("unknown bus effect {}", record[0])),
        };
        chain.push(effect);
    }
    Ok(chain)
}

fn process(chain: &mut [Effect], mut frame: [f32; 2]) -> [f32; 2] {
    for effect in chain {
        match effect {
            Effect::Filter([left, right]) => {
                frame[0] = left.process(frame[0] as f64) as f32;
                frame[1] = right.process(frame[1] as f64) as f32;
            }
            Effect::Compressor(compressor) => {
                // A shared peak detector preserves the stereo image while the gain changes.
                let peak = frame[0].abs().max(frame[1].abs()) as f64;
                let compressed = compressor.process(peak);
                if peak > 0.0 {
                    let gain = (compressed / peak) as f32;
                    frame[0] *= gain;
                    frame[1] *= gain;
                }
            }
            Effect::Silence => frame = [0.0; 2],
        }
    }
    frame
}

pub(super) struct Effects {
    records: Vec<f32>,
    current: Vec<Effect>,
    previous: Vec<Effect>,
    fade: Ramp,
}

impl Default for Effects {
    fn default() -> Self {
        Self {
            records: Vec::new(),
            current: Vec::new(),
            previous: Vec::new(),
            fade: Ramp::new(1.0),
        }
    }
}

impl Effects {
    pub fn set(&mut self, records: &[f32], seconds: f32, sample_rate: u32) -> Result<(), String> {
        if self.records == records {
            return Ok(());
        }
        let next = compile(records, sample_rate as f64)?;
        self.records = records.to_vec();
        // Drop retired filters only on the control thread.
        self.previous = std::mem::replace(&mut self.current, next);
        self.fade = Ramp::new(0.0);
        self.fade.set(1.0, seconds, sample_rate);
        Ok(())
    }

    pub fn process(&mut self, input: [f32; 2]) -> [f32; 2] {
        let current = process(&mut self.current, input);
        if self.fade.remaining == 0 {
            return current;
        }
        let previous = process(&mut self.previous, input);
        let t = self.fade.next();
        [
            previous[0] + t * (current[0] - previous[0]),
            previous[1] + t * (current[1] - previous[1]),
        ]
    }
}

//! Tone.js's instruments and effects on beiming_raea's mixer core: deterministic DSP (oscillators, envelopes, filters,
//! convolution), the instruments a beiming_raea/tone graph names, its effects as one Firewheel node type, and the graph
//! built from its JSON. beiming_raea-sys-mix plays them, live and offline, sample for sample the same.

pub mod conv;
pub mod dsp;
pub mod fx;
pub mod tone;
pub mod tonegraph;
pub mod defaults;

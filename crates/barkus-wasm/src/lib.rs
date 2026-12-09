//! WebAssembly bindings for barkus.
//!
//! This crate is compiled to `wasm32-unknown-unknown` and loaded by the JavaScript
//! package in `js/` (see ADR-0013). It exposes a small C ABI on purpose: no
//! `wasm-bindgen`, no JS glue generated at build time, so the `.wasm` file can be
//! loaded with the plain `WebAssembly` API from Node.js or a browser.
//!
//! ## ABI
//!
//! Strings and byte arrays are passed as `(ptr, len)` pairs into memory allocated with
//! `barkus_alloc` (and released with `barkus_free`). Results are written to two
//! module-owned buffers read with `barkus_output_ptr/len` and `barkus_tape_ptr/len`.
//! On error, functions return a negative status and `barkus_error_ptr/len` hold the
//! message.
//!
//! | Function | Returns |
//! |----------|---------|
//! | `barkus_compile(src, src_len, config, config_len, seed_lo, seed_hi)` | grammar handle (> 0) or -1 |
//! | `barkus_generate(handle)` | 0 or -1; sample in output, its tape in tape |
//! | `barkus_decode(handle, tape, tape_len)` | 0 or -1; sample in output |
//! | `barkus_destroy(handle)` | releases a grammar |
//!
//! The config is the same JSON object as `barkus_compile_with_config` in barkus-ffi:
//! `{"format": "ebnf" | "antlr" | "peg", "max_depth", "max_total_nodes", "validity_mode"}`.
//!
//! Generation is seeded by the caller (`seed_lo` / `seed_hi` are the two halves of a
//! `u64`, since JavaScript cannot pass 64-bit integers to wasm without BigInt support),
//! so the same seed produces the same samples as `barkus-cli generate --seed` (see
//! [`Grammar`] for why this needs an explicit RNG algorithm).

use std::cell::RefCell;

use barkus_core::generate::{decode, generate};
use barkus_core::ir::GrammarIr;
use barkus_core::profile::{Profile, ValidityMode};
use rand::rngs::Xoshiro256PlusPlus;
use rand::SeedableRng;

#[derive(serde::Deserialize, Default, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GrammarFormat {
    #[default]
    Ebnf,
    Antlr,
    Peg,
}

/// Compile options, same JSON shape as barkus-ffi's `barkus_compile_with_config`.
#[derive(serde::Deserialize, Default, Debug)]
#[serde(deny_unknown_fields)]
pub struct GrammarConfig {
    pub max_depth: Option<u32>,
    pub max_total_nodes: Option<u32>,
    pub validity_mode: Option<ValidityMode>,
    #[serde(default)]
    pub format: GrammarFormat,
}

/// A compiled grammar and the RNG used by `generate`.
///
/// The RNG is `Xoshiro256PlusPlus`, not `SmallRng`: `SmallRng` is Xoshiro256++ on
/// 64-bit targets but Xoshiro128++ on 32-bit ones such as wasm32, so it would not
/// reproduce the samples of `barkus-cli` and the Go bindings for the same seed.
pub struct Grammar {
    ir: GrammarIr,
    profile: Profile,
    rng: Xoshiro256PlusPlus,
}

/// A generated or decoded sample.
pub struct Sample {
    pub output: Vec<u8>,
    pub tape: Vec<u8>,
}

impl Grammar {
    pub fn compile(source: &str, config: &GrammarConfig, seed: u64) -> Result<Self, String> {
        let ir = match config.format {
            GrammarFormat::Ebnf => barkus_ebnf::compile(source).map_err(|e| e.to_string()),
            GrammarFormat::Antlr => barkus_antlr::compile(source).map_err(|e| e.to_string()),
            GrammarFormat::Peg => barkus_peg::compile(source).map_err(|e| e.to_string()),
        }
        .map_err(|e| format!("compile error: {e}"))?;

        let mut builder = Profile::builder();
        if let Some(depth) = config.max_depth {
            builder = builder.max_depth(depth);
        }
        if let Some(nodes) = config.max_total_nodes {
            builder = builder.max_total_nodes(nodes);
        }
        if let Some(mode) = config.validity_mode {
            builder = builder.validity_mode(mode);
        }

        Ok(Self {
            ir,
            profile: builder.build(),
            rng: Xoshiro256PlusPlus::seed_from_u64(seed),
        })
    }

    /// Generates a random sample and the decision tape that reproduces it.
    pub fn generate(&mut self) -> Result<Sample, String> {
        let (ast, tape, _map) = generate(&self.ir, &self.profile, &mut self.rng)
            .map_err(|e| format!("generate error: {e}"))?;
        Ok(Sample {
            output: ast.serialize(),
            tape: tape.bytes,
        })
    }

    /// Decodes a decision tape (e.g. bytes mutated by a fuzzer) into a sample.
    pub fn decode(&self, tape: &[u8]) -> Result<Sample, String> {
        let (ast, _map) =
            decode(&self.ir, &self.profile, tape).map_err(|e| format!("decode error: {e}"))?;
        Ok(Sample {
            output: ast.serialize(),
            tape: Vec::new(),
        })
    }
}

/// Module state. wasm32-unknown-unknown is single-threaded, so thread-local
/// state is shared by every call from the JavaScript side.
#[derive(Default)]
struct State {
    grammars: Vec<Option<Grammar>>,
    output: Vec<u8>,
    tape: Vec<u8>,
    error: Vec<u8>,
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

fn fail(state: &mut State, message: String) -> i32 {
    state.error = message.into_bytes();
    -1
}

/// Handles are 1-based indexes into `State::grammars`, so 0 is never a valid handle.
fn grammar_index(state: &State, handle: i32) -> Option<usize> {
    let index = usize::try_from(handle).ok()?.checked_sub(1)?;
    state.grammars.get(index)?.as_ref()?;
    Some(index)
}

/// # Safety
/// `ptr` must point to `len` readable bytes, or `len` must be 0.
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 || ptr.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

fn compile_from_bytes(source: &[u8], config: &[u8], seed: u64) -> Result<Grammar, String> {
    let source = std::str::from_utf8(source)
        .map_err(|e| format!("compile error: invalid UTF-8 source: {e}"))?;
    let config: GrammarConfig = if config.is_empty() {
        GrammarConfig::default()
    } else {
        serde_json::from_slice(config).map_err(|e| format!("compile error: invalid config: {e}"))?
    };
    Grammar::compile(source, &config, seed)
}

#[no_mangle]
pub extern "C" fn barkus_alloc(len: usize) -> *mut u8 {
    let mut buffer = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// # Safety
/// `ptr` must come from `barkus_alloc(len)` and must not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn barkus_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
    }
}

/// Compiles a grammar. Returns a handle (> 0) or -1 on error.
///
/// # Safety
/// `source` and `config` must point to `source_len` / `config_len` readable bytes.
#[no_mangle]
pub unsafe extern "C" fn barkus_compile(
    source: *const u8,
    source_len: usize,
    config: *const u8,
    config_len: usize,
    seed_lo: u32,
    seed_hi: u32,
) -> i32 {
    let seed = (u64::from(seed_hi) << 32) | u64::from(seed_lo);
    let result = compile_from_bytes(bytes(source, source_len), bytes(config, config_len), seed);
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        match result {
            Ok(grammar) => {
                state.grammars.push(Some(grammar));
                i32::try_from(state.grammars.len()).unwrap_or(-1)
            }
            Err(message) => fail(&mut state, message),
        }
    })
}

/// Generates a sample: output and tape buffers hold the result. Returns 0 or -1.
#[no_mangle]
pub extern "C" fn barkus_generate(handle: i32) -> i32 {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let Some(index) = grammar_index(&state, handle) else {
            return fail(
                &mut state,
                format!("generate error: invalid handle {handle}"),
            );
        };
        let result = state.grammars[index]
            .as_mut()
            .expect("grammar_index checked the slot")
            .generate();
        match result {
            Ok(sample) => {
                state.output = sample.output;
                state.tape = sample.tape;
                0
            }
            Err(message) => fail(&mut state, message),
        }
    })
}

/// Decodes a decision tape: the output buffer holds the result. Returns 0 or -1.
///
/// # Safety
/// `tape` must point to `tape_len` readable bytes, or `tape_len` must be 0.
#[no_mangle]
pub unsafe extern "C" fn barkus_decode(handle: i32, tape: *const u8, tape_len: usize) -> i32 {
    let tape = bytes(tape, tape_len);
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        let Some(index) = grammar_index(&state, handle) else {
            return fail(&mut state, format!("decode error: invalid handle {handle}"));
        };
        let result = state.grammars[index]
            .as_ref()
            .expect("grammar_index checked the slot")
            .decode(tape);
        match result {
            Ok(sample) => {
                state.output = sample.output;
                0
            }
            Err(message) => fail(&mut state, message),
        }
    })
}

/// Releases a grammar. Unknown handles are ignored.
#[no_mangle]
pub extern "C" fn barkus_destroy(handle: i32) {
    STATE.with(|state| {
        let mut state = state.borrow_mut();
        if let Some(index) = grammar_index(&state, handle) {
            state.grammars[index] = None;
        }
    });
}

#[no_mangle]
pub extern "C" fn barkus_output_ptr() -> *const u8 {
    STATE.with(|state| state.borrow().output.as_ptr())
}

#[no_mangle]
pub extern "C" fn barkus_output_len() -> usize {
    STATE.with(|state| state.borrow().output.len())
}

#[no_mangle]
pub extern "C" fn barkus_tape_ptr() -> *const u8 {
    STATE.with(|state| state.borrow().tape.as_ptr())
}

#[no_mangle]
pub extern "C" fn barkus_tape_len() -> usize {
    STATE.with(|state| state.borrow().tape.len())
}

#[no_mangle]
pub extern "C" fn barkus_error_ptr() -> *const u8 {
    STATE.with(|state| state.borrow().error.as_ptr())
}

#[no_mangle]
pub extern "C" fn barkus_error_len() -> usize {
    STATE.with(|state| state.borrow().error.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    const JSON_EBNF: &str = include_str!("../../../fixtures/grammars/json.ebnf");
    const ARITHMETIC_PEG: &str = include_str!("../../../fixtures/grammars/arithmetic.peg");
    const JSON_G4: &str = include_str!("../../../fixtures/grammars/json.g4");

    fn compile(source: &str, config: &str) -> Result<Grammar, String> {
        compile_from_bytes(source.as_bytes(), config.as_bytes(), 42)
    }

    fn compile_error(source: &str, config: &str) -> String {
        match compile(source, config) {
            Ok(_) => panic!("expected a compile error"),
            Err(message) => message,
        }
    }

    #[test]
    fn generated_tape_decodes_to_the_same_output() {
        for (source, config) in [
            (JSON_EBNF, ""),
            (ARITHMETIC_PEG, r#"{"format":"peg"}"#),
            (JSON_G4, r#"{"format":"antlr"}"#),
        ] {
            let mut grammar = compile(source, config).expect("grammar compiles");
            let mut generated = 0;
            for _ in 0..50 {
                // Generation can exhaust the profile budget, like `barkus-cli generate`.
                let Ok(sample) = grammar.generate() else {
                    continue;
                };
                generated += 1;
                let decoded = grammar.decode(&sample.tape).expect("decode");
                assert_eq!(decoded.output, sample.output);
            }
            // Some fixtures (e.g. arithmetic.peg) often exhaust the default budget.
            assert!(generated > 0, "no sample generated");
        }
    }

    #[test]
    fn same_seed_generates_the_same_samples() {
        let mut first = compile(JSON_EBNF, "").unwrap();
        let mut second = compile(JSON_EBNF, "").unwrap();
        for _ in 0..20 {
            assert_eq!(
                first.generate().unwrap().output,
                second.generate().unwrap().output
            );
        }
    }

    #[test]
    fn arbitrary_tapes_decode_without_panicking() {
        let grammar = compile(JSON_EBNF, "").unwrap();
        for len in 0..64u8 {
            let tape: Vec<u8> = (0..len).map(|i| i.wrapping_mul(37) ^ len).collect();
            let _ = grammar.decode(&tape);
        }
    }

    #[test]
    fn reports_invalid_grammars_and_configs() {
        assert!(compile_error("start = ;;; (", "").starts_with("compile error"));
        assert!(compile_error(JSON_EBNF, r#"{"format":"yaml"}"#).contains("invalid config"));
        assert!(compile_error(JSON_EBNF, r#"{"max_dept":3}"#).contains("invalid config"));
    }

    #[test]
    fn abi_round_trip() {
        let source = JSON_EBNF.as_bytes();
        let handle =
            unsafe { barkus_compile(source.as_ptr(), source.len(), std::ptr::null(), 0, 7, 0) };
        assert!(handle > 0);
        assert_eq!(barkus_generate(handle), 0);
        let (output, tape) = STATE.with(|state| {
            let state = state.borrow();
            (state.output.clone(), state.tape.clone())
        });
        assert_eq!(
            unsafe { barkus_decode(handle, tape.as_ptr(), tape.len()) },
            0
        );
        assert_eq!(STATE.with(|state| state.borrow().output.clone()), output);

        barkus_destroy(handle);
        assert_eq!(barkus_generate(handle), -1);
        assert_eq!(barkus_generate(0), -1);
        assert!(STATE.with(|state| state.borrow().error.starts_with(b"generate error")));
    }
}

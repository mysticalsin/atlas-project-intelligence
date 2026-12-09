//! ATLAS edge kernels (ATL-82). Plain C ABI over linear memory, no wasm-bindgen, no dependencies.
//!
//! JS calls `scratch(len)` to get a pointer to at least `len` bytes, copies inputs in, calls a kernel, copies the result out.
//! The module is single threaded and every JS call sequence is synchronous, so one scratch buffer is enough. Pointers are only
//! valid until the next `scratch` call. Every kernel is bit-exact with its JavaScript reference (see test/kernels.test.js).
#![allow(clippy::missing_safety_doc)]

mod sha;
mod tables;

use core::ptr::{addr_of, addr_of_mut};

static mut SCRATCH: Vec<u8> = Vec::new();
const FIR_HALF: i64 = 24;
const TAP_COUNT: usize = 2 * 48;
static mut TAPS: [f64; TAP_COUNT] = [0.0; TAP_COUNT];

unsafe fn scratch_vec() -> &'static mut Vec<u8> {
    &mut *addr_of_mut!(SCRATCH)
}
unsafe fn slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 {
        &[]
    } else {
        core::slice::from_raw_parts(ptr, len)
    }
}
unsafe fn slice_mut<'a>(ptr: *mut u8, len: usize) -> &'a mut [u8] {
    if len == 0 {
        &mut []
    } else {
        core::slice::from_raw_parts_mut(ptr, len)
    }
}

/// A buffer of at least `len` bytes. Its previous contents are not kept.
#[no_mangle]
pub unsafe extern "C" fn scratch(len: usize) -> *mut u8 {
    let v = scratch_vec();
    if v.len() < len {
        *v = vec![0u8; len];
    }
    v.as_mut_ptr()
}

/// Where JS writes the 96 filter taps (2 phases x 48 f64) once, so Rust and JS use the same bits.
#[no_mangle]
pub unsafe extern "C" fn taps_ptr() -> *mut f64 {
    addr_of_mut!(TAPS) as *mut f64
}

#[inline]
fn sample(src: &[u8], i: usize) -> f64 {
    i16::from_le_bytes([src[2 * i], src[2 * i + 1]]) as f64
}

/// JavaScript Math.round for the finite values the filter produces: halves go up.
#[inline]
fn js_round(y: f64) -> f64 {
    let f = y.floor();
    if y - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

static mut WORK: Vec<f64> = Vec::new();

/// One output sample: the 48-tap sum in the same order as the JavaScript loop. `x` holds the samples from `lo` on.
#[inline(always)]
fn tap_sum(t: &[f64], x: &[f64]) -> f64 {
    let mut y = 0.0f64;
    for k in 0..48 {
        y += t[k] * x[k];
    }
    y
}

fn store(out: &mut [u8], i: usize, y: f64) {
    let v = js_round(y).clamp(-32768.0, 32767.0) as i16;
    out[2 * i..2 * i + 2].copy_from_slice(&v.to_le_bytes());
}

/// 24 kHz PCM16 to 16 kHz PCM16 (speech.js to16k). `n` samples at `src`; returns the output sample count, written at `dst`.
/// Each output's sum keeps the JavaScript order (so the bits match), but four outputs are summed side by side: the adds of one
/// output depend on each other, and interleaving independent outputs hides that latency.
#[no_mangle]
pub unsafe extern "C" fn to16k(src: *const u8, n: usize, dst: *mut u8) -> usize {
    let m = n * 2 / 3;
    let input = slice(src, n * 2);
    let out = slice_mut(dst, m * 2);
    let taps = &*addr_of!(TAPS);
    let (t0, t1) = (&taps[..48], &taps[48..]);
    let work = &mut *addr_of_mut!(WORK);
    work.clear();
    work.extend((0..n).map(|i| sample(input, i)));
    let x = &work[..];
    let last = n as i64 - 1;
    let edge = |i: usize| -> f64 {
        let a = ((3 * i) >> 1) as i64;
        let t = if i & 1 == 0 { t0 } else { t1 };
        let lo = a + 1 - FIR_HALF;
        let mut y = 0.0f64;
        for (k, tap) in t.iter().enumerate() {
            y += tap * x[(lo + k as i64).clamp(0, last) as usize];
        }
        y
    };
    let interior = |i: usize| -> bool {
        let a = ((3 * i) >> 1) as i64;
        a + 1 - FIR_HALF >= 0 && a + FIR_HALF <= last
    };
    let mut i = 0;
    while i < m {
        // Four outputs 4q..4q+3 sit at input positions 6q, 6q+1, 6q+3, 6q+4 (phases 0, 1, 0, 1).
        if i % 4 == 0 && i + 4 <= m && interior(i) && interior(i + 3) {
            let b = 6 * (i / 4) + 1 - 24; // lo of the first output; the others are +1, +3, +4 further on
            let (x0, x1, x2, x3) = (&x[b..b + 48], &x[b + 1..b + 49], &x[b + 3..b + 51], &x[b + 4..b + 52]);
            let (mut y0, mut y1, mut y2, mut y3) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
            for k in 0..48 {
                y0 += t0[k] * x0[k];
                y1 += t1[k] * x1[k];
                y2 += t0[k] * x2[k];
                y3 += t1[k] * x3[k];
            }
            store(out, i, y0);
            store(out, i + 1, y1);
            store(out, i + 2, y2);
            store(out, i + 3, y3);
            i += 4;
        } else {
            let y = if interior(i) {
                let a = (3 * i) >> 1;
                tap_sum(if i & 1 == 0 { t0 } else { t1 }, &x[a + 1 - 24..a + 25])
            } else {
                edge(i)
            };
            store(out, i, y);
            i += 1;
        }
    }
    m
}

/// speech.js rms: sqrt(sum(s^2) / n) / 32768 over `n` int16 samples.
#[no_mangle]
pub unsafe extern "C" fn rms(src: *const u8, n: usize) -> f64 {
    if n == 0 {
        return 0.0;
    }
    let input = slice(src, n * 2);
    let mut sum = 0.0f64;
    for i in 0..n {
        let s = sample(input, i);
        sum += s * s;
    }
    (sum / n as f64).sqrt() / 32768.0
}

/// wavDecode channel mix: the rounded mean of `channels` int16 samples per frame (Math.round: halves go up).
#[no_mangle]
pub unsafe extern "C" fn downmix(src: *const u8, frames: usize, channels: usize, dst: *mut u8) {
    let input = slice(src, frames * channels * 2);
    let out = slice_mut(dst, frames * 2);
    let ch = channels as i64;
    for i in 0..frames {
        let mut sum = 0i64;
        for c in 0..channels {
            sum += sample(input, i * channels + c) as i64;
        }
        // floor(sum / ch + 1/2) in integers: exactly Math.round(sum / ch).
        let v = (2 * sum + ch).div_euclid(2 * ch) as i16;
        out[2 * i..2 * i + 2].copy_from_slice(&v.to_le_bytes());
    }
}

fn is_word(c: char) -> bool {
    if c == '_' || c == '\'' {
        return true;
    }
    let cp = c as u32;
    if cp < 0x80 {
        return c.is_ascii_alphanumeric();
    }
    tables::WORD
        .binary_search_by(|&(lo, hi)| {
            if cp < lo {
                core::cmp::Ordering::Greater
            } else if cp > hi {
                core::cmp::Ordering::Less
            } else {
                core::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

fn words(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    for (i, c) in lower.char_indices() {
        match (is_word(c), start) {
            (true, None) => start = Some(i),
            (false, Some(s)) => {
                out.push(lower[s..i].to_string());
                start = None;
            }
            _ => {}
        }
    }
    if let Some(s) = start {
        out.push(lower[s..].to_string());
    }
    out
}

/// speech.js isEcho over two UTF-8 strings. 1 when at least 70 percent of the text's words are in the agent's words.
#[no_mangle]
pub unsafe extern "C" fn is_echo(text: *const u8, text_len: usize, agent: *const u8, agent_len: usize) -> u32 {
    let (Ok(t), Ok(a)) = (core::str::from_utf8(slice(text, text_len)), core::str::from_utf8(slice(agent, agent_len))) else {
        return 0;
    };
    let tw = words(t);
    if tw.len() < 3 {
        return 0;
    }
    let aw: std::collections::HashSet<String> = words(a).into_iter().collect();
    if aw.is_empty() {
        return 0;
    }
    let hits = tw.iter().filter(|w| aw.contains(*w)).count();
    (hits as f64 / tw.len() as f64 >= 0.7) as u32
}

/// SHA-256 of `n` messages. `lens` holds n little-endian u32 lengths; messages are packed back to back at `data`. Writes n x 64
/// lowercase hex bytes at `out`.
#[no_mangle]
pub unsafe extern "C" fn sha256_hex_many(data: *const u8, lens: *const u8, n: usize, out: *mut u8) {
    let lens = slice(lens, n * 4);
    let out = slice_mut(out, n * 64);
    let mut off = 0usize;
    for i in 0..n {
        let len = u32::from_le_bytes(lens[4 * i..4 * i + 4].try_into().unwrap()) as usize;
        let digest = sha::sha256(slice(data.add(off), len));
        sha::hex(&digest, &mut out[64 * i..64 * i + 64]);
        off += len;
    }
}

/// HMAC-SHA256 of `n` messages under one key (RFC 2104; a key over 64 bytes is hashed first). Same packing as above.
#[no_mangle]
pub unsafe extern "C" fn hmac_hex_many(key: *const u8, key_len: usize, data: *const u8, lens: *const u8, n: usize, out: *mut u8) {
    let key = slice(key, key_len);
    let lens = slice(lens, n * 4);
    let out = slice_mut(out, n * 64);
    let mac = sha::Hmac::new(key);
    let mut off = 0usize;
    for i in 0..n {
        let len = u32::from_le_bytes(lens[4 * i..4 * i + 4].try_into().unwrap()) as usize;
        let digest = mac.run(slice(data.add(off), len));
        sha::hex(&digest, &mut out[64 * i..64 * i + 64]);
        off += len;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_vectors() {
        let d = sha::sha256(b"abc");
        let mut h = [0u8; 64];
        sha::hex(&d, &mut h);
        assert_eq!(&h, b"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let e = sha::sha256(b"");
        sha::hex(&e, &mut h);
        assert_eq!(&h, b"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }

    #[test]
    fn hmac_rfc4231_case_2() {
        let mac = sha::Hmac::new(b"Jefe");
        let mut h = [0u8; 64];
        sha::hex(&mac.run(b"what do ya want for nothing?"), &mut h);
        assert_eq!(&h, b"5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    }

    #[test]
    fn echo_and_words() {
        assert_eq!(words("Don't stop_now, caf\u{e9}!"), vec!["don't", "stop_now", "caf\u{e9}"]);
        let (t, a) = ("a b c", "a b c");
        assert_eq!(unsafe { is_echo(t.as_ptr(), t.len(), a.as_ptr(), a.len()) }, 1);
        assert_eq!(unsafe { is_echo(t.as_ptr(), t.len(), a.as_ptr(), 0) }, 0);
    }

    #[test]
    fn downmix_rounds_halves_up() {
        let src: Vec<u8> = [1i16, 0, -1, 0].iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut dst = [0u8; 4];
        unsafe { downmix(src.as_ptr(), 2, 2, dst.as_mut_ptr()) };
        assert_eq!(i16::from_le_bytes([dst[0], dst[1]]), 1); // 0.5 -> 1
        assert_eq!(i16::from_le_bytes([dst[2], dst[3]]), 0); // -0.5 -> 0
    }

    #[test]
    fn to16k_dc_gain_is_unity() {
        unsafe {
            let t = taps_ptr();
            for i in 0..TAP_COUNT {
                *t.add(i) = 1.0 / 48.0;
            }
        }
        let src: Vec<u8> = (0..300).flat_map(|_| 1000i16.to_le_bytes()).collect();
        let mut dst = vec![0u8; 400];
        let m = unsafe { to16k(src.as_ptr(), 300, dst.as_mut_ptr()) };
        assert_eq!(m, 200);
        assert_eq!(i16::from_le_bytes([dst[100], dst[101]]), 1000);
    }

    #[test]
    fn rms_of_empty_is_zero() {
        assert_eq!(unsafe { rms(core::ptr::null(), 0) }, 0.0);
    }
}

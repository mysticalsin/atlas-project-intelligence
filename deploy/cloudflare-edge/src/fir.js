// The 24 kHz to 16 kHz filter taps, shared by speech.js (JavaScript reference) and kernels.js (hands the same bits to Rust).
// Band-limited: a windowed-sinc low-pass at 7.2 kHz (below the new 8 kHz limit) evaluated at each output position, 1.5 input
// samples apart (so two kernel phases). Plain interpolation would fold 8-12 kHz into the speech band.
export const FIR_HALF = 24, FIR_CUTOFF = 7200 / 24000;
function firPhase(frac) {
  const taps = [];
  for (let j = 1 - FIR_HALF; j <= FIR_HALF; j++) {
    const t = j - frac, x = 2 * FIR_CUTOFF * t, window = 0.54 + 0.46 * Math.cos(Math.PI * t / FIR_HALF);
    taps.push((x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x)) * window);
  }
  const sum = taps.reduce((a, b) => a + b, 0);
  return Float64Array.from(taps, v => v / sum); // unity gain at DC
}
export const FIR = [firPhase(0), firPhase(0.5)];

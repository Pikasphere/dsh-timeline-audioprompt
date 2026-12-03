/**
 * Generate the two placeholder cue files shipped in `sounds/`.
 *
 * Run from the bundle directory: `node tools/make-sounds.mjs`.
 * These are intentionally short, plain tones, not music: replace the files
 * with your own audio, or point the plugin config at absolute paths.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SR = 22050
const TAU = Math.PI * 2
const PEAK = 0.32
const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'sounds')

function note(freq, start, length, options = {}) {
  const { harmonics = [1], decay = 0.3, attack = 0.015, gain = 1, vibrato = 0 } = options
  return (t) => {
    const local = t - start
    if (local < 0 || local > length) return 0
    const envelope = Math.min(1, local / attack) * Math.exp(-local / decay)
    const bend = vibrato === 0 ? 1 : 1 + 0.005 * Math.sin(TAU * vibrato * local)
    let sample = 0
    harmonics.forEach((amp, index) => {
      sample += amp * Math.sin(TAU * freq * bend * (index + 1) * local)
    })
    return gain * envelope * sample
  }
}

function render(duration, voices) {
  const length = Math.round(SR * duration)
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const t = i / SR
    let value = 0
    for (const voice of voices) value += voice(t)
    out[i] = value
  }
  const fade = Math.min(length, Math.round(SR * 0.03))
  for (let i = 0; i < fade; i++) out[length - 1 - i] *= i / fade
  return out
}

function encodeWav(samples) {
  let peak = 0
  for (const sample of samples) peak = Math.max(peak, Math.abs(sample))
  const gain = peak > 0 ? PEAK / peak : 0
  const buffer = Buffer.alloc(44 + samples.length * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + samples.length * 2, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(SR, 24)
  buffer.writeUInt32LE(SR * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(samples.length * 2, 40)
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i] * gain))
    buffer.writeInt16LE(Math.round(value * 32767), 44 + i * 2)
  }
  return buffer
}

/** Rising heroic hit for the moment the last task starts. */
const lastTask = render(3.4, [
  note(52, 0, 0.9, { harmonics: [1, 0.4], decay: 0.16, gain: 1.1 }),
  note(440, 0.10, 0.55, { harmonics: [1, 0.32, 0.12], decay: 0.25, gain: 0.5 }),
  note(554.365, 0.38, 0.55, { harmonics: [1, 0.32, 0.12], decay: 0.25, gain: 0.5 }),
  note(659.255, 0.66, 0.55, { harmonics: [1, 0.32, 0.12], decay: 0.25, gain: 0.5 }),
  note(880, 0.94, 0.55, { harmonics: [1, 0.32, 0.12], decay: 0.3, gain: 0.55 }),
  note(440, 1.30, 1.9, { harmonics: [1, 0.25, 0.08], decay: 0.9, attack: 0.05, gain: 0.28 }),
  note(659.255, 1.30, 1.9, { harmonics: [1, 0.25, 0.08], decay: 0.9, attack: 0.05, gain: 0.24 }),
  note(880, 1.30, 1.9, { harmonics: [1, 0.2, 0.06], decay: 0.9, attack: 0.05, gain: 0.2 }),
  note(1760, 1.30, 1.3, { harmonics: [1], decay: 1.0, attack: 0.08, gain: 0.06 }),
])

/** Descending minor cadence for a blocked task. */
const failure = render(3.0, [
  note(68, 0, 0.7, { harmonics: [1, 0.35], decay: 0.14, gain: 1.0 }),
  note(329.628, 0.08, 0.8, { harmonics: [1, 0.28, 0.1], decay: 0.35, gain: 0.5, vibrato: 5.2 }),
  note(261.626, 0.46, 0.8, { harmonics: [1, 0.28, 0.1], decay: 0.35, gain: 0.5, vibrato: 5.2 }),
  note(220, 0.84, 0.8, { harmonics: [1, 0.28, 0.1], decay: 0.35, gain: 0.5, vibrato: 5.2 }),
  note(174.614, 1.22, 0.9, { harmonics: [1, 0.28, 0.1], decay: 0.4, gain: 0.5, vibrato: 5.2 }),
  note(110, 1.22, 1.7, { harmonics: [1, 0.2], decay: 0.85, attack: 0.06, gain: 0.35 }),
  note(130.813, 1.22, 1.7, { harmonics: [1, 0.15], decay: 0.85, attack: 0.06, gain: 0.2 }),
])

mkdirSync(DIR, { recursive: true })
for (const [file, samples] of [['last-task.wav', lastTask], ['failure.wav', failure]]) {
  const target = join(DIR, file)
  writeFileSync(target, encodeWav(samples))
  console.log(`${file}: ${samples.length} samples, ${(samples.length / SR).toFixed(2)}s`)
}

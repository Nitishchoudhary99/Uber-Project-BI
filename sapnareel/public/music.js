// Background music, composed in the browser.
//
// Every story gets its own loop, generated from its mood and id: chords, bass,
// a melodic arpeggio, light drums and reverb, rendered with an
// OfflineAudioContext. It costs nothing, needs no files or API, and there is no
// copyright issue because the music is made fresh for each story.

export const MOODS = {
  calm: "Calm",
  happy: "Happy",
  adventure: "Adventure",
  mystery: "Mystery",
  sad: "Emotional",
  epic: "Epic",
  romantic: "Romantic",
};

const MAJOR = [0, 2, 4, 5, 7, 9, 11];
const MINOR = [0, 2, 3, 5, 7, 8, 10];

// prog: scale degrees of the chord progression (0 = tonic).
const PRESETS = {
  calm:      { bpm: 68,  root: 60, scale: MAJOR, prog: [0, 5, 3, 4], beatsPerChord: 8, pad: "triangle", cutoff: 1400, arp: "slow",       drums: null,    sevenths: true },
  happy:     { bpm: 104, root: 67, scale: MAJOR, prog: [0, 4, 5, 3], beatsPerChord: 4, pad: "triangle", cutoff: 2600, arp: "eighths",    drums: "light", sevenths: false },
  adventure: { bpm: 112, root: 62, scale: MINOR, prog: [0, 5, 2, 6], beatsPerChord: 4, pad: "sawtooth", cutoff: 1700, arp: "sixteenths", drums: "drive", sevenths: false },
  mystery:   { bpm: 72,  root: 64, scale: MINOR, prog: [0, 5, 3, 4], beatsPerChord: 8, pad: "sawtooth", cutoff: 650,  arp: "sparse",     drums: null,    sevenths: true },
  sad:       { bpm: 62,  root: 57, scale: MINOR, prog: [0, 5, 2, 6], beatsPerChord: 8, pad: "triangle", cutoff: 1100, arp: "slow",       drums: null,    sevenths: true },
  epic:      { bpm: 86,  root: 60, scale: MINOR, prog: [0, 5, 2, 6], beatsPerChord: 4, pad: "sawtooth", cutoff: 2100, arp: "eighths",    drums: "epic",  sevenths: false },
  romantic:  { bpm: 74,  root: 65, scale: MAJOR, prog: [0, 2, 3, 4], beatsPerChord: 8, pad: "sine",     cutoff: 1600, arp: "slow",       drums: null,    sevenths: true },
};

const SAMPLE_RATE = 44100;
const cache = new Map();

/** Returns a seamless looping AudioBuffer of music for this mood and seed. */
export function renderMusic(mood, seedText = "") {
  const key = `${mood}|${seedText}`;
  if (!cache.has(key)) cache.set(key, compose(PRESETS[mood] ? mood : "calm", hashSeed(seedText)));
  return cache.get(key);
}

async function compose(mood, seed) {
  const p = PRESETS[mood];
  const rand = mulberry32(seed);
  const beat = 60 / p.bpm;
  // Small seeded changes so two stories with the same mood sound different.
  const root = p.root + [0, 2, -3, 5, -2][Math.floor(rand() * 5)];
  const progression = rand() < 0.5 ? p.prog : [...p.prog.slice(2), ...p.prog.slice(0, 2)];
  // Repeat the progression (in pairs: plain, then varied) until the loop is at least ~30s.
  const cycleSecs = progression.length * p.beatsPerChord * beat;
  const passes = 2 * Math.max(1, Math.ceil(30 / (2 * cycleSecs)));
  const loopBeats = progression.length * p.beatsPerChord * passes;
  const loopSecs = loopBeats * beat;
  const tailSecs = 3;

  const ctx = new OfflineAudioContext(2, Math.ceil((loopSecs + tailSecs) * SAMPLE_RATE), SAMPLE_RATE);
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -18;
  comp.ratio.value = 3;
  comp.connect(ctx.destination);
  const dry = ctx.createGain();
  dry.gain.value = 0.8;
  dry.connect(comp);
  const reverb = ctx.createConvolver();
  reverb.buffer = impulse(ctx, 2.8, rand);
  const wet = ctx.createGain();
  wet.gain.value = 0.45;
  reverb.connect(wet).connect(comp);
  const noise = noiseBuffer(ctx, rand);

  const midiOf = (deg) => root + p.scale[((deg % 7) + 7) % 7] + 12 * Math.floor(deg / 7);
  const freq = (m) => 440 * 2 ** ((m - 69) / 12);

  for (let pass = 0; pass < passes; pass++) {
    progression.forEach((deg, ci) => {
      const t = (pass * progression.length + ci) * p.beatsPerChord * beat;
      const len = p.beatsPerChord * beat;
      const degrees = p.sevenths ? [deg, deg + 2, deg + 4, deg + 6] : [deg, deg + 2, deg + 4];
      const chord = degrees.map((d) => midiOf(d) - 12);

      pad(ctx, p, chord.map(freq), t, len, dry, reverb);
      bass(ctx, p, freq(midiOf(deg) - 24), t, len, beat, dry);
      arpeggio(ctx, p, chord.map((m) => m + 12), t, len, beat, pass, rand, freq, dry, reverb);
      if (p.drums) drums(ctx, p.drums, t, len, beat, pass, noise, dry);
    });
  }

  const rendered = await ctx.startRendering();
  // Fold the reverb tail back onto the start so the loop has no seam.
  const loopLen = Math.ceil(loopSecs * SAMPLE_RATE);
  const out = new AudioBuffer({ length: loopLen, numberOfChannels: 2, sampleRate: SAMPLE_RATE });
  for (let ch = 0; ch < 2; ch++) {
    const src = rendered.getChannelData(ch);
    const dst = out.getChannelData(ch);
    dst.set(src.subarray(0, loopLen));
    for (let i = 0; i < src.length - loopLen; i++) dst[i] += src[loopLen + i];
  }
  return out;
}

function pad(ctx, p, freqs, t, len, dry, reverb) {
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.frequency.setValueAtTime(p.cutoff * 0.6, t);
  filter.frequency.linearRampToValueAtTime(p.cutoff, t + len / 2);
  filter.frequency.linearRampToValueAtTime(p.cutoff * 0.7, t + len);
  const env = ctx.createGain();
  const attack = Math.min(1.5, len * 0.3);
  const level = p.pad === "sawtooth" ? 0.035 : 0.06;
  env.gain.setValueAtTime(0, t);
  env.gain.linearRampToValueAtTime(level, t + attack);
  env.gain.setValueAtTime(level, t + len - 0.2);
  env.gain.exponentialRampToValueAtTime(0.0001, t + len + 1.2);
  filter.connect(env);
  env.connect(dry);
  env.connect(reverb);
  for (const f of freqs) {
    for (const detune of [-7, 7]) {
      const osc = ctx.createOscillator();
      osc.type = p.pad;
      osc.frequency.value = f;
      osc.detune.value = detune;
      osc.connect(filter);
      osc.start(t);
      osc.stop(t + len + 1.3);
    }
  }
}

function bass(ctx, p, f, t, len, beat, dry) {
  const driving = p.drums === "drive" || p.drums === "epic";
  const step = driving ? beat / 2 : len;
  for (let s = t; s < t + len - 0.01; s += step) {
    const osc = ctx.createOscillator();
    osc.type = "triangle";
    osc.frequency.value = f;
    const lp = ctx.createBiquadFilter();
    lp.type = "lowpass";
    lp.frequency.value = 420;
    const env = ctx.createGain();
    const dur = driving ? step * 0.9 : len;
    env.gain.setValueAtTime(0, s);
    env.gain.linearRampToValueAtTime(0.16, s + 0.02);
    env.gain.exponentialRampToValueAtTime(0.0001, s + dur);
    osc.connect(lp).connect(env).connect(dry);
    osc.start(s);
    osc.stop(s + dur + 0.05);
  }
}

function arpeggio(ctx, p, chord, t, len, beat, pass, rand, freq, dry, reverb) {
  const notes = [...chord, chord[0] + 12];
  const patterns = {
    slow: { step: beat, order: [0, 1, 2, 1], decay: 1.4, level: 0.05 },
    sparse: { step: beat, order: [0, 2, 1, 3], decay: 2.2, level: 0.045 },
    eighths: { step: beat / 2, order: [0, 1, 2, 3, 2, 1], decay: 0.5, level: 0.04 },
    sixteenths: { step: beat / 4, order: [0, 1, 2, 1], decay: 0.25, level: 0.03 },
  };
  const pat = patterns[p.arp];
  let i = 0;
  for (let s = t; s < t + len - 0.01; s += pat.step, i++) {
    if (p.arp === "sparse" && rand() < 0.55) continue;
    // Second pass: a few notes jump up an octave for variation.
    const lift = pass % 2 === 1 && rand() < 0.25 ? 12 : 0;
    const m = notes[pat.order[i % pat.order.length] % notes.length] + lift;
    const osc = ctx.createOscillator();
    osc.type = p.pad === "sine" ? "sine" : "triangle";
    osc.frequency.value = freq(m);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, s);
    env.gain.linearRampToValueAtTime(pat.level, s + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, s + pat.decay);
    osc.connect(env);
    env.connect(dry);
    env.connect(reverb);
    osc.start(s);
    osc.stop(s + pat.decay + 0.05);
  }
}

function drums(ctx, style, t, len, beat, pass, noise, dry) {
  for (let b = 0; b < len / beat - 0.01; b++) {
    const s = t + b * beat;
    const inBar = b % 4;
    if (style === "light") {
      if (inBar === 0 || inBar === 2) kick(ctx, s, 0.35, dry);
      hat(ctx, s + beat / 2, 0.025, noise, dry);
    } else if (style === "drive") {
      kick(ctx, s, inBar === 0 ? 0.6 : 0.45, dry);
      hat(ctx, s + beat / 2, 0.03, noise, dry);
      if (pass % 2 === 1) hat(ctx, s, 0.015, noise, dry);
    } else if (style === "epic") {
      if (inBar === 0) kick(ctx, s, 0.85, dry);
      if (inBar === 2) kick(ctx, s + beat / 2, 0.7, dry);
      if (inBar === 3 && pass % 2 === 1) {
        kick(ctx, s, 0.5, dry);
        kick(ctx, s + beat / 2, 0.6, dry);
      }
    }
  }
}

function kick(ctx, t, vel, dry) {
  const osc = ctx.createOscillator();
  osc.frequency.setValueAtTime(140, t);
  osc.frequency.exponentialRampToValueAtTime(42, t + 0.12);
  const env = ctx.createGain();
  env.gain.setValueAtTime(vel, t);
  env.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
  osc.connect(env).connect(dry);
  osc.start(t);
  osc.stop(t + 0.45);
}

function hat(ctx, t, vel, noise, dry) {
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 7000;
  const env = ctx.createGain();
  env.gain.setValueAtTime(vel, t);
  env.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
  src.connect(hp).connect(env).connect(dry);
  src.start(t);
  src.stop(t + 0.08);
}

function impulse(ctx, secs, rand) {
  const len = Math.floor(secs * ctx.sampleRate);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (rand() * 2 - 1) * (1 - i / len) ** 3;
  }
  return buf;
}

function noiseBuffer(ctx, rand) {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.1), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = rand() * 2 - 1;
  return buf;
}

function hashSeed(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Plays a looping music buffer with fades and ducking under narration. */
export class MusicPlayer {
  constructor() {
    this.ctx = null;
    this.gain = null;
    this.source = null;
    this.startToken = 0;
    this.level = 0.55;
    this.duckLevel = 0.22;
    this.enabled = localStorage.getItem("sapnareel-music") !== "off";
  }

  async start(bufferPromise) {
    const token = ++this.startToken;
    this.stop(0);
    if (!this.enabled) return;
    const buffer = await bufferPromise;
    if (token !== this.startToken || !this.enabled) return; // a newer start/stop won
    if (!this.ctx) {
      this.ctx = new AudioContext();
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
    }
    await this.ctx.resume();
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.loop = true;
    src.connect(this.gain);
    const now = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(now);
    this.gain.gain.setValueAtTime(0, now);
    this.gain.gain.linearRampToValueAtTime(this.level, now + 2);
    src.start(now);
    this.source = src;
  }

  duck(on) {
    if (!this.source) return;
    this.gain.gain.setTargetAtTime(on ? this.duckLevel : this.level, this.ctx.currentTime, 0.4);
  }

  pause() { this.ctx?.suspend(); }
  resume() { this.ctx?.resume(); }

  stop(fadeSecs = 2) {
    const src = this.source;
    if (!src) return;
    this.source = null;
    const now = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(now);
    this.gain.gain.setValueAtTime(this.gain.gain.value, now);
    this.gain.gain.linearRampToValueAtTime(0, now + fadeSecs);
    try { src.stop(now + fadeSecs + 0.05); } catch { /* already stopped */ }
  }

  setEnabled(on) {
    this.enabled = on;
    this.startToken++;
    localStorage.setItem("sapnareel-music", on ? "on" : "off");
    if (!on) this.stop(0.5);
  }

  destroy() {
    this.stop(0);
    this.ctx?.close();
    this.ctx = null;
  }
}

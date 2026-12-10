// Gemini voices for the studio, through the app's own route (/api/studio/gemini): the Gemini key stays a worker secret.
// Needs STUDIO_KEY (the studio's pass for that route). Returns WAV bytes like voice.mjs, or null when Gemini says no
// (daily quota used up), so the caller can fall back to the free voice.
const BASE = process.env.KAHANITV_URL || "https://kahanitv.docbrisk.com";
const MODEL = process.env.GEMINI_TTS_MODEL || "gemini-2.5-flash-preview-tts";
let off = false;

export async function geminiSpeak(text, { voice = "Charon", style = "" } = {}) {
  if (off || !process.env.STUDIO_KEY) return null;
  const prompt = style ? `${style}: ${text}` : text;
  const body = { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } } };
  for (let t = 0; t < 4; t++) {
    const res = await fetch(`${BASE}/api/studio/gemini`, { method: "POST", headers: { "content-type": "application/json", "x-studio-key": process.env.STUDIO_KEY }, body: JSON.stringify({ path: `v1beta/models/${MODEL}:generateContent`, body }) });
    const d = await res.json().catch(() => ({}));
    const data = d.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData?.data;
    if (data) return wav(Buffer.from(data, "base64"));
    const msg = d.error?.message || `HTTP ${res.status}`;
    if (res.status === 429 && /per day|PerDay/i.test(JSON.stringify(d))) { off = true; console.error(`Gemini voice: daily limit reached, using the free voice. ${msg.slice(0, 120)}`); return null; }
    if (res.status === 429 || res.status >= 500) { await new Promise((r) => setTimeout(r, 25000 * (t + 1))); continue; }
    console.error(`Gemini voice failed: ${msg.slice(0, 160)}`); return null;
  }
  return null;
}

function wav(pcm, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVEfmt ", 8); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

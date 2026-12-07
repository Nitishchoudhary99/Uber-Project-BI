// The free AI narrator: speech is made on this device by /voice-worker.js (Kokoro), then saved
// with the story so it plays everywhere and goes into the video. If this device can't run it,
// English falls back to the server voice; Hindi then stays with the viewer's device voice.

let worker = null;
let seq = 0;
const waiting = new Map();

export const voiceSupported = () =>
  typeof WebAssembly === "object" && typeof Worker === "function" && typeof caches === "object" && typeof BigInt64Array === "function";

/** "ai" / "ai-male" (stored on the story) -> the worker's voice name. */
export const voiceGender = (v) => (v === "ai-male" ? "male" : "female");
export const isAiVoice = (v) => v === "ai" || v === "ai-male";

function getWorker() {
  if (worker) return worker;
  worker = new Worker("/voice-worker.js");
  worker.onmessage = (e) => {
    const job = waiting.get(e.data.id);
    if (!job) return;
    if (e.data.type === "progress") return job.onProgress?.(e.data.loaded, e.data.total);
    waiting.delete(e.data.id);
    if (e.data.type === "done") job.resolve(new Blob([e.data.wav], { type: "audio/wav" }));
    else job.reject(new Error(e.data.message || "The AI voice failed."));
  };
  worker.onerror = (e) => {
    for (const job of waiting.values()) job.reject(new Error(e.message || "The AI voice could not start on this device."));
    waiting.clear();
    worker = null;
  };
  return worker;
}

/** Narration for one text, as a WAV blob. */
export function speak(text, { lang, voice, onProgress }) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, onProgress });
    getWorker().postMessage({ id, text, lang, voice: voiceGender(voice) });
  });
}

const mb = (n) => Math.round(n / 1e6);

/**
 * Gives every scene of `story` that has no audio yet an AI narration and saves it on the server.
 * `voice` is "ai" or "ai-male". Calls onStatus(text) as it goes and onScene(scene) after each one.
 * Returns the number of scenes that now have the AI voice; throws only if none could be made.
 */
export async function narrateStory(story, { voice, onStatus = () => {}, onScene = () => {} }) {
  const todo = story.scenes.filter((s) => !s.audio_key);
  let made = 0;
  let deviceOk = voiceSupported();
  let lastError = null;
  for (const s of todo) {
    const label = `AI voice: scene ${s.idx + 1} of ${story.scenes.length}…`;
    let out = null;
    if (deviceOk) {
      try {
        onStatus(label);
        const wav = await speak(s.narration, {
          lang: story.lang,
          voice,
          onProgress: (loaded, total) => onStatus(`Downloading the free AI voice (first time only): ${mb(loaded)} / ${mb(total)} MB…`),
        });
        out = await upload(story.id, s.idx, wav, voice);
      } catch (err) {
        console.error("Voice on this device failed:", err);
        lastError = err;
        deviceOk = false; // don't try every scene again on a device that can't do it
      }
    }
    if (!out && story.lang === "en") {
      try {
        onStatus(label);
        out = await fetchJson(`/api/stories/${story.id}/scenes/${s.idx}/voice`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ voice }) });
      } catch (err) {
        lastError = err;
      }
    }
    if (!out) continue;
    Object.assign(s, out);
    made++;
    onScene(s);
  }
  if (todo.length && !made) throw lastError || new Error("The AI voice could not be made on this device.");
  return made;
}

async function upload(storyId, idx, wav, voice) {
  return fetchJson(`/api/stories/${storyId}/scenes/${idx}/audio?voice=${encodeURIComponent(voice)}`, {
    method: "PUT",
    headers: { "content-type": "audio/wav" },
    body: wav,
  });
}

async function fetchJson(url, init) {
  const res = await fetch(url, { ...init, credentials: "same-origin" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// Create a story (#/create) and the step-by-step pipeline that also makes the next episode of a series.
import { state, api, app, esc, mediaUrl, needsAccess, lightImage } from "/lib.js";
import { MOODS } from "/music.js";
import { narrateStory, isAiVoice, voiceSupported } from "/voice.js";

const STYLES = [
  "cinematic photoreal, 35mm film",
  "3D animated family film",
  "anime, hand-drawn, soft light",
  "watercolor storybook illustration",
  "dark fantasy oil painting",
  "black and white film noir",
  "retro sci-fi, neon, 1980s",
];

export function createView() {
  if (!needsAccess()) return;
  if (!state.me?.is_admin) {
    app().innerHTML = `<div class="empty"><h1>Stories are made by the KahaniTV team</h1><p>New stories and episodes come regularly. Watch them on Home and Reels.</p><a class="btn btn-primary" href="#/">Back home</a></div>`;
    return;
  }
  app().innerHTML = `
    <section class="create">
      <h1>Create a story</h1>
      <p>Write the idea. AI writes the script, paints each scene, narrates it and picks the music.</p>
      <form id="create-form">
        <div class="field">
          <label for="idea">Story idea</label>
          <textarea id="idea" required maxlength="1000" placeholder="A lonely lighthouse keeper finds a message in a bottle that predicts tomorrow's storm…"></textarea>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="kind">Story type</label>
            <select id="kind">
              <option value="series">Series: episode 1, ends on a cliffhanger</option>
              <option value="single">Complete story</option>
            </select>
          </div>
          <div class="field">
            <label for="format">Screen</label>
            <select id="format">
              <option value="vertical">Phone screen (vertical, like reels)</option>
              <option value="wide">Wide (TV / laptop)</option>
            </select>
          </div>
          <div class="field">
            <label for="style">Visual style</label>
            <select id="style">${STYLES.map((s) => `<option>${esc(s)}</option>`).join("")}</select>
          </div>
          <div class="field">
            <label for="scenes">Scenes</label>
            <select id="scenes">${[3, 4, 5, 6, 7, 8, 10].map((n) => `<option ${n === 6 ? "selected" : ""}>${n}</option>`).join("")}</select>
          </div>
          <div class="field">
            <label for="mood">Background music</label>
            <select id="mood">
              <option value="">Auto (AI picks to fit the story)</option>
              ${Object.entries(MOODS).map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join("")}
            </select>
          </div>
          <div class="field">
            <label for="lang">Language</label>
            <select id="lang"><option value="en">English</option><option value="hi">Hindi (हिन्दी)</option></select>
          </div>
          <div class="field">
            <label for="voice">Narrator</label>
            <select id="voice">
              <option value="ai">AI voice — woman (free, goes in the video)</option>
              <option value="ai-male">AI voice — man (free, goes in the video)</option>
              <option value="browser">Device voice (live only, not in the video)</option>
            </select>
            <div class="hint" id="voice-hint"></div>
          </div>
        </div>
        <button class="btn btn-primary" type="submit">✨ Generate story</button>
      </form>
      <div id="progress"></div>
    </section>`;

  const form = document.getElementById("create-form");
  const lang = document.getElementById("lang");
  const voice = document.getElementById("voice");
  const syncVoice = () => {
    const ai = isAiVoice(voice.value);
    document.getElementById("voice-hint").textContent = !ai ? ""
      : !voiceSupported() ? "This browser can't make the AI voice; use Chrome, Edge or Safari, or the device voice."
      : `The AI voice${lang.value === "hi" ? " speaks Hindi and" : ""} is made free on this device. The first time it downloads about 125 MB (once; Wi-Fi is better).`;
  };
  lang.addEventListener("change", syncVoice);
  voice.addEventListener("change", syncVoice);
  syncVoice();

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    const input = {
      idea: document.getElementById("idea").value.trim(),
      style: document.getElementById("style").value,
      scenes: Number(document.getElementById("scenes").value),
      lang: lang.value,
      voice: voice.value,
      mood: document.getElementById("mood").value || undefined,
      series: document.getElementById("kind").value === "series",
      format: document.getElementById("format").value,
    };
    await generate(input, null);
    submit.disabled = false;
  });
}

// Runs (or resumes) the pipeline: script -> each scene -> finish.
export async function generate(input, story) {
  const box = document.getElementById("progress");
  box.innerHTML = `
    <div class="progress" aria-live="polite">
      <div class="status" id="p-status">Writing the script…</div>
      <div class="bar"><div id="p-bar"></div></div>
      <div class="thumbs" id="p-thumbs"></div>
      <div class="error" id="p-error" hidden></div>
      <div class="actions" id="p-actions"></div>
    </div>`;
  const status = document.getElementById("p-status");
  const bar = document.getElementById("p-bar");
  const thumbs = document.getElementById("p-thumbs");
  const errorBox = document.getElementById("p-error");
  const actions = document.getElementById("p-actions");

  try {
    if (!story) {
      if (input.continue_of) status.textContent = "Writing the next episode…";
      story = await api("/api/stories", { method: "POST", body: input });
    }
    const total = story.scenes.length;
    thumbs.innerHTML = story.scenes.map((s) => `
      <figure>
        <div class="ph" id="ph-${s.idx}" ${s.image_key ? `style="background-image:url('${mediaUrl(s.image_key)}')"` : ""}></div>
        <figcaption>${s.idx + 1}. ${esc(s.narration)}</figcaption>
      </figure>`).join("");

    const updateBar = () => {
      const done = story.scenes.filter((x) => x.image_key).length;
      bar.style.width = `${Math.round((done / total) * 100)}%`;
    };
    updateBar();
    // The AI voice is made on this device while the server paints the pictures.
    let painting = "";
    let voiceNote = "";
    const show = () => { status.textContent = [painting, voiceNote].filter(Boolean).join(" · "); };
    const narrating = isAiVoice(story.voice) && story.scenes.some((s) => !s.audio_key)
      ? narrateStory(story, {
        voice: story.voice,
        onStatus: (msg) => { voiceNote = msg; show(); },
      }).then(
        (n) => { voiceNote = n < total ? "AI voice made for some scenes; the device voice reads the rest." : ""; },
        (err) => { voiceNote = `AI voice not made (${err.message}); the device voice will read it.`; },
      )
      : null;
    for (const s of story.scenes) {
      if (s.image_key) continue;
      painting = `“${story.title}” — painting scene ${s.idx + 1} of ${total}…`;
      show();
      const ph = document.getElementById(`ph-${s.idx}`);
      ph.classList.add("busy");
      const out = await api(`/api/stories/${story.id}/scenes/${s.idx}/render`, { method: "POST" });
      s.image_key = await lightImage(story.id, s.idx, out.image_key);
      ph.classList.remove("busy");
      ph.style.backgroundImage = `url('${mediaUrl(s.image_key)}')`;
      updateBar();
    }
    painting = narrating ? "Pictures ready" : "";
    show();
    if (narrating) await narrating;
    const voiceResult = voiceNote;
    status.textContent = "Finishing up…";
    await api(`/api/stories/${story.id}/finish`, { method: "POST" });
    const name = story.episode > 1 ? `Episode ${story.episode}: “${story.title}”` : `“${story.title}”`;
    status.textContent = `${name} is ready!${voiceResult ? ` ${voiceResult}` : ""}`;
    actions.innerHTML = `<a class="btn btn-primary" href="#/watch/${story.id}">▶ Watch now</a>`;
    // With Google Drive connected the story goes straight on to become a video file there:
    // the story page records it (it plays while recording) and uploads it.
    if (state.config.drive_video) {
      status.textContent = `${name} is ready!${voiceResult ? ` ${voiceResult}` : ""} Making the video and saving it to Google Drive…`;
      setTimeout(() => { location.hash = `#/watch/${story.id}/save`; }, voiceResult ? 4000 : 1200);
    }
  } catch (err) {
    if (err.redirected) return;
    errorBox.hidden = false;
    errorBox.textContent = err.message;
    status.textContent = story ? "Paused — a scene failed." : "Couldn't write the script.";
    actions.innerHTML = `<button class="btn" type="button" id="retry">↻ ${story ? "Continue" : "Try again"}</button>`;
    document.getElementById("retry").addEventListener("click", () => generate(input, story));
  }
}


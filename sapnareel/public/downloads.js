// #/downloads: episodes saved inside the app, to watch without internet.
import { app, esc, mediaUrl } from "/lib.js";
import { ico } from "/icons.js";
import { downloads, removeDownload, fmtSize, supported } from "/offline.js";

export function downloadsView() {
  const list = downloads();
  const total = list.reduce((n, d) => n + (d.size || 0), 0);
  app().innerHTML = `
    <section class="downloads">
      <h1>Downloads</h1>
      <p class="hint">${!supported()
        ? "This browser can't keep episodes offline. Open KahaniTV in Chrome or install the app."
        : list.length
          ? `${list.length} episode${list.length > 1 ? "s" : ""} · ${fmtSize(total)} · play without internet. Kept for 30 days.`
          : "Episodes you download play here without internet. Tap Download on any episode you can watch."}</p>
      ${list.length ? `<ul class="dl-list">
        ${list.map((d) => `
          <li class="dl" data-id="${esc(d.id)}">
            <a class="dl-main" href="#/watch/${esc(d.id)}">
              <span class="dl-thumb">${d.cover_key ? `<img src="${mediaUrl(d.cover_key)}" alt="" loading="lazy">` : ""}${ico("play", 22)}</span>
              <span class="dl-text"><strong>${esc(d.series_title || d.title)}</strong>
                <span>Episode ${d.episode || 1}${d.title && d.title !== d.series_title ? ` · ${esc(d.title.split(" — ").pop())}` : ""}</span>
                <small>${fmtSize(d.size || 0)}</small></span>
            </a>
            <button class="dl-del" data-del="${esc(d.id)}" aria-label="Delete download">${ico("trash", 20)}</button>
          </li>`).join("")}
      </ul>` : `<div class="dl-empty">${ico("download", 40)}<a class="btn btn-play" href="#/">Find something to watch</a></div>`}
    </section>`;
  app().querySelector(".dl-list")?.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-del]");
    if (!b || !confirm("Delete this download?")) return;
    b.disabled = true;
    await removeDownload(b.dataset.del);
    downloadsView();
  });
}

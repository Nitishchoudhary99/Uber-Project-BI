// One small set of line icons for the whole app (24 x 24, drawn with the text colour).
// ico("play") -> inline <svg>; parts with class "f" are filled, the rest are strokes.
const P = {
  play: `<path class="f" d="M7 4.6v14.8a1 1 0 0 0 1.52.85l12.1-7.4a1 1 0 0 0 0-1.7L8.52 3.75A1 1 0 0 0 7 4.6z"/>`,
  pause: `<rect class="f" x="6" y="4.5" width="4" height="15" rx="1.2"/><rect class="f" x="14" y="4.5" width="4" height="15" rx="1.2"/>`,
  heart: `<path d="M12 20.2s-7.6-4.6-7.6-10.4A4.3 4.3 0 0 1 12 7.1a4.3 4.3 0 0 1 7.6 2.7c0 5.8-7.6 10.4-7.6 10.4z"/>`,
  heartOn: `<path class="f" d="M12 20.2s-7.6-4.6-7.6-10.4A4.3 4.3 0 0 1 12 7.1a4.3 4.3 0 0 1 7.6 2.7c0 5.8-7.6 10.4-7.6 10.4z"/>`,
  plus: `<path d="M12 5v14M5 12h14"/>`,
  check: `<path d="M5 12.5l4.5 4.5L19 7.5"/>`,
  share: `<path d="M12 3.5v11M7.5 8 12 3.5 16.5 8M5 13.5V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-5.5"/>`,
  episodes: `<rect x="3.5" y="4" width="17" height="16" rx="2.5"/><path d="M3.5 9h17M8 4v5M12 4v5M16 4v5"/>`,
  back: `<path d="M15 5l-7 7 7 7"/>`,
  close: `<path d="M6 6l12 12M18 6 6 18"/>`,
  volume: `<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18.2 6.5a8 8 0 0 1 0 11"/>`,
  mute: `<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z"/><path d="m16 9.5 5 5M21 9.5l-5 5"/>`,
  music: `<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>`,
  full: `<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>`,
  pip: `<rect x="3" y="5" width="18" height="14" rx="2"/><rect class="f" x="12" y="11.5" width="7" height="5.5" rx="1"/>`,
  next: `<path class="f" d="M5.5 5.3v13.4a.8.8 0 0 0 1.24.67l9.6-6.7a.8.8 0 0 0 0-1.33l-9.6-6.7a.8.8 0 0 0-1.24.66z"/><path d="M18.5 5v14"/>`,
  prev: `<path class="f" d="M18.5 5.3v13.4a.8.8 0 0 1-1.24.67l-9.6-6.7a.8.8 0 0 1 0-1.33l9.6-6.7a.8.8 0 0 1 1.24.66z"/><path d="M5.5 5v14"/>`,
  download: `<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14"/>`,
  lock: `<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/>`,
  replay: `<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v4h4"/>`,
  search: `<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>`,
  mail: `<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4 7 8 6 8-6"/>`,
  trash: `<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/>`,
  sparkle: `<path d="M12 3.5 13.8 10l6.7 2-6.7 2L12 20.5 10.2 14l-6.7-2 6.7-2z"/>`,
  mic: `<rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5"/>`,
  film: `<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M8 4.5v15M16 4.5v15M3.5 9.5H8M3.5 14.5H8M16 9.5h4.5M16 14.5h4.5"/>`,
  expand: `<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>`,
};

export function ico(name, size = 22, cls = "") {
  return `<svg class="i ${cls}" viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${P[name] || ""}</svg>`;
}

/** The small KahaniTV mark shown in a corner of every reel and player. */
export const LOGO_MARK = `<span class="wm" aria-hidden="true"><img src="/icons/icon.svg" alt="" width="18" height="18"><span>Kahani<b>TV</b></span></span>`;

// The 3D feel: things tilt toward the finger or mouse, the home banner turns like a cube, icons flip.
// Scrolling effects (rows, Top 10, reels) are pure CSS in style.css, so they cost nothing here.
// Everything is off when the phone asks for reduced motion.
import { state } from "/lib.js";

const calm = matchMedia("(prefers-reduced-motion: reduce)");
export const reduced = () => calm.matches;

// ---------- Tilt: one listener for the whole app, so redrawn screens need no setup ----------

const TILT = ".card.poster, .plan, .notice, .end-next, .dl-main";
let tilted = null; // { host, el, rect, max }
let frame = 0;
let point = null;

function startTilt(host) {
  const el = host.matches(".card.poster") ? host.querySelector(".thumb") : host;
  if (!el) return;
  // Measured once, before it tilts (a tilted box measures differently and would shake).
  const rect = el.getBoundingClientRect();
  tilted = { host, el, rect, max: Math.min(16, 2600 / Math.max(rect.width, 160)) };
  el.classList.add("tilt");
}
function endTilt() {
  if (!tilted) return;
  cancelAnimationFrame(frame);
  frame = 0;
  tilted.el.classList.remove("tilt");
  for (const p of ["--rx", "--ry", "--gx", "--gy"]) tilted.el.style.removeProperty(p);
  tilted = null;
}
function drawTilt() {
  frame = 0;
  if (!tilted || !point) return;
  const { el, rect, max } = tilted;
  const x = Math.min(1, Math.max(0, (point.x - rect.left) / rect.width));
  const y = Math.min(1, Math.max(0, (point.y - rect.top) / rect.height));
  el.style.setProperty("--ry", `${((x - .5) * 2 * max).toFixed(1)}deg`);
  el.style.setProperty("--rx", `${((.5 - y) * 2 * max).toFixed(1)}deg`);
  el.style.setProperty("--gx", `${Math.round(x * 100)}%`);
  el.style.setProperty("--gy", `${Math.round(y * 100)}%`);
}
function onPoint(e) {
  if (reduced() || (e.type === "pointermove" && e.pointerType !== "mouse" && !tilted)) return;
  const host = e.target.closest?.(TILT) || null;
  if (host !== (tilted?.host || null)) {
    endTilt();
    if (host) startTilt(host);
  }
  if (!tilted) return;
  point = { x: e.clientX, y: e.clientY };
  frame ||= requestAnimationFrame(drawTilt);
}
document.addEventListener("pointermove", onPoint, { passive: true });
document.addEventListener("pointerdown", onPoint, { passive: true });
document.addEventListener("pointerup", (e) => { if (e.pointerType !== "mouse") endTilt(); }, { passive: true });
document.addEventListener("pointercancel", endTilt, { passive: true });
document.documentElement.addEventListener("pointerleave", endTilt, { passive: true });
document.addEventListener("scroll", endTilt, { passive: true, capture: true });

// Weak phones and "data saver" keep the simple movements and skip the decorations (particles, slow zoom).
const lite = () => reduced() || navigator.connection?.saveData || (navigator.deviceMemory || 8) <= 2 || (navigator.hardwareConcurrency || 8) <= 2;
if (lite()) document.documentElement.classList.add("lite");

// Tapping a poster: its picture grows out of the row and becomes the player's first screen.
document.addEventListener("click", (e) => {
  if (reduced() || e.defaultPrevented || e.button || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const img = e.target.closest?.(".card.poster")?.querySelector(".thumb img");
  if (!img?.complete || !img.naturalWidth) return;
  const r = img.closest(".pwrap").getBoundingClientRect();
  const fly = new Image();
  fly.src = img.currentSrc;
  fly.className = "fly";
  fly.alt = "";
  fly.style.cssText = `left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px`;
  document.body.append(fly);
  const k = Math.min(innerWidth / r.width, innerHeight / r.height) * .92;
  const to = `translate(${innerWidth / 2 - r.left - r.width / 2}px, ${innerHeight / 2 - r.top - r.height / 2}px)`;
  const a = fly.animate([
    { transform: "perspective(900px) translate(0,0) rotateY(0) scale(1)", opacity: 1 },
    { transform: `perspective(900px) ${to} rotateY(-14deg) scale(${k * .8})`, opacity: 1, offset: .6 },
    { transform: `perspective(900px) ${to} rotateY(0) scale(${k})`, opacity: 0 },
  ], { duration: 520, easing: "cubic-bezier(.3,.7,.2,1)" });
  a.onfinish = a.oncancel = () => fly.remove();
});

// A like throws a few hearts up.
document.addEventListener("click", (e) => {
  const b = e.target.closest?.('.reel-btn[data-act="like"], .pl-act#like');
  if (!b || !state.me || reduced() || b.classList.contains("on")) return;
  const r = b.getBoundingClientRect();
  for (let k = 0; k < 6; k++) {
    const h = document.createElement("i");
    h.className = "heart-fly";
    h.textContent = "\u2665";
    h.style.cssText = `left:${r.left + r.width / 2 - 9}px;top:${r.top}px`;
    document.body.append(h);
    const x = (Math.random() - .7) * 90, t = (Math.random() - .5) * 80;
    const a = h.animate([{ transform: "translate(0,0) scale(.4)", opacity: 1 }, { transform: `translate(${x}px,${-90 - Math.random() * 90}px) rotate(${t}deg) scale(1.3)`, opacity: 0 }],
      { duration: 700 + Math.random() * 400, easing: "cubic-bezier(.2,.7,.4,1)", fill: "forwards" });
    a.onfinish = () => h.remove();
  }
});

/** The light under the open tab slides to it. */
export function tabGlide() {
  const bar = document.querySelector(".tabbar");
  const on = bar?.querySelector("a.on");
  bar?.classList.toggle("none", !on);
  if (on?.offsetWidth) bar.style.setProperty("--tab-x", `${on.offsetLeft + on.offsetWidth / 2}px`);
}
window.addEventListener("resize", tabGlide);

// The air in the banner follows the story: embers, rain, hearts or golden dust.
const AIR = { horror: "embers", thriller: "embers", mystery: "dust", romantic: "hearts", sad: "rain" };
function air(hero) {
  if (lite()) return () => {};
  const box = document.createElement("div");
  box.className = "air";
  box.setAttribute("aria-hidden", "true");
  box.innerHTML = Array.from({ length: 12 }, (_, k) => {
    const d = 5 + Math.random() * 5;
    return `<i style="left:${Math.round((k + Math.random()) * 8.3)}%;--d:${d.toFixed(1)}s;--w:${(-Math.random() * d).toFixed(1)}s;--s:${(.5 + Math.random()).toFixed(2)}"></i>`;
  }).join("");
  hero.append(box);
  // Nothing moves while the banner is off screen.
  new IntersectionObserver(([e]) => hero.classList.toggle("away", !e.isIntersecting)).observe(hero);
  return (mood) => { box.className = `air ${AIR[mood] || "dust"}`; };
}

// Like, My List and the other round buttons flip like a coin when tapped.
document.addEventListener("click", (e) => {
  if (reduced()) return;
  const icon = e.target.closest?.(".reel-btn, .pl-act, .wi-tool, [data-save]")?.querySelector("b, .i");
  icon?.animate([{ transform: "perspective(200px) rotateY(0) scale(1)" }, { transform: "perspective(200px) rotateY(180deg) scale(1.25)" }, { transform: "perspective(200px) rotateY(360deg) scale(1)" }],
    { duration: 450, easing: "cubic-bezier(.3,.7,.3,1)" });
});

/** A new page swings up into place. Not used for the player and reels, which must start at once. */
export function pageIn(el) {
  if (reduced() || !el.animate) return;
  el.animate([{ opacity: 0, transform: "perspective(1200px) translate3d(0,24px,-90px) rotateX(-7deg)" }, { opacity: 1, transform: "perspective(1200px) translate3d(0,0,0) rotateX(0)" }],
    { duration: 340, easing: "cubic-bezier(.2,.8,.2,1)" });
}

// ---------- The home banner: a cube you can turn with a finger or the mouse ----------

const AUTO_MS = 6000;

/** Runs the banner in #hero. onShow(i) is called for each slide before it is seen (to load its picture). */
export function cube(hero, onShow) {
  const slides = [...hero.querySelectorAll(".slide")];
  const dots = [...hero.querySelectorAll(".dots button")];
  const n = slides.length;
  let i = 0;
  let timer = 0;
  const setAir = air(hero);
  const at = slides.map(() => null); // where each face is now: 0 front, -1 left, 1 right

  const place = (drag = 0, moving = false) => {
    slides.forEach((s, j) => {
      let p = j - i;
      if (n > 2) p = ((p + n + Math.floor(n / 2)) % n) - Math.floor(n / 2); // the last slide sits left of the first
      p = Math.max(-1.5, Math.min(1.5, p + drag));
      const jump = at[j] === null || Math.abs(p - at[j]) > 1.2; // changing sides: must not fly across the screen
      s.style.transition = moving || jump ? "none" : "";
      if (p) s.style.transformOrigin = p < 0 ? "100% 50%" : "0 50%";
      s.style.transform = p ? (reduced() ? `translate3d(${p * 100}%,0,0)` : `translate3d(${p * 100}%,0,0) rotateY(${p * 90}deg)`) : "translate3d(0%,0,0) rotateY(0deg)";
      s.style.setProperty("--shade", Math.min(.85, Math.abs(p)).toFixed(2));
      s.classList.toggle("near", Math.abs(p) < 1); // side faces are hidden once the turn ends
      at[j] = p;
    });
  };
  const wait = () => {
    clearInterval(timer);
    if (n > 1 && !reduced()) timer = setInterval(() => {
      if (!hero.isConnected) return stop();
      if (!document.hidden && window.scrollY < hero.offsetHeight) show(i + 1);
    }, AUTO_MS);
  };
  const show = (k) => {
    i = (k + n) % n;
    onShow(i);
    setAir(slides[i].dataset.mood);
    slides.forEach((s, j) => { s.classList.toggle("on", j === i); s.setAttribute("aria-hidden", String(j !== i)); s.inert = j !== i; });
    dots.forEach((d, j) => d.classList.toggle("on", j === i));
    place();
    wait();
  };

  hero.querySelector(".dots")?.addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) show(Number(b.dataset.i)); });

  // Turning by hand.
  let from = null;
  let turned = false;
  hero.addEventListener("dragstart", (e) => e.preventDefault());
  if (n > 1) {
    hero.addEventListener("pointerdown", (e) => { if (e.isPrimary && e.button === 0) { from = { x: e.clientX, id: e.pointerId, t: e.timeStamp }; turned = false; } });
    hero.addEventListener("pointermove", (e) => {
      if (!from || e.pointerId !== from.id) return;
      const dx = e.clientX - from.x;
      if (!turned) {
        if (Math.abs(dx) < 8) return;
        turned = true;
        clearInterval(timer);
        hero.setPointerCapture(from.id);
        onShow(i + 1);
        onShow(i - 1 + n);
      }
      // With two slides there is nothing beyond the ends, so the cube resists there.
      const d = Math.max(-1, Math.min(1, dx / hero.clientWidth));
      place(n === 2 && ((i === 0 && d > 0) || (i === 1 && d < 0)) ? d * .2 : d, true);
    });
    const drop = (e) => {
      if (!from || e.pointerId !== from.id) return;
      const dx = e.clientX - from.x;
      const flick = Math.abs(dx) > 30 && e.timeStamp - from.t < 300;
      const go = turned && e.type === "pointerup" && (flick || Math.abs(dx) > hero.clientWidth * .22);
      from = null;
      if (turned) show(go ? i + (dx < 0 ? 1 : -1) : i);
      setTimeout(() => { turned = false; }, 50); // a finger drag sends no click, so forget it soon
    };
    hero.addEventListener("pointerup", drop);
    hero.addEventListener("pointercancel", drop);
    // Letting go after a turn is not a tap on the Play button under the finger.
    hero.addEventListener("click", (e) => { if (turned) { e.preventDefault(); e.stopPropagation(); turned = false; } }, true);
  }

  // Depth: the picture and the text move apart as the mouse moves or the phone tilts.
  let pf = 0;
  const lean = (x, y) => {
    if (reduced()) return;
    cancelAnimationFrame(pf);
    pf = requestAnimationFrame(() => {
      hero.style.setProperty("--px", Math.max(-1, Math.min(1, x)).toFixed(2));
      hero.style.setProperty("--py", Math.max(-1, Math.min(1, y)).toFixed(2));
    });
  };
  hero.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse" && !turned) lean((e.clientX / hero.clientWidth - .5) * 2, (e.clientY / hero.clientHeight - .5) * 2);
  }, { passive: true });
  hero.addEventListener("pointerleave", () => lean(0, 0), { passive: true });
  let base = null;
  const onGyro = (e) => {
    if (!hero.isConnected) return stop();
    if (e.gamma == null || window.scrollY > hero.offsetHeight) return;
    base ||= { g: e.gamma, b: e.beta }; // however the phone is held now counts as straight
    lean((e.gamma - base.g) / 22, (e.beta - base.b) / 22);
  };
  // iPhones ask permission for this; we don't interrupt anyone for a visual effect.
  const gyro = matchMedia("(pointer: coarse)").matches && !reduced() && window.DeviceOrientationEvent && !DeviceOrientationEvent.requestPermission;
  if (gyro) window.addEventListener("deviceorientation", onGyro, { passive: true });

  function stop() {
    clearInterval(timer);
    window.removeEventListener("deviceorientation", onGyro);
  }
  show(0);
}

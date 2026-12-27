// Google One Tap: logged-out visitors get Google's "Continue as <name>" prompt, so signing up is one tap.
// The ID token goes to /api/auth/google/one-tap, which checks it against Google's public keys.
// Needs this site under "Authorized JavaScript origins" of the Google OAuth client.
import { state, api } from "/lib.js";
import { whenAhead } from "/stream.js";

let loaded = false;

/** Shows the prompt (once per page load) when Google login is set up and nobody is logged in. */
export function startOneTap(onLogin) {
  const clientId = state.config.google_client_id;
  if (loaded || !clientId || state.me) return;
  loaded = true;

  const handle = async (credential) => {
    try {
      const out = await api("/api/auth/google/one-tap", { method: "POST", body: { credential } });
      onLogin(out.user, !!out.created);
    } catch (err) {
      console.error("One Tap login failed:", err.message);
    }
  };
  window.sapnareelOneTap = handle; // also used by the tests

  const script = document.createElement("script");
  script.src = "https://accounts.google.com/gsi/client";
  script.async = true;
  script.onload = () => {
    const g = window.google?.accounts?.id;
    if (!g || state.me) return;
    g.initialize({
      client_id: clientId,
      callback: (r) => handle(r.credential),
      context: "signup",
      cancel_on_tap_outside: true,
      itp_support: true,
      use_fedcm_for_prompt: true,
    });
    g.prompt();
  };
  const add = () => { if (!state.me) document.head.appendChild(script); };
  if (!/^#\/(watch|reels)/.test(location.hash)) return add();
  // A film is opening: it gets the internet first, the prompt comes when it has enough ahead.
  setTimeout(() => {
    const v = document.querySelector(".reel.live video") || document.getElementById("video");
    if (v) whenAhead(v, 15, add);
    else add();
  }, 2500);
}

// Policy pages that payment gateways (Cashfree, Razorpay) ask every website to show before going live.
// TEMPLATES: read them, fill in your details (BUSINESS_NAME, SUPPORT_EMAIL,
// SUPPORT_PHONE, BUSINESS_ADDRESS as Text variables in the Cloudflare dashboard) and change
// anything that does not match how you run the business.
import { state, app, esc } from "/lib.js";

const UPDATED = "7 December 2026";

function details() {
  const c = state.config;
  return {
    name: esc(c.business_name || "KahaniTV"),
    email: esc(c.support_email || (c.mock ? "support@example.com" : "")),
    phone: esc(c.support_phone || ""),
    address: esc(c.business_address || ""),
  };
}

// "email us at ...", or the Contact page while no support email is set.
const mail = (d) => (d.email ? `<a href="mailto:${d.email}">${d.email}</a>` : `us (see <a href="#/contact">Contact</a>)`);

const PAGES = {
  contact: (d) => `
    <h1>Contact us</h1>
    <p>We usually reply within 24 hours.</p>
    <ul>
      ${d.email ? `<li>Email: <a href="mailto:${d.email}">${d.email}</a></li>` : ""}
      ${d.phone ? `<li>Phone: ${d.phone}</li>` : ""}
      ${d.address ? `<li>Address: ${d.address}</li>` : ""}
    </ul>
    <p>For a payment question, please include the Payment ID shown on your <a href="#/account">account page</a>.</p>`,

  terms: (d) => `
    <h1>Terms of use</h1>
    <p class="hint">Last updated ${UPDATED}</p>
    <p>KahaniTV is run by ${d.name}. By creating an account you agree to these terms.</p>
    <h2>Accounts</h2>
    <p>You need an account and an active pass (paid days) to watch stories. You can log in with Google, a code sent to your email, a code sent to your mobile number, or a password. Keep your email, phone, Google account and password secure; you are responsible for activity on your account.</p>
    <h2>Plan and autopay</h2>
    <p>KahaniTV is sold only as an autopay plan: ₹1 for a 1-day trial (once per account), then ₹299 every 14 days. Prices include applicable taxes unless stated otherwise. Payments are processed by our payment partner (Cashfree Payments or Razorpay).</p>
    <p>When you turn on autopay, you authorise us, through our payment partner (UPI Autopay, card or e-mandate), to debit ₹299 every 14 days. With the ₹1 trial, ₹1 is charged today and the first ₹299 is debited when the 24-hour trial ends (UPI and banks can take up to a day more); without the trial, the first ₹299 is charged today, or when your current pass ends. Each successful debit adds 14 days to your pass. Your UPI app or bank notifies you at least 24 hours before each debit.</p>
    <p>You can cancel autopay at any time from your account page. Cancelling stops all future debits; the days you have already paid for stay active. If a debit fails, our payment partner may retry it; if it keeps failing, autopay stops and your pass ends when its paid days run out.</p>
    <h2>AI-generated content</h2>
    <p>The stories on KahaniTV are made by the KahaniTV team with the help of AI (script, pictures, narration and music). Members watch them; members do not make stories.</p>
    <p>You may download the videos and share them for personal and non-commercial use. AI output can be inaccurate or unexpected; use it at your own judgement.</p>
    <h2>Fair use</h2>
    <p>Your account is for you. Do not share your login, resell access or copy the catalogue. We may limit or close accounts that misuse the service.</p>
    <h2>Changes</h2>
    <p>We may update these terms; the date above shows the latest version. Questions: ${mail(d)}.</p>`,

  privacy: (d) => `
    <h1>Privacy policy</h1>
    <p class="hint">Last updated ${UPDATED}</p>
    <h2>What we collect</h2>
    <ul>
      <li>Your name and the email address and/or mobile number you log in with. If you use "Continue with Google", we receive your name and email address from Google (nothing else, and never your Google password).</li>
      <li>A scrambled (hashed) form of your password, if you set one. Login codes are stored scrambled and deleted after use or after 10 minutes.</li>
      <li>What you watch: where you stopped in each episode, your likes and your My List, so the app can continue where you left off.</li>
      <li>Payment records: plan, amount, date, the payment ID and, for autopay, the subscription ID from our payment partner. We never see or store your card, UPI, bank or mandate details; our payment partner (Cashfree Payments or Razorpay) handles them.</li>
    </ul>
    <h2>How we use it</h2>
    <p>To run your account and pass, remember what you watched, show payment history and reply to support requests. We do not sell your data.</p>
    <h2>Who processes it</h2>
    <p>These services process data on our behalf: Cloudflare (hosting, database and AI models), Google (Sign in with Google, SMS login codes through Firebase, and storage of story pictures, narration and backups in Google Drive), Resend (login and password emails) and Cashfree Payments / Razorpay (payments).</p>
    <h2>Cookies</h2>
    <p>One login cookie keeps you signed in. Your device also stores app files for offline use and your settings (music on/off, playback speed, autoplay of the next episode).</p>
    <h2>Your choices</h2>
    <p>You can delete your stories at any time. To delete your account and data, email ${mail(d)}.</p>`,

  refund: (d) => `
    <h1>Refund and cancellation policy</h1>
    <p class="hint">Last updated ${UPDATED}</p>
    <p>Access is digital and starts immediately after payment, so payments are generally not refundable once used.</p>
    <ul>
      <li><strong>Charged but pass not active?</strong> If money was deducted and your pass did not switch on within 30 minutes, email ${mail(d)} with the Payment ID. We will switch it on or refund the full amount.</li>
      <li><strong>Charged twice for the same purchase?</strong> We refund the extra payment in full.</li>
      <li><strong>Service unavailable:</strong> if the service is down for most of your pass, contact us and we will add the lost days or refund the unused part.</li>
    </ul>
    <p>Approved refunds go back to the original payment method through our payment partner, usually within 5–7 working days.</p>
    <p><strong>Cancelling autopay:</strong> cancel any time from your <a href="#/account">account page</a>; no further debits are made after cancelling. A debit already made for the current 14 days is not refunded, except for the cases above (pass not switched on, double charge, service unavailable). If you were debited after cancelling, contact us and we will refund that debit in full.</p>`,

  delivery: (d) => `
    <h1>Delivery policy</h1>
    <p class="hint">Last updated ${UPDATED}</p>
    <p>KahaniTV sells digital access only; nothing is shipped. Your pass is delivered instantly: it switches on as soon as the payment is confirmed (usually within a few seconds) and you can see it on your <a href="#/account">account page</a>.</p>
    <p>If it has not switched on within 30 minutes, email ${mail(d)} with your Payment ID.</p>`,
};

export const POLICY_LINKS = [
  ["contact", "Contact"],
  ["terms", "Terms"],
  ["privacy", "Privacy"],
  ["refund", "Refunds"],
  ["delivery", "Delivery"],
];

export function policyView(name) {
  const page = PAGES[name] || PAGES.contact;
  app().innerHTML = `<article class="policy">${page(details())}</article>`;
}

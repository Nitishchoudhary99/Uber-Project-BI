// The picture prompt for one scene or cast portrait, shared by film.mjs (Cloudflare) and kaggle.mjs (Kaggle GPU),
// so a picture reads the same whichever machine paints it.
export function picturePrompt(series, scene) {
  const n = (scene.refs || []).length;
  const looks = (scene.refs || []).map((r) => series.cast?.[r]?.look).filter(Boolean);
  const keep = n
    ? `The reference image${n > 1 ? "s show" : " shows"} only how the characters look: keep their faces, age, hair and clothes, `
      + "but ignore the backgrounds, objects and poses there. Show only the people this scene describes, each one once. "
    : "";
  const body = scene.image_prompt
    || `Character portrait of ${scene.look}, upper body, looking at the camera, plain softly lit dark grey background`;
  const who = looks.length && scene.image_prompt ? ` Characters: ${looks.join("; ")}.` : "";
  const prompt = `${keep}${body}.${who} Style: ${series.style}. Cinematic film still, vertical 9:16 frame, `
    + "main subject well inside the frame, deep focus: every face and the main subject tack sharp, dramatic natural lighting, highly detailed, no text, no letters, no watermark.";
  return { prompt, body, who };
}

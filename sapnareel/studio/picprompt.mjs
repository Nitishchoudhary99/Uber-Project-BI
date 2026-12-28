// The picture prompt for one scene or cast portrait, shared by film.mjs (Cloudflare) and kaggle.mjs (Kaggle GPU),
// so a picture reads the same whichever machine paints it.
export function picturePrompt(series, scene) {
  const n = (scene.refs || []).length;
  const looks = (scene.refs || []).map((r) => scene.looks?.[r] || series.cast?.[r]?.look).filter(Boolean); // scene.looks: other clothes here
  const keep = n
    ? `The reference image${n > 1 ? "s show" : " shows"} only how the characters look: keep their faces, age${scene.looks ? " and hair, but not the clothes and things they wear there" : ", hair and clothes"}, `
      + "but ignore the backgrounds, objects and poses there. Show only the people this scene describes, each one once; everybody else in the picture has another face, age and clothes. "
    : "";
  const body = scene.image_prompt
    || `Character portrait of ${scene.look}, upper body, looking at the camera, plain softly lit dark grey background`;
  const who = looks.length && scene.image_prompt ? ` Characters: ${looks.join("; ")}.` : "";
  // A story that goes back in time has its own look and no modern things there: series.eras = [{ when: "1897", style, no }]
  const era = (series.eras || []).find((x) => body.includes(x.when));
  // light: "day" marks a daylight scene, so that a story of dark nights does not turn its mornings into nights too
  const style = scene.light === "day" && series.style_day ? series.style_day : series.style;
  const prompt = `${keep}${body}.${who} Style: ${era?.style || style}. ${era ? `Nothing modern anywhere: ${era.no}. ` : ""}Cinematic film still, vertical 9:16 frame, `
    + "main subject well inside the frame, deep focus: every face and the main subject tack sharp, dramatic natural lighting, highly detailed, the picture fills the frame to all four edges without a border, no text, no letters, no watermark.";
  return { prompt, body, who };
}

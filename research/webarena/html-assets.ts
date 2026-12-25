/** Static CSS, the slider script and the notice of the WebArena HTML report. */

export const CSS = `:root{--bg:#fff;--fg:#1c1c1c;--mute:#666;--line:#ddd;--ok:#2e7d32;--bad:#c62828;--after:#777}
@media (prefers-color-scheme:dark){:root{--bg:#161616;--fg:#e8e8e8;--mute:#999;--line:#333;--ok:#6fcf75;--bad:#ff7b72}}
body{background:var(--bg);color:var(--fg);font:14px/1.6 system-ui,sans-serif;max-width:1200px;margin:0 auto;padding:16px}
a{color:inherit}table{border-collapse:collapse;width:100%}td,th{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
.wrap{overflow-x:auto}.mute{color:var(--mute)}code{word-break:break-all}img{display:block;max-width:100%;max-height:calc(100vh - 190px);border:1px solid var(--line)}
.box,.event,.step{border:1px solid var(--line);border-radius:4px;padding:8px 12px;margin:10px 0}.event{border-style:dashed}
.step{border-left:5px solid var(--line)}.step.ok{border-left-color:var(--ok)}.step.problem{border-left-color:var(--bad)}.step.after{border-left-color:var(--after)}
.strip a{display:inline-block;min-width:26px;text-align:center;border:1px solid var(--line);border-radius:3px;margin:2px;text-decoration:none;font-size:12px}
.strip a.ok{border-color:var(--ok)}.strip a.problem{border-color:var(--bad);color:var(--bad)}
.met{color:var(--ok);font-weight:bold}.unmet{color:var(--bad);font-weight:bold}.unknown{color:var(--mute)}
.strip a[aria-current]{background:var(--fg);color:var(--bg);font-weight:bold}
body.task{max-width:1600px}.nav{position:sticky;top:0;background:var(--bg);display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;padding:6px 0;z-index:1}
.attempt-plans{flex-basis:100%;max-height:min(35vh,280px);overflow-y:auto}.attempt-plan[hidden]{display:none}
.attempt-strips{display:flex;flex-wrap:wrap;gap:4px 14px;flex-basis:100%}.attempt-strip{display:flex;align-items:center;gap:4px}
.attempt-strip .strip{margin:0}.attempt-label{white-space:nowrap;font-weight:bold}
.nav button{font:inherit;padding:4px 16px;cursor:pointer}.slider{display:flex;align-items:flex-start;overflow-x:auto;scroll-snap-type:x mandatory}
.slide{flex:0 0 100%;min-width:0;box-sizing:border-box;scroll-snap-align:start;padding:0 4px}.slide>:first-child{margin-top:0}.slide p{margin:4px 0}`;

export /**
 * The buttons and the arrow keys move one slide, and the number of the slide on screen is marked; without scripts the
 * slider still scrolls sideways.
 */
const SLIDER_SCRIPT = `<script>
const slider = document.querySelector(".slider");
const at = () => Math.round(slider.scrollLeft / slider.clientWidth);
const show = () => {
  const slide = slider.children[at()];
  const id = slide?.id;
  const attempt = slide?.dataset.attempt;
  for (const a of document.querySelectorAll(".nav .strip a")) {
    if (a.hash === "#" + id) a.setAttribute("aria-current", "step");
    else a.removeAttribute("aria-current");
  }
  for (const plan of document.querySelectorAll(".attempt-plan")) {
    plan.hidden = plan.dataset.planAttempt !== attempt;
  }
};
// A jump to a slide stops below the numbers, which stay on screen.
const fit = () => {
  const height = document.querySelector(".nav").offsetHeight + "px";
  for (const slide of slider.children) slide.style.scrollMarginTop = height;
};
const move = (by) => { slider.scrollLeft = (at() + by) * slider.clientWidth; };
for (const button of document.querySelectorAll("[data-move]")) button.onclick = () => move(Number(button.dataset.move));
addEventListener("keydown", (event) => {
  const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!by || event.altKey || event.ctrlKey || event.metaKey) return;
  event.preventDefault();
  move(by);
});
slider.addEventListener("scroll", show);
addEventListener("resize", () => { fit(); show(); });
fit();
show();
</script>`;

export const NOTICE = `<p class="mute">The step numbers shown start at 0 in each attempt (they differ from the run log's running numbers). Step colours and verdicts come from notes.json and are the estimate of the person or agent who looked at the run log (a task without notes.json has no verdict). Only the score and status of eval_result.json are shown; the rest of it is not read. Do not share this report: the images show typed values and the HAR holds cookies.</p>`;

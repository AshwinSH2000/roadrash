import { DISPLAY, MONO, el, overlay } from "./dom";

export interface LoadingScreen {
  /** Moves the bar toward `fraction` (0..1, never backwards) and shows `label`. */
  set(fraction: number, label: string): void;
  /** Fills the bar to 100%, then fades out and removes the screen. */
  finish(): Promise<void>;
  /** Removes the screen at once (on a startup error). */
  remove(): void;
}

/** Full-screen loading view shown between "Start race" and the first frame. */
export function showLoadingScreen(): LoadingScreen {
  const root = overlay(50, 0.88);
  root.style.display = "flex";
  root.style.gap = "18px";
  root.style.transition = "opacity 350ms ease";

  const title = el(
    "div",
    `font:900 56px/1 ${DISPLAY};letter-spacing:0.18em;text-transform:uppercase;text-shadow:0 4px 24px rgba(0,0,0,0.8);text-align:center`,
    "Road Rash",
  );
  const subtitle = el("div", `font:400 14px/1 ${MONO};letter-spacing:0.3em;opacity:0.7;margin-top:-8px`, "BROWSER EDITION");

  const spinnerStyle = document.createElement("style");
  spinnerStyle.textContent = "@keyframes rr-spin{to{transform:rotate(360deg)}}";
  const spinner = el(
    "div",
    "width:34px;height:34px;margin-top:18px;border-radius:50%;border:4px solid rgba(255,255,255,0.2);border-top-color:#ff9f1c;animation:rr-spin 0.8s linear infinite",
  );

  const track = el(
    "div",
    "width:min(360px,70vw);height:12px;border-radius:6px;background:rgba(255,255,255,0.15);overflow:hidden",
  );
  const fill = el("div", "height:100%;width:0%;background:#ff9f1c;border-radius:6px");
  track.appendChild(fill);
  const label = el("div", `font:400 13px/1 ${MONO};letter-spacing:0.15em;opacity:0.85`, "Loading…");
  const percent = el("div", `font:700 13px/1 ${MONO};letter-spacing:0.1em;opacity:0.7`, "0%");

  root.append(spinnerStyle, title, subtitle, spinner, track, percent, label);
  document.body.appendChild(root);

  // The shown value eases toward the target each frame, so coarse stage steps look continuous.
  let target = 0;
  let shown = 0;
  let raf = 0;
  const paint = (): void => {
    shown += (target - shown) * 0.18;
    if (target - shown < 0.0015) shown = target;
    fill.style.width = `${(shown * 100).toFixed(1)}%`;
    percent.textContent = `${Math.round(shown * 100)}%`;
    raf = shown < target ? requestAnimationFrame(paint) : 0;
  };
  const kick = (): void => {
    if (!raf) raf = requestAnimationFrame(paint);
  };

  return {
    set(fraction, text) {
      target = Math.max(target, Math.min(1, fraction));
      label.textContent = text;
      kick();
    },
    async finish() {
      target = 1;
      label.textContent = "Ready!";
      kick();
      // Wait for the bar to visibly reach 100% before starting.
      await new Promise<void>((resolve) => {
        const check = (): void => (shown >= 1 ? resolve() : void requestAnimationFrame(check));
        check();
      });
      await new Promise((r) => setTimeout(r, 200));
      root.style.opacity = "0";
      await new Promise((r) => setTimeout(r, 350));
      root.remove();
    },
    remove() {
      cancelAnimationFrame(raf);
      root.remove();
    },
  };
}

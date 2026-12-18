import { DISPLAY, el } from "./dom";

export interface TutorialCard {
  /** 1-based step number and the total, shown as dots. */
  step: number;
  total: number;
  title: string;
  body: string;
  /** Darken the world behind the controls: the game is held still, waiting for the player. */
  dim: boolean;
}

/**
 * The words of the tutorial: a card at the top of the screen, a "skip" button at the bottom,
 * and a dimming layer that sits behind the touch controls. The arrow and the glow are on the
 * controls themselves (`MobileInputManager.setTutorialFocus`). Nothing here takes touches
 * except the skip button.
 */
export class TutorialOverlay {
  private readonly dim: HTMLDivElement;
  private readonly card: HTMLDivElement;
  private readonly dots: HTMLDivElement;
  private readonly title: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private readonly skip: HTMLButtonElement;

  constructor(onSkip: () => void) {
    // Under the touch controls (z-index 15) so the control being taught stays bright.
    this.dim = el(
      "div",
      "position:fixed;inset:0;z-index:14;background:rgba(0,0,0,0.5);pointer-events:none;display:none",
    );
    this.card = el(
      "div",
      [
        "position:fixed",
        "top:14px",
        "left:50%",
        "transform:translateX(-50%)",
        "z-index:16",
        "display:none",
        "flex-direction:column",
        "align-items:center",
        "gap:4px",
        "min-width:220px",
        "max-width:60vw",
        "padding:10px 18px",
        "border-radius:12px",
        "background:rgba(0,0,0,0.78)",
        "border:2px solid #ffd21f",
        "color:#fff",
        "text-align:center",
        "pointer-events:none",
        `font-family:${DISPLAY}`,
      ].join(";"),
    );
    this.card.style.setProperty("zoom", "var(--ui-scale, 1)");
    this.dots = el("div", "display:flex;gap:6px;margin-bottom:2px");
    this.title = el("div", "font-weight:800;font-size:20px;letter-spacing:0.12em;color:#ffd21f");
    this.body = el("div", "font-weight:600;font-size:14px;line-height:1.3");
    this.card.append(this.dots, this.title, this.body);

    this.skip = el(
      "button",
      [
        "position:fixed",
        "bottom:12px",
        "left:50%",
        "transform:translateX(-50%)",
        "z-index:16",
        "display:none",
        "appearance:none",
        "padding:8px 16px",
        "border-radius:8px",
        "background:rgba(0,0,0,0.6)",
        "color:#fff",
        "border:2px solid rgba(255,255,255,0.6)",
        `font:700 12px/1 ${DISPLAY}`,
        "letter-spacing:0.12em",
        "text-transform:uppercase",
        "-webkit-tap-highlight-color:transparent",
        "touch-action:none",
      ].join(";"),
      "Skip tutorial",
    );
    this.skip.style.setProperty("zoom", "var(--ui-scale, 1)");
    this.skip.addEventListener("click", onSkip);
    document.body.append(this.dim, this.card, this.skip);
  }

  show(card: TutorialCard): void {
    this.card.style.display = "flex";
    this.skip.style.display = "block";
    this.dim.style.display = card.dim ? "block" : "none";
    this.title.textContent = card.title;
    this.body.textContent = card.body;
    this.dots.replaceChildren(
      ...Array.from({ length: card.total }, (_, i) =>
        el(
          "div",
          `width:8px;height:8px;border-radius:50%;background:${i < card.step ? "#ffd21f" : "rgba(255,255,255,0.3)"}`,
        ),
      ),
    );
  }

  hide(): void {
    this.card.style.display = "none";
    this.skip.style.display = "none";
    this.dim.style.display = "none";
  }
}

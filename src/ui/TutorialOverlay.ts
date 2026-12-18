import { DISPLAY, el } from "./dom";

export interface TutorialCard {
  /** 1-based step number and the total, shown as dots. */
  step: number;
  total: number;
  title: string;
  body: string;
  /** Darken the world behind the controls: the game is held still, waiting for the player. */
  dim: boolean;
  /** Show the tilt-your-phone picture, with a tick for each way the player has tilted so far. */
  tilt?: { left: boolean; right: boolean; /** Draw the rocking phone: touch only. */ phone: boolean };
  /** Keycaps to draw under the text, on a keyboard. */
  keys?: string[];
  /** A button under the text, e.g. to switch tilt on. */
  action?: { label: string; onTap: () => void };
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
  private readonly keysBox: HTMLDivElement;
  private readonly phone: HTMLDivElement;
  private readonly tiltBox: HTMLDivElement;
  private readonly tiltLeft: HTMLDivElement;
  private readonly tiltRight: HTMLDivElement;
  private readonly action: HTMLButtonElement;
  private onAction: (() => void) | null = null;

  constructor(onSkip: () => void, touch: boolean) {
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
    // A phone that rocks left and right, with a tick on each side once the player has tilted that way.
    this.tiltBox = el("div", "display:none;align-items:center;gap:14px;margin-top:4px");
    this.tiltLeft = el("div", "font-weight:800;font-size:13px;letter-spacing:0.08em;opacity:0.6");
    this.tiltRight = el("div", "font-weight:800;font-size:13px;letter-spacing:0.08em;opacity:0.6");
    const phone = el("div", "width:44px;height:44px;display:flex;align-items:center;justify-content:center");
    this.phone = phone;
    phone.innerHTML =
      '<svg width="44" height="44" viewBox="0 0 44 44" fill="none" stroke="#fff" stroke-width="3" stroke-linejoin="round">' +
      '<rect x="4" y="12" width="36" height="20" rx="4"/><circle cx="35" cy="22" r="1.6" fill="#fff"/></svg>';
    phone.firstElementChild!.animate(
      [{ transform: "rotate(-22deg)" }, { transform: "rotate(22deg)" }],
      { duration: 900, iterations: Infinity, direction: "alternate", easing: "ease-in-out" },
    );
    this.tiltBox.append(this.tiltLeft, phone, this.tiltRight);
    this.action = el(
      "button",
      [
        "display:none",
        "pointer-events:auto",
        "appearance:none",
        "margin-top:6px",
        "padding:8px 16px",
        "border-radius:8px",
        "background:#ffd21f",
        "color:#111",
        "border:none",
        `font:800 13px/1 ${DISPLAY}`,
        "letter-spacing:0.1em",
        "text-transform:uppercase",
        "-webkit-tap-highlight-color:transparent",
      ].join(";"),
    );
    this.action.addEventListener("click", () => this.onAction?.());
    this.keysBox = el("div", "display:none;align-items:center;gap:8px;margin-top:6px");
    this.card.append(this.dots, this.title, this.body, this.keysBox, this.tiltBox, this.action);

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
    if (!touch) {
      // On a keyboard the speed readout is bottom-centre, so the button goes to the bottom-right corner, and Esc works too.
      this.skip.style.left = "auto";
      this.skip.style.right = "16px";
      this.skip.style.bottom = "16px";
      this.skip.style.transform = "none";
      this.skip.textContent = "Skip tutorial (Esc)";
      window.addEventListener("keydown", (event) => {
        if (event.code === "Escape" && this.skip.style.display !== "none") onSkip();
      });
    }
    document.body.append(this.dim, this.card, this.skip);
  }

  show(card: TutorialCard): void {
    this.card.style.display = "flex";
    this.skip.style.display = "block";
    this.dim.style.display = card.dim ? "block" : "none";
    this.title.textContent = card.title;
    this.body.textContent = card.body;
    this.keysBox.style.display = card.keys ? "flex" : "none";
    this.keysBox.replaceChildren(
      ...(card.keys ?? []).map((key) =>
        key === "or"
          ? el("div", "font-weight:600;font-size:13px;opacity:0.75", "or")
          : el(
          "div",
          [
            "min-width:34px",
            "height:34px",
            "padding:0 8px",
            "box-sizing:border-box",
            "display:flex",
            "align-items:center",
            "justify-content:center",
            "border-radius:6px",
            "background:#2a2d33",
            "border:2px solid #fff",
            "border-bottom-width:4px",
            "font-weight:800",
            "font-size:15px",
          ].join(";"),
          key,
        ),
      ),
    );
    this.tiltBox.style.display = card.tilt ? "flex" : "none";
    this.phone.style.display = card.tilt?.phone ? "flex" : "none";
    if (card.tilt) {
      this.tiltLeft.textContent = `${card.tilt.left ? "\u2714" : "\u25C0"} LEFT`;
      this.tiltRight.textContent = `RIGHT ${card.tilt.right ? "\u2714" : "\u25B6"}`;
      this.tiltLeft.style.opacity = card.tilt.left ? "1" : "0.6";
      this.tiltLeft.style.color = card.tilt.left ? "#3ddc84" : "#fff";
      this.tiltRight.style.opacity = card.tilt.right ? "1" : "0.6";
      this.tiltRight.style.color = card.tilt.right ? "#3ddc84" : "#fff";
    }
    this.onAction = card.action?.onTap ?? null;
    this.action.style.display = card.action ? "block" : "none";
    if (card.action) this.action.textContent = card.action.label;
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

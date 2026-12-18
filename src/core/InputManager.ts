/**
 * Raw keyboard state tracker. Deliberately generic (no game-specific "actions"
 * schema) so later systems (combat, menus, etc.) can query whatever keys they
 * need without this module having to know about them in advance.
 */
export class InputManager {
  private readonly downKeys = new Set<string>();
  private readonly justPressedKeys = new Set<string>();
  /** While the tutorial runs, the only keys that count; null means all of them do. */
  private allowedKeys: ReadonlySet<string> | null = null;

  constructor() {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
  }

  /** Tutorial mode: only these keys respond. `null` puts every key back. */
  setAllowedKeys(codes: readonly string[] | null): void {
    this.allowedKeys = codes ? new Set(codes) : null;
  }

  private isAllowed(code: string): boolean {
    return !this.allowedKeys || this.allowedKeys.has(code);
  }

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    // A key the tutorial has not unlocked leaves no press behind to be picked up later.
    if (!this.downKeys.has(event.code) && this.isAllowed(event.code)) {
      this.justPressedKeys.add(event.code);
    }
    this.downKeys.add(event.code);
  };

  private readonly onKeyUp = (event: KeyboardEvent): void => {
    this.downKeys.delete(event.code);
  };

  isDown(code: string): boolean {
    return this.isAllowed(code) && this.downKeys.has(code);
  }

  isAnyDown(codes: string[]): boolean {
    return codes.some((code) => this.isDown(code));
  }

  wasJustPressed(code: string): boolean {
    return this.isAllowed(code) && this.justPressedKeys.has(code);
  }

  /** Call once per fixed physics step, after all systems have queried this step's input. */
  endStep(): void {
    this.justPressedKeys.clear();
  }
}

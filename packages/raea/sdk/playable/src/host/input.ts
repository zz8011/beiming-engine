// A person's input as beiming-raea's FrameInput, in composition px: keys held, the primary pointer and every finger down.
// The stage is the composition scaled uniformly into the screen, so each point is mapped back through its box.
// A press is kept until a step has read it: the game steps at its fps (33 ms at 30), and a quick tap, or one on a phone
// that drops frames, goes down and up between two steps, which a fold reading only what is held would never see.
import type { FrameInput } from "beiming-raea";

/** window.addEventListener typed by the event's name (bun's globals type the bare addEventListener loosely) */
function on<K extends keyof WindowEventMap>(type: K, f: (e: WindowEventMap[K]) => void) {
  window.addEventListener(type, f);
}

export class Input {
  private keys = new Set<string>();
  private pointer?: { x: number; y: number; down: boolean };
  private touches = new Map<number, { x: number; y: number }>();
  /** pressed since the last step read the input: each finger where it last was, whether the pointer went down, keys */
  private unread = new Map<number, { x: number; y: number }>();
  private pressUnread = false;
  private keysUnread = new Set<string>();
  /** set on the first touch, click or key: networks keep sound off until then */
  touched = false;
  private firstTouch: (() => void)[] = [];

  constructor(private stage: HTMLElement, private size: () => { width: number; height: number }) {
    const at = (e: PointerEvent) => {
      const r = this.stage.getBoundingClientRect();
      const { width, height } = this.size();
      return { x: ((e.clientX - r.left) / r.width) * width, y: ((e.clientY - r.top) / r.height) * height };
    };
    const first = () => {
      if (this.touched) return;
      this.touched = true;
      for (const f of this.firstTouch) f();
    };
    on("pointerdown", (e) => {
      first();
      const p = at(e);
      this.pointer = { ...p, down: true };
      this.touches.set(e.pointerId, p);
      this.unread.set(e.pointerId, p);
      this.pressUnread = true;
    });
    on("pointermove", (e) => {
      const p = at(e);
      if (e.isPrimary) this.pointer = { ...p, down: this.pointer?.down ?? false };
      if (this.touches.has(e.pointerId)) this.touches.set(e.pointerId, p);
      if (this.unread.has(e.pointerId)) this.unread.set(e.pointerId, p);
    });
    const up = (e: PointerEvent) => {
      if (e.isPrimary && this.pointer) this.pointer = { ...this.pointer, down: false };
      this.touches.delete(e.pointerId);
    };
    on("pointerup", up);
    on("pointercancel", up);
    on("keydown", (e) => {
      first();
      this.keys.add(e.key);
      this.keysUnread.add(e.key);
    });
    on("keyup", (e) => this.keys.delete(e.key));
    on("blur", () => this.keys.clear());
  }

  /** Runs `f` on the first touch, click or key */
  onFirstTouch(f: () => void) {
    if (this.touched) f();
    else this.firstTouch.push(f);
  }

  /** This step's input, marked live (a person is playing: beiming-raea/games' fold reads it so). What went down since the last
   * step counts as held for this one, even if it is already up: the next step sees it let go. */
  now(): FrameInput & { live: true } {
    const keys = new Set([...this.keys, ...this.keysUnread]);
    const touches = new Map([...this.unread, ...this.touches]);
    const pointer = this.pointer && { ...this.pointer, down: this.pointer.down || this.pressUnread };
    this.unread.clear();
    this.pressUnread = false;
    this.keysUnread.clear();
    return {
      keys: [...keys],
      ...(pointer ? { pointer } : {}),
      ...(touches.size ? { touches: [...touches].map(([id, p]) => ({ id, ...p })) } : {}),
      live: true,
    };
  }
}

import { PadButton } from '../core/types';
import type { PadState } from '../core/types';

/** Keyboard keys by `KeyboardEvent.key` (letters lowercase). Layout-dependent, so labels match what is printed on the keys. */
const KEY_MAP: Record<string, PadButton> = {
  ArrowUp: PadButton.UP,
  ArrowDown: PadButton.DOWN,
  ArrowLeft: PadButton.LEFT,
  ArrowRight: PadButton.RIGHT,
  z: PadButton.CROSS,
  x: PadButton.CIRCLE,
  a: PadButton.SQUARE,
  s: PadButton.TRIANGLE,
  q: PadButton.L1,
  w: PadButton.R1,
  '1': PadButton.L2,
  '2': PadButton.R2,
  Enter: PadButton.START,
  Backspace: PadButton.SELECT,
};

const STICK_DEADZONE = 0.5;

/** Standard Gamepad mapping: button index -> PS1 button. */
const PAD_MAP: [number, PadButton][] = [
  [0, PadButton.CROSS],
  [1, PadButton.CIRCLE],
  [2, PadButton.SQUARE],
  [3, PadButton.TRIANGLE],
  [4, PadButton.L1],
  [5, PadButton.R1],
  [6, PadButton.L2],
  [7, PadButton.R2],
  [8, PadButton.SELECT],
  [9, PadButton.START],
  [10, PadButton.L3],
  [11, PadButton.R3],
  [12, PadButton.UP],
  [13, PadButton.DOWN],
  [14, PadButton.LEFT],
  [15, PadButton.RIGHT],
];

function buttonForKey(e: KeyboardEvent): PadButton | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey) return undefined; // keep browser shortcuts working
  if (e.key === 'Shift') return e.location === KeyboardEvent.DOM_KEY_LOCATION_RIGHT ? PadButton.SELECT : undefined;
  return KEY_MAP[e.key.length === 1 ? e.key.toLowerCase() : e.key];
}

function activeGamepad(): Gamepad | undefined {
  for (const g of navigator.getGamepads()) {
    if (g?.connected) return g;
  }
  return undefined;
}

/** Frontend options. `analog` = DualShock with sticks as axes; false = digital pad, left stick acts as D-Pad. */
export const inputOptions = { analog: true };

function axisByte(v: number | undefined): number {
  const x = Math.max(-1, Math.min(1, v ?? 0));
  return Math.max(0, Math.min(255, Math.round(0x80 + x * 127.5)));
}

function gamepadButtons(pad: Gamepad | undefined): number {
  if (!pad) return 0;
  let bits = 0;
  for (const [index, bit] of PAD_MAP) {
    if (pad.buttons[index]?.pressed) bits |= bit;
  }
  if (!inputOptions.analog) {
    const x = pad.axes[0] ?? 0;
    const y = pad.axes[1] ?? 0;
    if (x < -STICK_DEADZONE) bits |= PadButton.LEFT;
    if (x > STICK_DEADZONE) bits |= PadButton.RIGHT;
    if (y < -STICK_DEADZONE) bits |= PadButton.UP;
    if (y > STICK_DEADZONE) bits |= PadButton.DOWN;
  }
  return bits;
}

const RUMBLE_MIN_INTERVAL_MS = 100;

/** Collects keyboard state via events and merges it with the first connected gamepad on each poll(). */
export class Input {
  private keys = 0;
  private rumbleKey = 0;
  private rumbleTime = -Infinity;

  constructor() {
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
    window.addEventListener('blur', () => {
      this.keys = 0;
    });
  }

  private onKey(e: KeyboardEvent, down: boolean): void {
    const bit = buttonForKey(e);
    if (bit === undefined) return;
    e.preventDefault();
    if (down) this.keys |= bit;
    else this.keys &= ~bit;
  }

  /** Current pad state (OR of PadButton bits). */
  poll(): number {
    return this.keys | gamepadButtons(activeGamepad());
  }

  /** Writes buttons and stick axes into a pad and forwards its rumble outputs to the gamepad. */
  update(pad: PadState): void {
    const g = activeGamepad();
    pad.buttons = this.keys | gamepadButtons(g);
    pad.analog = inputOptions.analog;
    if (g && inputOptions.analog) {
      pad.lx = axisByte(g.axes[0]);
      pad.ly = axisByte(g.axes[1]);
      pad.rx = axisByte(g.axes[2]);
      pad.ry = axisByte(g.axes[3]);
    } else {
      pad.lx = pad.ly = pad.rx = pad.ry = 0x80;
    }
    this.applyRumble(g, pad.rumbleSmall, pad.rumbleLarge, performance.now());
  }

  private applyRumble(g: Gamepad | undefined, small: number, large: number, now: number): void {
    const key = (small ? 256 : 0) | large;
    if (key === this.rumbleKey || now - this.rumbleTime < RUMBLE_MIN_INTERVAL_MS) return;
    const actuator = g?.vibrationActuator;
    if (!actuator) return;
    this.rumbleKey = key;
    this.rumbleTime = now;
    actuator
      .playEffect('dual-rumble', {
        startDelay: 0,
        duration: key ? 1000 : 0,
        weakMagnitude: small ? 1 : 0,
        strongMagnitude: large / 255,
      })
      .catch(() => undefined);
  }
}

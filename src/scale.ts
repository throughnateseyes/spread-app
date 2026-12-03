// The spacing scale. Every gap and padding sits on one ladder of multiples of a board's base unit,
// so spacing made by Claude and spacing nudged by hand land on the same few values.
//
// The unit follows the board's size: 4 on a 600px email or a Letter page, 8 on a 1080px slide. So
// the ladder reads 0 2 4 8 12 16 24 32 48 64 96 on an email and 0 4 8 16 24 32 48 64 96 128 192 on a
// carousel. A board can override its unit (`spaceUnit`), e.g. 2 for a dense resume.
//
// Spacing also says what belongs together. The six roles name how close two things are, from parts
// of one element out to the page inset, and each level is at least twice the one inside it.
import type { Doc } from './types';

/** Multiples of the unit that make up the scale. */
export const LADDER = [0, 0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24] as const;

export type SpaceRole = 'inside' | 'related' | 'item' | 'group' | 'section' | 'page';

/** Each role as a multiple of the unit. */
export const ROLE_STEP: Record<SpaceRole, number> = {
  /** Parts of one element: an icon and its label, the lines of a sign-off. */
  inside: 1,
  /** Lines of one unit: eyebrow and headline, title and meta, label and value. */
  related: 2,
  /** Equals in a list: rows, paragraphs, cards in a grid. */
  item: 3,
  /** Between groups: the heading unit and the body, the body and the details. */
  group: 6,
  /** Between sections. */
  section: 12,
  /** The outer inset from the edge of the page or slide. */
  page: 8,
};

/** Roles from tightest to loosest, the order they nest in. `page` stands apart: it's an inset, not a gap. */
export const ROLE_ORDER: SpaceRole[] = ['inside', 'related', 'item', 'group', 'section'];

export const isSpaceRole = (v: unknown): v is SpaceRole => typeof v === 'string' && v in ROLE_STEP;

type Sized = Pick<Doc, 'kind' | 'slideWidth' | 'slideHeight'> & { spaceUnit?: number };

/** The board's base unit: its own if set, else 4 at 600 wide, doubling with size (8 at 1080). */
export function spaceUnit(board: Sized): number {
  if (board.spaceUnit && board.spaceUnit > 0) return board.spaceUnit;
  // An email grows downward, so its width is the side that says how big it is.
  const side = board.kind === 'email' ? board.slideWidth : Math.min(board.slideWidth, board.slideHeight);
  const unit = 4 * 2 ** Math.round(Math.log2(Math.max(1, side) / 600));
  return Math.min(16, Math.max(2, unit));
}

/** Every value on the board's scale, smallest first. */
export function scaleSteps(board: Sized): number[] {
  const u = spaceUnit(board);
  return LADDER.map((m) => m * u);
}

export function isOnScale(value: number, board: Sized): boolean {
  return scaleSteps(board).some((s) => Math.abs(s - value) < 0.01);
}

/** The nearest value on the scale. A tie goes to the smaller one; past the top it stays as it is. */
export function snapToScale(value: number, board: Sized): number {
  const steps = scaleSteps(board);
  if (!(value > 0)) return 0;
  if (value >= steps[steps.length - 1]) return value;
  let best = steps[0];
  for (const s of steps) if (Math.abs(s - value) < Math.abs(best - value)) best = s;
  return best;
}

/** The next value up or down the scale from wherever `value` is. */
export function stepAlong(value: number, board: Sized, dir: 1 | -1): number {
  const steps = scaleSteps(board);
  if (dir > 0) return steps.find((s) => s > value + 0.01) ?? value;
  return [...steps].reverse().find((s) => s < value - 0.01) ?? 0;
}

/** What a role comes to on this board, in its units (px or pt). */
export function roleValue(role: SpaceRole, board: Sized): number {
  return ROLE_STEP[role] * spaceUnit(board);
}

/** The role whose value this is on this board, if any. */
export function roleOf(value: number, board: Sized): SpaceRole | null {
  return ROLE_ORDER.find((r) => Math.abs(roleValue(r, board) - value) < 0.01) ?? null;
}

/** A gap or padding given as a role name or a number, as a number on this board. Unknown names are null. */
export function resolveSpace(v: unknown, board: Sized): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (isSpaceRole(v)) return roleValue(v, board);
  return null;
}

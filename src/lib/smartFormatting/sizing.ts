// The sizing search of smart formatting (043): per part, the largest staff that fits one page with
// nothing cut off, then the largest fingerings at that staff, then a smaller staff only when that
// makes small fingerings noticeably larger. Pure: the layouts come from an injected `fit`, so the
// decisions are tested without the engine (sheetSizes.ts wires it to the renderer).
import type { TrimSide } from "./types";
import {
  DEFAULT_MIN_STAFF_SPACE_MM,
  DEFAULT_TARGET_PAGES,
  SHEET_UNITS,
  SIZING_CONSTANTS,
  type SizingConstants,
  type TargetPages,
} from "./sizingConstants";

/** What one layout of the part gave. */
export type FitOutcome = {
  pages: number;
  /** How far the page's elements cross each side, in mm (0 = inside); all 0 when `pages` > 1. */
  trim: Readonly<Record<TrimSide, number>>;
  /** Whether everything that crosses the left or right side is a marking 044 can move. */
  sidesMovable: boolean;
  /** Whether the part has fingerings. */
  fingered: boolean;
};

/**
 * Within `maxPages` (default 1), nothing cut off at the top or bottom, and on the left or right
 * only markings that can be moved back in (044).
 */
export function fits(outcome: FitOutcome, maxPages = 1): boolean {
  const { pages, trim, sidesMovable } = outcome;
  return pages >= 1 && pages <= maxPages && trim.top === 0 && trim.bottom === 0 && (sidesMovable || (trim.left === 0 && trim.right === 0));
}

export type SizingWarning = "STAFF_REDUCED_FOR_FINGERINGS" | "SHEET_SPACING_TIGHTENED" | `TRIMMED_${Uppercase<TrimSide>}`;

export type SizingResult<Spacing> = {
  staffSpaceMm: number;
  /** The fingering scale chosen; null for a part without fingerings. */
  fingeringScale: number | null;
  /** The spacing the sizes were found with: `spacings[0]` unless the part fit no staff with it. */
  spacing: Spacing;
  /** The stage that decided: A (staff only), B (fingerings grown at that staff) or C (trade-off). */
  stage: "A" | "B" | "C";
  /** Whether the chosen layout fits (false: nothing did, and this is the best attempt). */
  fits: boolean;
  pages: number;
  trim: Readonly<Record<TrimSide, number>>;
  /** The staff space before the trade-off, when stage C took a smaller one. */
  reducedFromMm?: number;
  /** Distinct layouts the search asked for. */
  layouts: number;
  warnings: readonly SizingWarning[];
};

export type SizingInput<Spacing> = {
  /** Lays the part out at a staff size (Verovio unit), fingering scale and spacing. */
  fit: (unit: number, fingeringScale: number, spacing: Spacing) => Promise<FitOutcome>;
  /** The part's own spacing first, then tighter ones tried only when no staff fits with it. */
  spacings: readonly [Spacing, ...Spacing[]];
  /** Sizes the search keeps instead of choosing: their stage is skipped. */
  fixed?: { staffSpaceMm?: number; fingeringScale?: number };
  /** Minimum allowed staff space in mm (default 1.0 mm). */
  minStaffSpaceMm?: number;
  /** Page budget: 1 (default), 2, or "auto" (smallest feasible page count >= minStaffSpaceMm). */
  targetPages?: TargetPages;
  constants?: SizingConstants;
  /** Checked before every layout. */
  signal?: AbortSignal;
};

const SIDES: readonly TrimSide[] = ["top", "bottom", "left", "right"];
const round = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
/** Staff space in mm for a Verovio unit (half a staff space, in tenths of a mm). */
export const staffMm = (unit: number) => round(unit / 5, 4);
/** Height of the fingering digits in mm. */
export const fingerMm = (fingeringScale: number, staffSpaceMm: number, constants: SizingConstants = SIZING_CONSTANTS) =>
  fingeringScale * staffSpaceMm * constants.digitHeight;

/** The fingering scales tried, smallest first. */
export function fingeringScales(constants: SizingConstants = SIZING_CONSTANTS): number[] {
  const steps = Math.round((constants.fingeringMax - constants.fingeringMin) / constants.fingeringStep);
  return Array.from({ length: steps + 1 }, (_, i) => round(constants.fingeringMin + i * constants.fingeringStep, 3));
}

/**
 * Index of the largest staff (units, largest first) that fits, null when none does, or "pages" when
 * the part takes more than one page even at the smallest staff. As in the renderer's largestFitting,
 * the smallest staff is laid out first and a binary search finds where the sizes that fit start: a
 * smaller staff never takes more pages. Trimming is not as regular (Verovio can stretch a single
 * system a little past the right edge at the smallest staffs), so the smallest staff only has to
 * take one page for the search to go on.
 */
async function largestUnit(
  units: readonly number[],
  outcomeAt: (unit: number) => Promise<FitOutcome>,
  maxPages = 1,
): Promise<number | null | "pages"> {
  const last = units.length - 1;
  if ((await outcomeAt(units[last])).pages > maxPages) {return "pages";}
  let low = 0, high = last; // the largest that may fit
  while (low < high) {
    const middle = (low + high) >> 1;
    if (fits(await outcomeAt(units[middle]), maxPages)) {high = middle;} else {low = middle + 1;}
  }
  return fits(await outcomeAt(units[high]), maxPages) ? high : null;
}

/** Index of the largest scale (smallest first) that fits, given that scales[from] does. */
async function largestScale(scales: readonly number[], from: number, fitsAt: (scale: number) => Promise<boolean>): Promise<number> {
  let low = from, high = scales.length - 1; // scales[low] fits
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (await fitsAt(scales[middle])) {low = middle;} else {high = middle - 1;}
  }
  return low;
}

/**
 * Chooses the staff and fingering sizes of one part:
 * A. the largest staff that fits with the smallest fingerings (tighter spacing only when none does);
 * B. at that staff, the largest fingerings that fit;
 * C. for k = 1…K steps smaller, the largest fingerings that fit, taken at the first k where they grow
 *    by at least gainMinMm, the staff stays at least staffMinMm and the fingerings of B were below
 *    fingerComfortMm.
 * Deterministic, and each layout is asked for once: at most 8 layouts without fingerings and 28
 * with them, with the default constants.
 */
export async function searchSizes<Spacing>(input: SizingInput<Spacing>): Promise<SizingResult<Spacing>> {
  const constants = input.constants ?? SIZING_CONSTANTS;
  const { fixed = {}, signal } = input;
  const minStaffSpaceMm = input.minStaffSpaceMm ?? DEFAULT_MIN_STAFF_SPACE_MM;
  const targetPages = input.targetPages ?? DEFAULT_TARGET_PAGES;
  const fixedUnit = fixed.staffSpaceMm === undefined ? undefined : fixed.staffSpaceMm * 5;
  const eligibleUnits = SHEET_UNITS.filter((candidate) => staffMm(candidate) >= minStaffSpaceMm - 1e-9);
  const units = fixedUnit === undefined
    ? (eligibleUnits.length > 0 ? eligibleUnits : [SHEET_UNITS[0]])
    : [fixedUnit];
  const scales = fixed.fingeringScale === undefined ? fingeringScales(constants) : [fixed.fingeringScale];

  const outcomes = new Map<string, FitOutcome>();
  const layout = async (unit: number, scale: number, spacing: number): Promise<FitOutcome> => {
    const key = `${unit}|${scale}|${spacing}`;
    const known = outcomes.get(key);
    if (known) {return known;}
    signal?.throwIfAborted();
    const outcome = await input.fit(unit, scale, input.spacings[spacing]);
    signal?.throwIfAborted();
    outcomes.set(key, outcome);
    return outcome;
  };
  const result = async (
    unit: number, scale: number, spacing: number, stage: SizingResult<Spacing>["stage"],
    maxPages = 1, extra: Partial<SizingResult<Spacing>> = {},
  ): Promise<SizingResult<Spacing>> => {
    const outcome = await layout(unit, scale, spacing);
    const fit = fits(outcome, maxPages);
    const warnings: SizingWarning[] = [];
    if (extra.reducedFromMm !== undefined) {warnings.push("STAFF_REDUCED_FOR_FINGERINGS");}
    if (spacing > 0) {warnings.push("SHEET_SPACING_TIGHTENED");}
    if (!fit) {
      for (const side of SIDES) {if (outcome.trim[side] > 0) {warnings.push(`TRIMMED_${side.toUpperCase() as Uppercase<TrimSide>}`);}}
    }
    return {
      staffSpaceMm: staffMm(unit), fingeringScale: outcome.fingered ? scale : null, spacing: input.spacings[spacing], stage,
      fits: fit, pages: outcome.pages, trim: { ...outcome.trim }, ...extra, layouts: outcomes.size, warnings,
    };
  };

  // A. The largest staff that fits with the smallest fingerings; a tighter spacing only when the
  // part takes more than one page at every staff size (as the renderer does).
  const smallest = scales[0];
  let maxPages = 1;
  let found: number | null | "pages" = "pages", spacing = 0;
  for (; spacing < input.spacings.length; spacing++) {
    const at = spacing;
    found = await largestUnit(units, (unit) => layout(unit, smallest, at), 1);
    if (found !== "pages") {break;}
  }
  if (found === "pages" && targetPages !== 1) {
    if (targetPages === 2) {
      maxPages = 2;
      for (let at = 0; at < input.spacings.length; at++) {
        const candidate = await largestUnit(units, (unit) => layout(unit, smallest, at), 2);
        if (candidate !== "pages") {
          found = candidate;
          spacing = at;
          break;
        }
      }
    } else {
      let bestPages = Infinity;
      let bestSpacing = 0;
      for (let at = 0; at < input.spacings.length; at++) {
        const smallestOutcome = await layout(units[units.length - 1], smallest, at);
        if (smallestOutcome.pages < bestPages) {
          bestPages = smallestOutcome.pages;
          bestSpacing = at;
        }
        if (bestPages <= 2) {break;}
      }
      maxPages = Number.isFinite(bestPages) ? Math.max(2, bestPages) : 2;
      spacing = bestSpacing;
      found = await largestUnit(units, (unit) => layout(unit, smallest, bestSpacing), maxPages);
    }
  }
  if (found === null || found === "pages") {
    // Nothing fits: the best attempt, as the renderer draws it (smallest staff, the part's spacing).
    return result(units[units.length - 1], smallest, 0, "A", maxPages);
  }
  const unit = units[found];
  const atStaff = await layout(unit, smallest, spacing);
  if (!atStaff.fingered || scales.length === 1) {return result(unit, smallest, spacing, "A", maxPages);}

  // B. The largest fingerings at that staff.
  const best = scales[await largestScale(scales, 0, async (scale) => fits(await layout(unit, scale, spacing), maxPages))];
  const bestMm = fingerMm(best, staffMm(unit), constants);

  // C. A smaller staff, when small fingerings grow enough with it.
  const effectiveMinMm = Math.max(constants.staffMinMm, minStaffSpaceMm);
  if (fixedUnit === undefined && bestMm < constants.fingerComfortMm) {
    for (let k = 1; k <= constants.tradeOffSteps && found + k < units.length; k++) {
      const smaller = units[found + k];
      if (staffMm(smaller) < effectiveMinMm - 1e-9) {break;}
      // The smallest scale that would grow the fingerings enough at this staff: when it does not
      // fit, no larger one does.
      const needed = scales.findIndex((scale) => fingerMm(scale, staffMm(smaller), constants) - bestMm >= constants.gainMinMm - 1e-9);
      if (needed < 0) {continue;}
      if (!fits(await layout(smaller, scales[needed], spacing), maxPages)) {continue;}
      const scale = scales[await largestScale(scales, needed, async (candidate) => fits(await layout(smaller, candidate, spacing), maxPages))];
      return result(smaller, scale, spacing, "C", maxPages, { reducedFromMm: staffMm(unit) });
    }
  }
  return result(unit, best, spacing, "B", maxPages);
}

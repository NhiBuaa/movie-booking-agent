/**
 * B-03 Add Order Combos — Canonical Structural Equality Helpers.
 */

import type { ComboServiceShift } from '../../../../packages/contracts/src/booking/combo.ts';
import type { StoredComboComponent } from './combo.schema.ts';

/** Compares two component lists strictly by order, name, integer quantity, and unit. */
export function deepEqualComponents(
  left: readonly StoredComboComponent[],
  right: readonly StoredComboComponent[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.name !== b.name || a.quantity !== b.quantity || a.unit !== b.unit) {
      return false;
    }
  }
  return true;
}

/** Compares two published service shifts across shiftId, businessDate, timezone, and UTC bounds. */
export function bookingComboLineEqualShift(
  left: ComboServiceShift,
  right: ComboServiceShift
): boolean {
  return (
    left.shiftId === right.shiftId &&
    left.businessDate === right.businessDate &&
    left.timezone === right.timezone &&
    Date.parse(left.opensAtUtc) === Date.parse(right.opensAtUtc) &&
    Date.parse(left.closesAtUtc) === Date.parse(right.closesAtUtc)
  );
}

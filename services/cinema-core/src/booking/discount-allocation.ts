import type { QuoteLineAllocation } from '@platform/contracts';
import type { AuthoritativeDiscountCampaign } from './source-repository.ts';

export interface AllocatableLineInput {
  lineId: string;
  lineKind: 'TICKET' | 'COMBO';
  refId: string;
  label: string;
  seatIds: string[];
  seatType: 'standard' | 'vip' | 'sweetbox' | null;
  unitKind: 'SEAT' | 'SWEETBOX_PAIR' | null;
  quantity: number;
  baseAmountVnd: bigint;
}

export interface DiscountAllocationOutput {
  lines: QuoteLineAllocation[];
  totalBaseVnd: bigint;
  totalAutoDiscountVnd: bigint;
  totalVoucherDiscountVnd: bigint;
  totalPayableVnd: bigint;
  appliedCampaignIds: string[];
}

/**
 * Distributes an integer VND discount amount across eligible lines by floor proportional
 * share with largest-remainder tie-breaking broken deterministically by `sortOrder` (B01-R5).
 */
export function distributeIntegerDiscountAcrossLines(
  eligibleLineAmounts: ReadonlyArray<{ index: number; remainingVnd: bigint }>,
  discountPoolVnd: bigint
): Map<number, bigint> {
  const result = new Map<number, bigint>();
  if (discountPoolVnd <= 0n || eligibleLineAmounts.length === 0) {
    return result;
  }

  const totalEligible = eligibleLineAmounts.reduce((sum, item) => sum + item.remainingVnd, 0n);
  if (totalEligible <= 0n) {
    return result;
  }

  const cappedPool = discountPoolVnd > totalEligible ? totalEligible : discountPoolVnd;
  const rows = eligibleLineAmounts.map((item) => {
    const numerator = item.remainingVnd * cappedPool;
    const floorShare = numerator / totalEligible;
    const remainder = numerator % totalEligible;
    return {
      index: item.index,
      remainingVnd: item.remainingVnd,
      share: floorShare > item.remainingVnd ? item.remainingVnd : floorShare,
      remainder,
    };
  });

  let allocated = rows.reduce((s, r) => s + r.share, 0n);
  let left = cappedPool - allocated;

  if (left > 0n) {
    const byLargestRemainder = [...rows].sort((a, b) => {
      if (a.remainder !== b.remainder) {
        return b.remainder > a.remainder ? 1 : -1;
      }
      return a.index - b.index; // Deterministic B01-R5 order
    });

    while (left > 0n) {
      let progressed = false;
      for (const r of byLargestRemainder) {
        if (left === 0n) break;
        if (r.share < r.remainingVnd) {
          r.share += 1n;
          left -= 1n;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  for (const r of rows) {
    if (r.share > 0n) {
      result.set(r.index, r.share);
    }
  }
  return result;
}

/**
 * Applies automatic showtime pricing-version discount campaigns (and later voucher pro-rating)
 * outside DB locks using pure unsigned integer VND arithmetic.
 */
export function calculateLinesWithAutomaticDiscounts(params: {
  items: readonly AllocatableLineInput[];
  campaigns: readonly AuthoritativeDiscountCampaign[];
}): DiscountAllocationOutput {
  const sortedItems = [...params.items].sort((a, b) => a.lineId.localeCompare(b.lineId));
  const autoDiscounts = new Array<bigint>(sortedItems.length).fill(0n);
  const lineCampaignIds = new Array<string | null>(sortedItems.length).fill(null);

  // Pick single best deterministic non-negative campaign per target set (US1 exact integer math)
  const appliedCampaignIds: string[] = [];
  for (const campaign of params.campaigns) {
    const eligible = sortedItems
      .map((item, idx) => ({ item, index: idx, remainingVnd: item.baseAmountVnd - autoDiscounts[idx]! }))
      .filter(({ item, remainingVnd }) => {
        if (remainingVnd <= 0n) return false;
        if (campaign.targetKind === 'TICKET' && item.lineKind !== 'TICKET') return false;
        if (campaign.targetKind === 'COMBO' && item.lineKind !== 'COMBO') return false;
        if (campaign.seatTypeFilter && item.seatType !== campaign.seatTypeFilter) return false;
        return true;
      });

    if (eligible.length === 0) continue;
    const totalEligible = eligible.reduce((s, e) => s + e.remainingVnd, 0n);
    let rawDiscount = campaign.discountKind === 'FIXED'
      ? campaign.discountValue
      : (totalEligible * campaign.discountValue) / 100n;
    if (campaign.maxDiscountVnd !== null && rawDiscount > campaign.maxDiscountVnd) {
      rawDiscount = campaign.maxDiscountVnd;
    }
    if (rawDiscount <= 0n) continue;

    const perLine = distributeIntegerDiscountAcrossLines(
      eligible.map((e) => ({ index: e.index, remainingVnd: e.remainingVnd })),
      rawDiscount
    );
    if (perLine.size > 0) {
      appliedCampaignIds.push(campaign.campaignId);
      for (const [idx, amt] of perLine.entries()) {
        autoDiscounts[idx] = autoDiscounts[idx]! + amt;
        lineCampaignIds[idx] = lineCampaignIds[idx] ?? campaign.campaignId;
      }
    }
  }

  let totalBaseVnd = 0n;
  let totalAutoDiscountVnd = 0n;
  let totalVoucherDiscountVnd = 0n;
  let totalPayableVnd = 0n;

  const lines: QuoteLineAllocation[] = sortedItems.map((item, idx) => {
    const autoAmt = autoDiscounts[idx]!;
    const voucherAmt = 0n;
    const finalAmt = item.baseAmountVnd - autoAmt - voucherAmt;
    totalBaseVnd += item.baseAmountVnd;
    totalAutoDiscountVnd += autoAmt;
    totalVoucherDiscountVnd += voucherAmt;
    totalPayableVnd += finalAmt;

    return {
      lineId: item.lineId,
      lineKind: item.lineKind,
      refId: item.refId,
      label: item.label,
      seatIds: item.seatIds,
      unitKind: item.unitKind,
      quantity: item.quantity,
      baseAmountVnd: item.baseAmountVnd.toString(),
      autoDiscountVnd: autoAmt.toString(),
      autoDiscountCampaignId: lineCampaignIds[idx]!,
      voucherDiscountVnd: voucherAmt.toString(),
      finalAmountVnd: finalAmt.toString(),
    };
  });

  return {
    lines,
    totalBaseVnd,
    totalAutoDiscountVnd,
    totalVoucherDiscountVnd,
    totalPayableVnd,
    appliedCampaignIds,
  };
}

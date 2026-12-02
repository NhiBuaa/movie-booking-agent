import { MAX_SEATS_PER_HOLD, type BookingSeatUnitKind } from '@platform/contracts';
import { buildBookingErrorResult, type CoreBookingFailure } from './errors.ts';
import { computeEffectiveSeatStatus, type LiveSeatAllocationRow } from './snapshot.ts';
import type {
  AuthoritativeLayoutSeatRecord,
  AuthoritativeSweetboxPairRecord,
} from './source-repository.ts';

export interface PricedTicketUnit {
  lineId: string;
  lineKind: 'TICKET';
  refId: string;
  label: string;
  seatIds: string[];
  unitKind: BookingSeatUnitKind;
  seatType: 'standard' | 'vip' | 'sweetbox';
  quantity: 1;
  baseAmountVnd: bigint;
}

export type TicketPricingResult =
  | {
      ok: true;
      canonicalSeatIds: string[];
      units: PricedTicketUnit[];
    }
  | CoreBookingFailure;

/**
 * Validates requested seats (1..6 seats, showtime layout membership, maintenance,
 * active holds/reservations, and Sweetbox complete pair invariant) and groups paired
 * Sweetbox seats into a single ticket pricing unit.
 */
export function buildPricedTicketUnits(params: {
  requestedSeatIds: readonly string[];
  layoutSeats: readonly AuthoritativeLayoutSeatRecord[];
  sweetboxPairs: readonly AuthoritativeSweetboxPairRecord[];
  ticketPricesBySeatType: ReadonlyMap<'standard' | 'vip' | 'sweetbox', bigint>;
  liveAllocationsBySeat: ReadonlyMap<string, LiveSeatAllocationRow>;
  dbNow: Date;
  skipAvailabilityCheck?: boolean;
}): TicketPricingResult {
  if (!Array.isArray(params.requestedSeatIds) || params.requestedSeatIds.length === 0) {
    return buildBookingErrorResult({
      code: 'INVALID_INPUT',
      message: 'Cần chọn ít nhất 1 ghế để lập báo giá.',
      serverTime: params.dbNow,
    });
  }

  const uniqueSet = new Set(params.requestedSeatIds.map((s) => s.trim()).filter(Boolean));
  if (uniqueSet.size !== params.requestedSeatIds.length) {
    return buildBookingErrorResult({
      code: 'INVALID_INPUT',
      message: 'Danh sách ghế không được chứa mã ghế trùng lặp.',
      serverTime: params.dbNow,
    });
  }

  if (uniqueSet.size > MAX_SEATS_PER_HOLD) {
    return buildBookingErrorResult({
      code: 'SEAT_SELECTION_LIMIT_EXCEEDED',
      message: `Chỉ được chọn tối đa ${MAX_SEATS_PER_HOLD} vị trí ghế trong một lần giữ chỗ.`,
      serverTime: params.dbNow,
    });
  }

  const canonicalSeatIds = Array.from(uniqueSet).sort((a, b) => a.localeCompare(b));
  const seatById = new Map(params.layoutSeats.map((s) => [s.seatId, s]));
  const pairById = new Map(params.sweetboxPairs.map((p) => [p.pairId, p]));

  const resolvedSeats: AuthoritativeLayoutSeatRecord[] = [];
  for (const seatId of canonicalSeatIds) {
    const seat = seatById.get(seatId);
    if (!seat) {
      return buildBookingErrorResult({
        code: 'INVALID_SEAT_FOR_SHOWTIME',
        message: `Ghế ${seatId} không thuộc sơ đồ phòng chiếu của suất này.`,
        serverTime: params.dbNow,
      });
    }
    resolvedSeats.push(seat);
  }

  // Verify Sweetbox pair completeness before availability/pricing
  for (const seat of resolvedSeats) {
    if (seat.seatType === 'sweetbox' || seat.pairId !== null) {
      const pair = seat.pairId ? pairById.get(seat.pairId) : undefined;
      if (!pair || !uniqueSet.has(pair.firstSeatId) || !uniqueSet.has(pair.secondSeatId)) {
        return buildBookingErrorResult({
          code: 'SWEETBOX_INCOMPLETE_PAIR',
          message: `Ghế đôi Sweetbox (${seat.seatId}) phải được chọn đủ cả hai ghế trong cùng cặp.`,
          serverTime: params.dbNow,
        });
      }
    }
  }

  if (!params.skipAvailabilityCheck) {
    for (const seat of resolvedSeats) {
      const status = computeEffectiveSeatStatus({
        isMaintenance: seat.isMaintenance,
        allocation: params.liveAllocationsBySeat.get(seat.seatId),
        dbNow: params.dbNow,
      });
      if (status === 'MAINTENANCE') {
        return buildBookingErrorResult({
          code: 'SEAT_MAINTENANCE',
          message: `Ghế ${seat.seatId} đang bảo trì, không thể chọn.`,
          serverTime: params.dbNow,
        });
      }
      if (status === 'HELD' || status === 'RESERVED') {
        return buildBookingErrorResult({
          code: 'SEATS_UNAVAILABLE',
          message: `Ghế ${seat.seatId} đã có người giữ hoặc đã bán.`,
          serverTime: params.dbNow,
        });
      }
    }
  }

  const units: PricedTicketUnit[] = [];
  const emittedPairs = new Set<string>();

  for (const seat of resolvedSeats) {
    if (seat.seatType === 'sweetbox' && seat.pairId) {
      if (emittedPairs.has(seat.pairId)) continue;
      emittedPairs.add(seat.pairId);
      const pair = pairById.get(seat.pairId)!;
      const pairSeatIds = [pair.firstSeatId, pair.secondSeatId].sort((a, b) => a.localeCompare(b));
      const baseAmountVnd = params.ticketPricesBySeatType.get('sweetbox');
      if (baseAmountVnd === undefined) {
        return buildBookingErrorResult({
          code: 'SHOWTIME_NOT_BOOKABLE',
          message: 'Thiếu cấu hình giá vé Sweetbox cho suất chiếu.',
          serverTime: params.dbNow,
        });
      }
      units.push({
        lineId: `ticket:pair:${seat.pairId}`,
        lineKind: 'TICKET',
        refId: seat.pairId,
        label: `Ghế đôi Sweetbox ${pairSeatIds.join('+')}`,
        seatIds: pairSeatIds,
        unitKind: 'SWEETBOX_PAIR',
        seatType: 'sweetbox',
        quantity: 1,
        baseAmountVnd,
      });
    } else {
      const baseAmountVnd = params.ticketPricesBySeatType.get(seat.seatType);
      if (baseAmountVnd === undefined) {
        return buildBookingErrorResult({
          code: 'SHOWTIME_NOT_BOOKABLE',
          message: `Thiếu cấu hình giá vé ${seat.seatType} cho suất chiếu.`,
          serverTime: params.dbNow,
        });
      }
      units.push({
        lineId: `ticket:seat:${seat.seatId}`,
        lineKind: 'TICKET',
        refId: seat.seatId,
        label: `Ghế ${seat.seatType === 'vip' ? 'VIP' : 'Tiêu chuẩn'} ${seat.seatId}`,
        seatIds: [seat.seatId],
        unitKind: 'SEAT',
        seatType: seat.seatType,
        quantity: 1,
        baseAmountVnd,
      });
    }
  }

  units.sort((a, b) => a.lineId.localeCompare(b.lineId));
  return { ok: true, canonicalSeatIds, units };
}

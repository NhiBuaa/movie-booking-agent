import {
  BookingSnapshotSchema,
  type BookingSeatAvailabilityStatus,
  type BookingSnapshot,
  type ComboOffer,
  type SeatPricingUnit,
  type SnapshotSeat,
} from '@platform/contracts';
import { buildBookingErrorResult, type CoreBookingResult } from './errors.ts';
import {
  loadCombosForCinema,
  loadLayoutSeatsAndPairs,
  loadPricingRulesAndCampaigns,
  loadShowtimeById,
  type DbReader,
} from './source-repository.ts';

export function buildAdmissionAcknowledgmentText(params: {
  ageRating: string;
  childCurfewNotice: string;
  idRequirementNotice: string;
}): string {
  return `Tôi xác nhận cả nhóm đáp ứng quy định phân loại ${params.ageRating}: ${params.childCurfewNotice} (${params.idRequirementNotice})`;
}

export interface LiveSeatAllocationRow {
  seat_id: string;
  allocation_type: 'HOLD' | 'TICKET';
  alloc_expires_at: Date | null;
  hold_status: 'ACTIVE' | 'RELEASED' | 'CONVERTED' | 'EXPIRED' | null;
  hold_expires_at: Date | null;
}

export async function loadLiveSeatAllocations(
  db: DbReader,
  showtimeId: string
): Promise<Map<string, LiveSeatAllocationRow>> {
  const res = await db.query<LiveSeatAllocationRow>(
    `SELECT a.seat_id, a.allocation_type, a.expires_at AS alloc_expires_at,
            h.status AS hold_status, h.expires_at AS hold_expires_at
     FROM booking_showtime_seat_allocations a
     LEFT JOIN booking_seat_holds h ON h.hold_id = a.hold_id
     WHERE a.showtime_id = $1`,
    [showtimeId]
  );

  const map = new Map<string, LiveSeatAllocationRow>();
  for (const row of res.rows) {
    map.set(row.seat_id, row);
  }
  return map;
}

export function computeEffectiveSeatStatus(params: {
  isMaintenance: boolean;
  allocation: LiveSeatAllocationRow | undefined;
  dbNow: Date;
}): BookingSeatAvailabilityStatus {
  if (params.isMaintenance) {
    return 'MAINTENANCE';
  }
  const alloc = params.allocation;
  if (!alloc) {
    return 'AVAILABLE';
  }
  if (alloc.allocation_type === 'TICKET') {
    return 'RESERVED';
  }
  const effectiveExpiresAt = alloc.hold_expires_at ?? alloc.alloc_expires_at;
  if (
    alloc.hold_status === 'ACTIVE' &&
    effectiveExpiresAt &&
    effectiveExpiresAt.getTime() > params.dbNow.getTime()
  ) {
    return 'HELD';
  }
  return 'AVAILABLE';
}

export async function getShowtimeSnapshot(
  db: DbReader,
  showtimeId: string
): Promise<CoreBookingResult<BookingSnapshot>> {
  const showtime = await loadShowtimeById(db, showtimeId);
  if (!showtime) {
    return buildBookingErrorResult({
      code: 'SHOWTIME_NOT_FOUND',
      message: 'Không tìm thấy suất chiếu yêu cầu.',
    });
  }

  const [{ seats: layoutSeats, pairs }, { ticketPricesBySeatType }, combos, allocBySeat] =
    await Promise.all([
      loadLayoutSeatsAndPairs(db, showtime.layoutId),
      loadPricingRulesAndCampaigns(db, showtime.showtimeId, showtime.pricingVersion),
      loadCombosForCinema(db, showtime.cinemaId, showtime.comboMenuVersion),
      loadLiveSeatAllocations(db, showtime.showtimeId),
    ]);

  const pairsByPairId = new Map(pairs.map((p) => [p.pairId, p]));
  const seatPricingUnits: SeatPricingUnit[] = [];
  const emittedPairs = new Set<string>();
  const snapshotSeats: SnapshotSeat[] = [];
  let availableSeats = 0;

  for (const seat of layoutSeats) {
    const status = computeEffectiveSeatStatus({
      isMaintenance: seat.isMaintenance,
      allocation: allocBySeat.get(seat.seatId),
      dbNow: showtime.dbNow,
    });
    if (status === 'AVAILABLE') {
      availableSeats += 1;
    }

    let pricingUnitId: string;
    if (seat.seatType === 'sweetbox' && seat.pairId) {
      pricingUnitId = `pair:${seat.pairId}`;
      if (!emittedPairs.has(seat.pairId)) {
        emittedPairs.add(seat.pairId);
        const pair = pairsByPairId.get(seat.pairId);
        const pairSeatIds = pair
          ? [pair.firstSeatId, pair.secondSeatId].sort((a, b) => a.localeCompare(b))
          : [seat.seatId];
        const sweetPrice = ticketPricesBySeatType.get('sweetbox') ?? 0n;
        seatPricingUnits.push({
          unitId: pricingUnitId,
          kind: 'SWEETBOX_PAIR',
          seatIds: pairSeatIds,
          displayPriceVnd: sweetPrice.toString(),
          discountable: true,
        });
      }
    } else {
      pricingUnitId = `seat:${seat.seatId}`;
      const price = ticketPricesBySeatType.get(seat.seatType) ?? 0n;
      seatPricingUnits.push({
        unitId: pricingUnitId,
        kind: 'SEAT',
        seatIds: [seat.seatId],
        displayPriceVnd: price.toString(),
        discountable: true,
      });
    }

    snapshotSeats.push({
      seatId: seat.seatId,
      row: seat.rowLabel,
      col: seat.colNumber,
      label: seat.seatId,
      seatType: seat.seatType,
      pairId: seat.pairId,
      status,
      pricingUnitId,
    });
  }

  const comboOffers: ComboOffer[] = combos.map((c) => ({
    comboId: c.comboId,
    name: c.name,
    components: c.components,
    unitDisplayPriceVnd: c.unitPriceVnd.toString(),
    fulfillmentMethod: c.fulfillmentMethod,
    chainActive: c.isChainActive,
    cinemaAvailable: c.isCinemaAvailable,
    activeShifts: c.shifts.map((s) => ({
      shiftId: s.shiftId,
      businessDate: s.businessDate,
      timezone: s.timezone,
      opensAtUtc: s.opensAtUtc.toISOString(),
      closesAtUtc: s.closesAtUtc.toISOString(),
    })),
    version: c.menuVersion,
  }));

  const snapshot = BookingSnapshotSchema.parse({
    showtimeId: showtime.showtimeId,
    cinemaId: showtime.cinemaId,
    cinemaName: showtime.cinemaName,
    auditoriumId: showtime.auditoriumId,
    auditoriumName: showtime.auditoriumName,
    showtimeStartsAtUtc: showtime.startsAtUtc.toISOString(),
    saleCutoffAtUtc: showtime.saleCutoffAtUtc.toISOString(),
    saleStatus: showtime.saleStatus,
    layoutVersion: showtime.layoutVersion,
    pricingVersion: showtime.pricingVersion,
    comboMenuVersion: showtime.comboMenuVersion,
    totalSeats: layoutSeats.length,
    availableSeats,
    serverTime: showtime.dbNow.toISOString(),
    admissionPolicy: {
      version: showtime.admissionPolicyVersion,
      ageRating: showtime.admissionAgeRating,
      childCurfewNotice: showtime.admissionChildCurfewNotice,
      idRequirementNotice: showtime.admissionIdRequirementNotice,
      acknowledgmentRequiredText: buildAdmissionAcknowledgmentText({
        ageRating: showtime.admissionAgeRating,
        childCurfewNotice: showtime.admissionChildCurfewNotice,
        idRequirementNotice: showtime.admissionIdRequirementNotice,
      }),
    },
    seats: snapshotSeats,
    seatPricingUnits,
    comboOffers,
  });

  return { ok: true, httpStatus: 200, data: snapshot };
}

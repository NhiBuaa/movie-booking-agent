import crypto from 'node:crypto';
import type {
  AuthContext,
  CreateHoldRequest,
  CreateHoldResponse,
  HeldSeatItemDto,
  SeatMapDto,
  SeatStateDto,
} from '@platform/contracts';
import {
  BookingStatus,
  HoldStatus,
  SeatStatus,
  SeatType,
} from '@platform/contracts';
import { resolveCanonicalShowtime } from './catalog-adapter.ts';
import { getOrderByHoldId } from './order-adapter.ts';

export interface StoredHold {
  holdId: string;
  showtimeId: string; // Canonical showtime ID
  seatIds: string[];
  expiresAt: number;
  totalPrice: number;
  seats: HeldSeatItemDto[];
  status: HoldStatus;
  ownerUserId: string;
  contactEmailSnapshot?: string;
}

const holdsStore = new Map<string, StoredHold>();

const DEFAULT_RESERVED_SEATS = new Set<string>(['B3', 'B4', 'C6', 'F4', 'G5']);

export function generateStandardSeatMap(showtimeId: string): SeatMapDto | null {
  const slotDetails = resolveCanonicalShowtime(showtimeId);
  if (!slotDetails) {
    return null;
  }

  const canonicalId = slotDetails.canonicalShowtimeId;
  const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const seats: SeatStateDto[] = [];
  let availableCount = 0;

  const currentlyHeld = new Set<string>();
  const soldSeats = new Set<string>();
  const now = Date.now();

  for (const [_holdId, hold] of holdsStore.entries()) {
    if (hold.status === HoldStatus.ACTIVE) {
      if (hold.expiresAt <= now) {
        hold.status = HoldStatus.EXPIRED;
      } else if (hold.showtimeId === canonicalId) {
        for (const s of hold.seatIds) {
          currentlyHeld.add(s);
        }
      }
    } else if (hold.status === HoldStatus.CONSUMED) {
      const order = getOrderByHoldId(hold.holdId);
      if (order && order.showtimeId === canonicalId) {
        if (order.status === BookingStatus.CONFIRMED) {
          // Officially confirmed & paid -> permanently reserved / sold
          for (const s of hold.seatIds) {
            soldSeats.add(s);
          }
        } else if (order.status === BookingStatus.PENDING_PAYMENT) {
          if (now < order.holdExpiresAt) {
            // Still within hold TTL window
            for (const s of hold.seatIds) {
              currentlyHeld.add(s);
            }
          } else {
            // Expired unpaid order: release seats back to inventory!
            order.status = BookingStatus.EXPIRED;
          }
        }
      }
    }
  }

  const standardPrice = slotDetails.pricing.standardPrice;
  const vipPrice = slotDetails.pricing.vipPrice;
  const sweetboxPrice = Math.round(slotDetails.pricing.sweetboxPrice / 2);

  for (const row of rows) {
    for (let col = 1; col <= 8; col++) {
      const id = `${row}${col}`;
      let type: (typeof SeatType)[keyof typeof SeatType] = SeatType.STANDARD;
      let price = standardPrice;
      let pairId: string | undefined = undefined;

      if (['E', 'F', 'G'].includes(row)) {
        type = SeatType.VIP;
        price = vipPrice;
      } else if (row === 'H') {
        type = SeatType.SWEETBOX;
        price = sweetboxPrice;
        const pairNum = col % 2 === 1 ? col + 1 : col - 1;
        pairId = col % 2 === 1 ? `H${col}-H${pairNum}` : `H${pairNum}-H${col}`;
      }

      let status: (typeof SeatStatus)[keyof typeof SeatStatus] = SeatStatus.AVAILABLE;
      if (DEFAULT_RESERVED_SEATS.has(id) || soldSeats.has(id)) {
        status = SeatStatus.RESERVED;
      } else if (currentlyHeld.has(id)) {
        status = SeatStatus.HELD;
      } else {
        availableCount++;
      }

      seats.push({
        id,
        row,
        col,
        label: id,
        type,
        status,
        price,
        pairId,
      });
    }
  }

  return {
    showtimeId: canonicalId,
    showTime: slotDetails.showTime,
    auditoriumId: 'aud-01',
    auditoriumName: slotDetails.auditoriumName,
    movieId: slotDetails.movieId,
    movieTitle: slotDetails.movieTitle,
    cinemaName: slotDetails.cinemaName,
    format: slotDetails.format,
    totalSeats: 64,
    availableCount,
    seats,
  };
}

export type CreateHoldResult =
  | { success: true; hold: CreateHoldResponse }
  | { success: false; error: string; code: string; status: number };

export function createSeatHold(
  req: CreateHoldRequest,
  owner: AuthContext
): CreateHoldResult {
  if (!req || !req.showtimeId) {
    return {
      success: false,
      code: 'MISSING_FIELD',
      error: 'Vui lòng cung cấp mã suất chiếu (showtimeId).',
      status: 400,
    };
  }

  // Resolve to canonical showtime
  const slotDetails = resolveCanonicalShowtime(req.showtimeId);
  if (!slotDetails) {
    return {
      success: false,
      code: 'SHOWTIME_NOT_FOUND',
      error: `Không tìm thấy suất chiếu '${req.showtimeId}'.`,
      status: 404,
    };
  }

  const canonicalShowtimeId = slotDetails.canonicalShowtimeId;

  if (!req.seatIds || !Array.isArray(req.seatIds) || req.seatIds.length === 0) {
    return {
      success: false,
      code: 'EMPTY_SEATS',
      error: 'Vui lòng chọn ít nhất 1 ghế.',
      status: 400,
    };
  }

  // Check duplicate seats in request
  const uniqueSeats = new Set(req.seatIds);
  if (uniqueSeats.size !== req.seatIds.length) {
    return {
      success: false,
      code: 'DUPLICATE_SEATS',
      error: 'Danh sách ghế chứa ghế bị trùng lặp.',
      status: 400,
    };
  }

  if (req.seatIds.length > 6) {
    return {
      success: false,
      code: 'MAX_SEATS_EXCEEDED',
      error: 'Mỗi lần đặt chỉ được chọn tối đa 6 ghế.',
      status: 400,
    };
  }

  // Strictly enforce verified server-side owner identity
  if (!owner || !owner.userId || !owner.userId.trim()) {
    return {
      success: false,
      code: 'UNAUTHENTICATED',
      error: 'Yêu cầu xác thực khách hàng hợp lệ để giữ chỗ.',
      status: 401,
    };
  }
  const normalizedOwnerUserId = owner.userId.trim();

  const seatMap = generateStandardSeatMap(canonicalShowtimeId);
  if (!seatMap) {
    return {
      success: false,
      code: 'SHOWTIME_NOT_FOUND',
      error: `Không tìm thấy suất chiếu '${req.showtimeId}'.`,
      status: 404,
    };
  }

  const seatMapLookup = new Map(seatMap.seats.map((s) => [s.id, s]));

  for (const seatId of req.seatIds) {
    const seat = seatMapLookup.get(seatId);
    if (!seat) {
      return {
        success: false,
        code: 'INVALID_SEAT',
        error: `Ghế ${seatId} không tồn tại trong phòng chiếu.`,
        status: 400,
      };
    }

    if (seat.type === SeatType.SWEETBOX && seat.pairId) {
      const [p1, p2] = seat.pairId.split('-');
      const otherId = seatId === p1 ? p2 : p1;
      if (!req.seatIds.includes(otherId)) {
        return {
          success: false,
          code: 'SWEETBOX_PAIR_REQUIRED',
          error: `Ghế đôi Sweetbox ${seatId} phải được chọn cùng ghế ${otherId}.`,
          status: 400,
        };
      }
    }
  }

  const unavailableSeats: string[] = [];
  for (const seatId of req.seatIds) {
    const seat = seatMapLookup.get(seatId);
    if (seat?.status !== SeatStatus.AVAILABLE) {
      unavailableSeats.push(seatId);
    }
  }

  if (unavailableSeats.length > 0) {
    return {
      success: false,
      code: 'SEATS_UNAVAILABLE',
      error: `Ghế ${unavailableSeats.join(', ')} đã có người giữ hoặc đã bán.`,
      status: 409,
    };
  }

  // Enforce domain rule: 1 active hold per verified ownerUserId at any time
  const now = Date.now();
  for (const [_existingHoldId, existingHold] of holdsStore.entries()) {
    if (existingHold.ownerUserId === normalizedOwnerUserId) {
      if (existingHold.status === HoldStatus.ACTIVE) {
        if (existingHold.expiresAt <= now) {
          existingHold.status = HoldStatus.EXPIRED;
        } else {
          return {
            success: false,
            code: 'USER_ALREADY_HAS_ACTIVE_HOLD',
            error: 'Bạn hiện đã có một lệnh giữ chỗ đang có hiệu lực trên hệ thống. Vui lòng hoàn tất hoặc hủy lệnh giữ chỗ trước đó.',
            status: 409,
          };
        }
      }
    }
  }

  // Cryptographically secure hold ID
  const holdId = `HOLD-${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const holdExpiresAt = Date.now() + 300 * 1000;

  const heldSeats: HeldSeatItemDto[] = req.seatIds.map((id) => {
    const s = seatMapLookup.get(id)!;
    return {
      id: s.id,
      label: s.label,
      price: s.price,
      type: s.type,
    };
  });

  const totalPrice = heldSeats.reduce((sum, s) => sum + s.price, 0);

  const storedHold: StoredHold = {
    holdId,
    showtimeId: canonicalShowtimeId,
    seatIds: req.seatIds,
    expiresAt: holdExpiresAt,
    totalPrice,
    seats: heldSeats,
    status: HoldStatus.ACTIVE,
    ownerUserId: normalizedOwnerUserId,
    contactEmailSnapshot: owner.email.trim().toLowerCase(),
  };

  holdsStore.set(holdId, storedHold);

  return {
    success: true,
    hold: {
      holdId,
      showtimeId: canonicalShowtimeId,
      status: HoldStatus.ACTIVE,
      holdExpiresAt,
      holdDurationSeconds: 300,
      seats: heldSeats,
      totalPrice,
    },
  };
}

export type ReleaseHoldResult =
  | { success: true; released: boolean }
  | { success: false; error: string; code: string; status: number };

export function releaseSeatHold(holdId: string, callerUserId?: string): ReleaseHoldResult {
  const hold = holdsStore.get(holdId);
  if (!hold) {
    return {
      success: false,
      code: 'HOLD_NOT_FOUND',
      error: `Không tìm thấy mã giữ chỗ '${holdId}'.`,
      status: 404,
    };
  }

  // Fail closed when caller identity or stored ownerUserId is missing or mismatched (no email fallback)
  const normalizedCallerId = callerUserId?.trim();
  const normalizedOwnerId = hold.ownerUserId?.trim();
  if (!normalizedCallerId || !normalizedOwnerId || normalizedOwnerId !== normalizedCallerId) {
    return {
      success: false,
      code: 'FORBIDDEN',
      error: 'Bạn không có quyền hủy giữ chỗ này.',
      status: 403,
    };
  }

  if (hold.status === HoldStatus.CONSUMED) {
    return {
      success: false,
      code: 'HOLD_ALREADY_CONSUMED',
      error: 'Giữ chỗ đã được tạo đơn hàng, không thể hủy độc lập.',
      status: 409,
    };
  }

  if (hold.status === HoldStatus.CANCELLED) {
    return {
      success: false,
      code: 'HOLD_ALREADY_CANCELLED',
      error: 'Mã giữ chỗ này đã bị hủy trước đó.',
      status: 409,
    };
  }

  if (hold.status === HoldStatus.EXPIRED || hold.expiresAt <= Date.now()) {
    hold.status = HoldStatus.EXPIRED;
    return {
      success: false,
      code: 'HOLD_EXPIRED',
      error: 'Thời gian giữ chỗ đã hết hạn.',
      status: 409,
    };
  }

  hold.status = HoldStatus.CANCELLED;
  return { success: true, released: true };
}

export function consumeSeatHold(holdId: string): boolean {
  const hold = holdsStore.get(holdId);
  if (!hold || hold.status !== HoldStatus.ACTIVE || hold.expiresAt <= Date.now()) {
    return false;
  }
  hold.status = HoldStatus.CONSUMED;
  return true;
}

export function getHoldById(holdId: string): StoredHold | null {
  return holdsStore.get(holdId) || null;
}

export function getActiveHold(holdId: string): StoredHold | null {
  const hold = holdsStore.get(holdId);
  if (!hold) return null;
  if (hold.status !== HoldStatus.ACTIVE) return null;
  if (hold.expiresAt <= Date.now()) {
    hold.status = HoldStatus.EXPIRED;
    return null;
  }
  return hold;
}

/**
 * Seeds a legacy/corrupt hold missing `ownerUserId` strictly for negative security tests.
 * Must NEVER be auto-adopted by matching email.
 */
export function seedMissingOwnerHoldForTesting(params: {
  holdId: string;
  showtimeId: string;
  seatIds: string[];
  contactEmailSnapshot: string;
}): void {
  const canonical = resolveCanonicalShowtime(params.showtimeId);
  const canonicalId = canonical?.canonicalShowtimeId ?? params.showtimeId;
  holdsStore.set(params.holdId, {
    holdId: params.holdId,
    showtimeId: canonicalId,
    seatIds: params.seatIds,
    expiresAt: Date.now() + 300 * 1000,
    totalPrice: 110000 * params.seatIds.length,
    seats: params.seatIds.map((id) => ({
      id,
      label: id,
      price: 110000,
      type: SeatType.STANDARD,
    })),
    status: HoldStatus.ACTIVE,
    ownerUserId: '',
    contactEmailSnapshot: params.contactEmailSnapshot,
  });
}

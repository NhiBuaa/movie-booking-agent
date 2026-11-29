import crypto from 'node:crypto';
import type {
  AuthContext,
  ComboItemDto,
  CreateOrderRequest,
  CreatePaymentIntentRequest,
  ETicketDto,
  OrderSummaryDto,
  PaymentIntentResponse,
  PaymentWebhookPayload,
  PaymentWebhookResponse,
  TicketQrPayload,
} from '@platform/contracts';
import {
  BookingStatus,
  HoldStatus,
  PaymentMethod,
  PaymentStatus,
  TicketStatus,
} from '@platform/contracts';
import { getHoldById, consumeSeatHold } from './hold-adapter.ts';
import { resolveCanonicalShowtime } from './catalog-adapter.ts';
import {
  verifyWebhookSignature,
  signTicketQrPayload,
} from './crypto-utils.ts';

// Internal extended Order type with transactionId link
export interface PaymentAttempt {
  transactionId: string;
  paymentMethod: PaymentMethod;
  amount: number;
  status: PaymentStatus;
  createdAt: number;
  reconciliationRequired?: boolean;
  reconciliationReason?: string;
}

export interface InternalOrderSummaryDto extends OrderSummaryDto {
  transactionId?: string;
  ownerUserId: string;
  contactEmailSnapshot: string;
  paymentAttempts?: Map<string, PaymentAttempt>;
}

const ordersStore = new Map<string, InternalOrderSummaryDto>();
const ordersByHoldId = new Map<string, InternalOrderSummaryDto>();
const ticketsStore = new Map<string, ETicketDto>();
const ticketOwnersStore = new Map<string, string>();

export const AVAILABLE_COMBOS: ComboItemDto[] = [
  {
    id: 'combo-single',
    name: 'Combo đơn',
    description: '1 bắp vừa + 1 nước ngọt',
    price: 65000,
    quantity: 0,
  },
  {
    id: 'combo-duo',
    name: 'Combo đôi',
    description: '1 bắp lớn + 2 nước ngọt',
    price: 85000,
    quantity: 0,
  },
  {
    id: 'combo-family',
    name: 'Combo gia đình',
    description: '2 bắp lớn + 4 nước ngọt + 1 snack',
    price: 150000,
    quantity: 0,
  },
];

export function getOrderByHoldId(holdId: string): InternalOrderSummaryDto | null {
  return ordersByHoldId.get(holdId) || null;
}

export type CreateOrderResult =
  | { success: true; order: OrderSummaryDto }
  | { success: false; error: string; code: string; status: number };

export function createOrder(req: CreateOrderRequest, owner: AuthContext): CreateOrderResult {
  // 1. Runtime validation for required fields
  if (!req || !req.holdId || !req.showtimeId) {
    return {
      success: false,
      code: 'MISSING_FIELD',
      error: 'Vui lòng cung cấp mã giữ chỗ (holdId) và mã suất chiếu (showtimeId).',
      status: 400,
    };
  }

  if (!owner || !owner.userId || !owner.userId.trim()) {
    return {
      success: false,
      code: 'UNAUTHENTICATED',
      error: 'Yêu cầu đăng nhập hợp lệ để tạo đơn hàng.',
      status: 401,
    };
  }
  const normalizedOwnerUserId = owner.userId.trim();

  const rawContactEmail = req.contactEmail?.trim() || owner.email.trim();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(rawContactEmail)) {
    return {
      success: false,
      code: 'INVALID_EMAIL',
      error: 'Địa chỉ email liên hệ không đúng định dạng.',
      status: 400,
    };
  }

  const validPaymentMethods = Object.values(PaymentMethod);
  if (!req.paymentMethod || !validPaymentMethods.includes(req.paymentMethod)) {
    return {
      success: false,
      code: 'INVALID_PAYMENT_METHOD',
      error: `Phương thức thanh toán '${req.paymentMethod}' không hợp lệ.`,
      status: 400,
    };
  }

  // Resolve canonical showtime
  const slotDetails = resolveCanonicalShowtime(req.showtimeId);
  if (!slotDetails) {
    return {
      success: false,
      code: 'SHOWTIME_NOT_FOUND',
      error: `Không tìm thấy suất chiếu '${req.showtimeId}'.`,
      status: 404,
    };
  }

  // 2. Validate combos quantity and existence
  let combosAmount = 0;
  const combos: ComboItemDto[] = [];
  if (req.combos && req.combos.length > 0) {
    for (const c of req.combos) {
      if (
        !c ||
        !c.id ||
        typeof c.quantity !== 'number' ||
        !Number.isSafeInteger(c.quantity) ||
        !Number.isFinite(c.quantity) ||
        c.quantity < 0 ||
        c.quantity > 10
      ) {
        return {
          success: false,
          code: 'INVALID_COMBO_QUANTITY',
          error: `Số lượng bắp nước của '${c?.id || 'combo'}' không hợp lệ (phải là số nguyên an toàn từ 0 đến 10).`,
          status: 400,
        };
      }

      const found = AVAILABLE_COMBOS.find((item) => item.id === c.id);
      if (!found) {
        return {
          success: false,
          code: 'COMBO_NOT_FOUND',
          error: `Gói combo '${c.id}' không tồn tại.`,
          status: 400,
        };
      }

      if (c.quantity > 0) {
        combos.push({
          ...found,
          quantity: c.quantity,
        });
        combosAmount += found.price * c.quantity;
      }
    }
  }

  // 3. Inspect hold lifecycle state
  const hold = getHoldById(req.holdId);
  if (!hold) {
    return {
      success: false,
      code: 'HOLD_EXPIRED_OR_NOT_FOUND',
      error: 'Thời gian giữ ghế đã hết hạn hoặc không tìm thấy thông tin giữ chỗ.',
      status: 404,
    };
  }

  if (hold.status === HoldStatus.CONSUMED) {
    return {
      success: false,
      code: 'HOLD_ALREADY_CONSUMED',
      error: 'Mã giữ chỗ này đã được sử dụng cho một đơn hàng khác.',
      status: 409,
    };
  }

  if (hold.status === HoldStatus.CANCELLED) {
    return {
      success: false,
      code: 'HOLD_CANCELLED',
      error: 'Mã giữ chỗ này đã bị hủy bỏ trước đó.',
      status: 409,
    };
  }

  if (hold.expiresAt <= Date.now() || hold.status === HoldStatus.EXPIRED) {
    return {
      success: false,
      code: 'HOLD_EXPIRED_OR_NOT_FOUND',
      error: 'Thời gian giữ ghế đã hết hạn.',
      status: 404,
    };
  }

  // Ensure showtime matches
  if (hold.showtimeId !== slotDetails.canonicalShowtimeId) {
    return {
      success: false,
      code: 'SHOWTIME_MISMATCH',
      error: 'Mã suất chiếu của đơn hàng không khớp với thông tin giữ chỗ.',
      status: 400,
    };
  }

  // 4. Strict subject ownership verification: missing or mismatched ownerUserId fails closed
  if (!hold.ownerUserId || !hold.ownerUserId.trim() || hold.ownerUserId.trim() !== normalizedOwnerUserId) {
    return {
      success: false,
      code: 'HOLD_OWNER_MISMATCH',
      error: 'Tài khoản hiện tại không phải chủ sở hữu của mã giữ chỗ này.',
      status: 403,
    };
  }

  // 5. Secure unique identifiers (crypto UUID)
  const orderId = `ORD-${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const bookingId = `BK-${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;

  // 6. Voucher calculation
  let discountAmount = 0;
  let voucherInfo = undefined;
  if (req.voucherCode?.toUpperCase() === 'CHAOBANMOI') {
    discountAmount = 30000;
    voucherInfo = {
      code: 'CHAOBANMOI',
      discountAmount: 30000,
      description: 'Giảm 30.000 đ cho khách hàng mới',
      isApplied: true,
    };
  }

  const seatsAmount = hold.totalPrice;
  const rawTotalAmount = seatsAmount + combosAmount - discountAmount;
  const totalAmount = Math.max(0, rawTotalAmount);

  if (
    typeof totalAmount !== 'number' ||
    !Number.isSafeInteger(totalAmount) ||
    !Number.isFinite(totalAmount) ||
    totalAmount < 0 ||
    totalAmount > 100_000_000
  ) {
    return {
      success: false,
      code: 'INVALID_ORDER_AMOUNT',
      error: 'Tổng tiền đơn hàng không hợp lệ hoặc vượt quá giới hạn an toàn tối đa.',
      status: 400,
    };
  }

  // 7. Consume hold to prevent double-booking only after all validations pass
  consumeSeatHold(hold.holdId);

  const order: InternalOrderSummaryDto = {
    orderId,
    bookingId,
    holdId: hold.holdId,
    showtimeId: slotDetails.canonicalShowtimeId,
    movieTitle: slotDetails.movieTitle,
    posterUrl: slotDetails.posterUrl,
    durationMinutes: slotDetails.durationMinutes,
    format: slotDetails.format,
    cinemaName: slotDetails.cinemaName,
    hallName: slotDetails.auditoriumName,
    showDate: slotDetails.showDate,
    showTime: slotDetails.showTime,
    seats: hold.seats,
    combos,
    voucher: voucherInfo,
    seatsAmount,
    combosAmount,
    discountAmount,
    serviceFee: 0,
    totalAmount,
    status: BookingStatus.PENDING_PAYMENT,
    paymentMethod: req.paymentMethod,
    paymentStatus: PaymentStatus.PENDING,
    holdExpiresAt: hold.expiresAt,
    holdDurationSeconds: Math.max(0, Math.floor((hold.expiresAt - Date.now()) / 1000)),
    ownerUserId: normalizedOwnerUserId,
    contactEmailSnapshot: rawContactEmail.toLowerCase(),
    paymentAttempts: new Map<string, PaymentAttempt>(),
  };

  ordersStore.set(bookingId, order);
  ordersStore.set(orderId, order);
  ordersByHoldId.set(hold.holdId, order);

  const {
    paymentAttempts: _attempts,
    ownerUserId: _ownerId,
    contactEmailSnapshot: _contactEmail,
    ...publicOrderSummary
  } = order;
  return { success: true, order: publicOrderSummary };
}

export type CreatePaymentIntentResult =
  | { success: true; paymentIntent: PaymentIntentResponse }
  | { success: false; error: string; code: string; status: number };

export function createPaymentIntent(
  req: CreatePaymentIntentRequest,
  callerUserId?: string
): CreatePaymentIntentResult {
  if (!req || !req.bookingId) {
    return {
      success: false,
      code: 'MISSING_FIELD',
      error: 'Vui lòng cung cấp mã đơn hàng (bookingId).',
      status: 400,
    };
  }

  const validPaymentMethods = Object.values(PaymentMethod);
  if (!req.paymentMethod || !validPaymentMethods.includes(req.paymentMethod)) {
    return {
      success: false,
      code: 'INVALID_PAYMENT_METHOD',
      error: `Phương thức thanh toán '${req.paymentMethod}' không hợp lệ.`,
      status: 400,
    };
  }

  const order = ordersStore.get(req.bookingId);
  if (!order) {
    return {
      success: false,
      code: 'BOOKING_NOT_FOUND',
      error: `Không tìm thấy đơn hàng mã ${req.bookingId}.`,
      status: 404,
    };
  }

  // Strictly enforce verified server-side owner subject (missing owner fails closed)
  const normalizedCallerId = callerUserId?.trim();
  const normalizedOrderOwner = order.ownerUserId?.trim();
  if (!normalizedCallerId || !normalizedOrderOwner || normalizedCallerId !== normalizedOrderOwner) {
    return {
      success: false,
      code: 'FORBIDDEN',
      error: 'Bạn không có quyền khởi tạo thanh toán cho đơn hàng này.',
      status: 403,
    };
  }

  if (order.status === BookingStatus.CONFIRMED) {
    return {
      success: false,
      code: 'ORDER_ALREADY_PAID',
      error: 'Đơn hàng này đã được thanh toán thành công.',
      status: 409,
    };
  }

  if (order.status === BookingStatus.CANCELLED) {
    return {
      success: false,
      code: 'ORDER_CANCELLED',
      error: 'Đơn hàng này đã bị hủy bỏ.',
      status: 409,
    };
  }

  if (order.holdExpiresAt <= Date.now() || order.status === BookingStatus.EXPIRED) {
    order.status = BookingStatus.EXPIRED;
    return {
      success: false,
      code: 'HOLD_EXPIRED',
      error: 'Thời gian giữ chỗ của đơn hàng đã hết hạn. Vui lòng đặt lại vé.',
      status: 400,
    };
  }

  if (!order.paymentAttempts) {
    order.paymentAttempts = new Map<string, PaymentAttempt>();
  }

  // Idempotent retry: Reuse active transactionId if and only if attempt is PENDING, method is identical, and within TTL
  const activeTxnId = order.transactionId;
  const currentAttempt = activeTxnId ? order.paymentAttempts.get(activeTxnId) : undefined;
  const canReuse =
    Boolean(activeTxnId) &&
    currentAttempt?.status === PaymentStatus.PENDING &&
    order.paymentMethod === req.paymentMethod;

  const transactionId: string = canReuse && activeTxnId
    ? activeTxnId
    : `TXN-${crypto.randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`;

  if (!canReuse) {
    order.transactionId = transactionId;
    order.paymentMethod = req.paymentMethod;
    order.paymentStatus = PaymentStatus.PENDING;
    order.paymentAttempts.set(transactionId, {
      transactionId,
      paymentMethod: req.paymentMethod,
      amount: order.totalAmount,
      status: PaymentStatus.PENDING,
      createdAt: Date.now(),
    });
  }

  return {
    success: true,
    paymentIntent: {
      transactionId,
      bookingId: order.bookingId,
      paymentMethod: req.paymentMethod,
      amount: order.totalAmount,
      qrCodeUrl: `/images/qr-placeholder.png`,
      deepLinkUrl: `${req.paymentMethod}://pay?txn=${transactionId}`,
      expiresAt: order.holdExpiresAt,
    },
  };
}

export type ProcessPaymentWebhookResult =
  | { success: true; response: PaymentWebhookResponse; ticket?: ETicketDto }
  | { success: false; error: string; code: string; status: number };

/**
 * Authoritative Webhook from Cinema Core / Payment Gateway.
 * Strictly verifies digital signature before issuing authentic E-Tickets.
 */
export function processPaymentWebhook(
  payload: PaymentWebhookPayload
): ProcessPaymentWebhookResult {
  if (!payload || typeof payload !== 'object') {
    return {
      success: false,
      code: 'MISSING_FIELD',
      error: 'Payload webhook không hợp lệ.',
      status: 400,
    };
  }

  if (!payload.bookingId || !payload.transactionId || !payload.partnerTxnId) {
    return {
      success: false,
      code: 'MISSING_FIELD',
      error: 'Thiếu thông tin bắt buộc trong webhook (bookingId, transactionId, partnerTxnId).',
      status: 400,
    };
  }

  // Check valid payment method enum
  const validMethods = Object.values(PaymentMethod);
  if (!payload.paymentMethod || !validMethods.includes(payload.paymentMethod)) {
    return {
      success: false,
      code: 'INVALID_PAYMENT_METHOD',
      error: `Phương thức thanh toán '${payload.paymentMethod}' không hợp lệ.`,
      status: 400,
    };
  }

  if (typeof payload.amount !== 'number' || payload.amount <= 0) {
    return {
      success: false,
      code: 'INVALID_AMOUNT',
      error: 'Số tiền thanh toán webhook không hợp lệ.',
      status: 400,
    };
  }

  // 1. Strict Cryptographic HMAC-SHA256 Verification
  try {
    if (!verifyWebhookSignature(payload)) {
      return {
        success: false,
        code: 'INVALID_SIGNATURE',
        error: 'Chữ ký số xác thực từ Cinema Core không hợp lệ hoặc bị thiếu.',
        status: 400,
      };
    }
  } catch (_err) {
    return {
      success: false,
      code: 'SERVER_CONFIGURATION_ERROR',
      error: 'Hệ thống chưa được cấu hình khóa bảo mật Cinema Core cho môi trường hiện tại.',
      status: 500,
    };
  }

  // 2. Order Lookup
  const order = ordersStore.get(payload.bookingId);
  if (!order) {
    return {
      success: false,
      code: 'ORDER_NOT_FOUND',
      error: `Không tìm thấy đơn hàng mã '${payload.bookingId}'.`,
      status: 404,
    };
  }

  // 3. Cross-Reconciliation Checks (Đối soát giao dịch)
  // Ensure order has initialized at least one payment transaction attempt (Finding 3)
  if (!order.paymentAttempts || order.paymentAttempts.size === 0) {
    return {
      success: false,
      code: 'TRANSACTION_NOT_INITIALIZED',
      error: 'Đơn hàng chưa từng khởi tạo giao dịch thanh toán (thiếu payment intent).',
      status: 400,
    };
  }

  // Reconcile transactionId against registered payment attempts
  const attempt = order.paymentAttempts.get(payload.transactionId);
  if (!attempt) {
    return {
      success: false,
      code: 'TRANSACTION_ID_MISMATCH',
      error: `Mã giao dịch webhook '${payload.transactionId}' không tồn tại hoặc không khớp với các giao dịch đã khởi tạo của đơn hàng.`,
      status: 400,
    };
  }

  // Reconcile exact amount
  if (payload.amount !== order.totalAmount) {
    return {
      success: false,
      code: 'AMOUNT_MISMATCH',
      error: `Số tiền thanh toán ${payload.amount} đ không khớp với đơn hàng ${order.totalAmount} đ.`,
      status: 400,
    };
  }

  // Reconcile payment method with the specific payment attempt
  if (payload.paymentMethod !== attempt.paymentMethod) {
    return {
      success: false,
      code: 'PAYMENT_METHOD_MISMATCH',
      error: `Phương thức thanh toán '${payload.paymentMethod}' không khớp với phương thức đã đăng ký '${attempt.paymentMethod}'.`,
      status: 400,
    };
  }

  // 4. Handle already-confirmed order (Finding 1 & 2)
  if (order.status === BookingStatus.CONFIRMED) {
    // Idempotent retry: Same transaction that confirmed the order returns existing ticket
    if (payload.transactionId === order.transactionId) {
      const existingTicket = ticketsStore.get(order.bookingId);
      if (existingTicket) {
        return {
          success: true,
          response: {
            received: true,
            bookingStatus: BookingStatus.CONFIRMED,
            message: 'Đơn hàng đã được xác nhận trước đó.',
          },
          ticket: existingTicket,
        };
      }
    }

    // Different transaction attempting to settle already-confirmed order (Finding 2)
    if (payload.status === PaymentStatus.SUCCEEDED) {
      attempt.status = PaymentStatus.SUCCEEDED;
      attempt.reconciliationRequired = true;
      attempt.reconciliationReason = 'DUPLICATE_PAYMENT_ON_CONFIRMED_ORDER';

      return {
        success: false,
        code: 'DUPLICATE_PAYMENT_RECONCILIATION_REQUIRED',
        error: `Giao dịch '${payload.transactionId}' đã thanh toán thành công nhưng đơn hàng đã được xác nhận bởi giao dịch '${order.transactionId}'. Cần đối soát hoàn tiền khoản thu bổ sung.`,
        status: 409,
      };
    }

    if (payload.status === PaymentStatus.FAILED) {
      attempt.status = PaymentStatus.FAILED;
      return {
        success: true,
        response: {
          received: true,
          bookingStatus: BookingStatus.CONFIRMED,
          message: `Giao dịch '${payload.transactionId}' thất bại (đơn hàng đã được xác nhận trước đó).`,
        },
      };
    }

    // Other statuses (PROCESSING, UNKNOWN, etc.) on an already confirmed order:
    // Update attempt status without mutating order.status or touching seats/tickets
    attempt.status = payload.status;
    return {
      success: true,
      response: {
        received: true,
        bookingStatus: BookingStatus.CONFIRMED,
        message: `Giao dịch '${payload.transactionId}' có trạng thái '${payload.status}' (đơn hàng đã được xác nhận trước đó bởi giao dịch '${order.transactionId}').`,
      },
    };
  }

  // 5. Check order lifecycle & late-arriving webhook
  if (order.status === BookingStatus.CANCELLED) {
    attempt.status = payload.status;
    return {
      success: false,
      code: 'ORDER_CANCELLED',
      error: 'Đơn hàng đã bị hủy trước khi nhận thanh toán.',
      status: 409,
    };
  }

  // TTL expiration check ONLY applies to orders that are PENDING_PAYMENT or already EXPIRED.
  // A CONFIRMED order must never be expired by late webhooks.
  if (order.status === BookingStatus.EXPIRED || (order.status === BookingStatus.PENDING_PAYMENT && order.holdExpiresAt <= Date.now())) {
    order.status = BookingStatus.EXPIRED;
    attempt.status = payload.status;
    attempt.reconciliationRequired = true;
    attempt.reconciliationReason = 'PAYMENT_EXPIRED_RECONCILIATION_REQUIRED';
    return {
      success: false,
      code: 'PAYMENT_EXPIRED_RECONCILIATION_REQUIRED',
      error: 'Thanh toán thành công nhưng thời gian giữ chỗ của đơn hàng đã hết hạn. Đơn hàng chuyển sang trạng thái chờ đối soát.',
      status: 409,
    };
  }

  // 6. Payment Success Processing
  if (payload.status === PaymentStatus.SUCCEEDED) {
    // Issue authoritative ticket with collision-proof ticketCode
    let ticketCode: string;
    do {
      const hex = crypto.randomBytes(4).toString('hex').toUpperCase();
      const num = crypto.randomInt(10000, 99999);
      ticketCode = `TKT-${hex}-${num}-VN`;
    } while (ticketsStore.has(ticketCode));

    const issuedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    // Authentically sign Ticket QR payload using Cinema Core ticket secret
    let qrSignature: string;
    try {
      qrSignature = signTicketQrPayload({
        ticketCode,
        bookingId: order.bookingId,
        showtimeId: order.showtimeId,
        seats: order.seats.map((s) => s.id),
        issuedAt,
        expiresAt,
      });
    } catch (_err) {
      // Preserve order state as PENDING_PAYMENT on signature configuration error (Finding 1)
      return {
        success: false,
        code: 'SERVER_CONFIGURATION_ERROR',
        error: 'Hệ thống chưa được cấu hình khóa ký vé Cinema Core.',
        status: 500,
      };
    }

    const qrData: TicketQrPayload = {
      ticketCode,
      bookingId: order.bookingId,
      showtimeId: order.showtimeId,
      seats: order.seats.map((s) => s.id),
      issuedAt,
      expiresAt,
      signature: qrSignature,
    };

    const ticket: ETicketDto = {
      ticketCode,
      bookingId: order.bookingId,
      partnerTxnId: payload.partnerTxnId,
      paidAt: issuedAt,
      movieTitle: order.movieTitle,
      movieSlug: 'chuyen-tau-cuoi-he',
      cinemaName: order.cinemaName,
      hallName: order.hallName,
      showDate: order.showDate,
      showTime: order.showTime,
      seats: order.seats.map((s) => s.label),
      seatType: order.seats[0]?.type.toUpperCase() || 'VIP',
      comboDescription: order.combos.map((c) => `${c.quantity}x ${c.name}`).join(', '),
      totalPaid: order.totalAmount,
      paymentMethod: payload.paymentMethod,
      status: TicketStatus.ISSUED,
      qrPayload: JSON.stringify(qrData),
    };

    if (!order.ownerUserId || !order.ownerUserId.trim()) {
      return {
        success: false,
        code: 'FORBIDDEN',
        error: 'Đơn hàng thiếu chủ sở hữu xác thực nên không thể phát hành vé.',
        status: 403,
      };
    }

    // Atomic state transition: Only confirm order once ticket is generated and stored
    attempt.status = PaymentStatus.SUCCEEDED;
    order.status = BookingStatus.CONFIRMED;
    order.paymentStatus = PaymentStatus.SUCCEEDED;
    order.transactionId = attempt.transactionId;
    order.paymentMethod = attempt.paymentMethod;

    ticketsStore.set(ticketCode, ticket);
    ticketsStore.set(order.bookingId, ticket);
    ticketOwnersStore.set(ticketCode, order.ownerUserId);
    ticketOwnersStore.set(order.bookingId, order.ownerUserId);

    return {
      success: true,
      response: {
        received: true,
        bookingStatus: BookingStatus.CONFIRMED,
        message: 'Xác nhận thanh toán và phát hành vé thành công.',
      },
      ticket,
    };
  }

  if (payload.status === PaymentStatus.FAILED) {
    attempt.status = PaymentStatus.FAILED;
    order.paymentStatus = PaymentStatus.FAILED;
    // Clear active transactionId so subsequent retry creates a fresh attempt (Finding 3)
    if (order.transactionId === attempt.transactionId) {
      order.transactionId = undefined;
    }
    return {
      success: true,
      response: {
        received: true,
        bookingStatus: BookingStatus.PENDING_PAYMENT,
        message: 'Thanh toán không thành công.',
      },
    };
  }

  return {
    success: true,
    response: {
      received: true,
      bookingStatus: order.status,
      message: 'Ghi nhận trạng thái thanh toán.',
    },
  };
}

export type GetTicketResult =
  | { success: true; ticket: ETicketDto }
  | { success: false; error: string; code: string; status: number };

export function getTicketResult(
  ticketCodeOrBookingId: string,
  callerUserId?: string
): GetTicketResult {
  const ticket = ticketsStore.get(ticketCodeOrBookingId);
  if (!ticket) {
    return {
      success: false,
      code: 'TICKET_NOT_FOUND',
      error: `Không tìm thấy vé xem phim '${ticketCodeOrBookingId}' hoặc vé chưa được phát hành.`,
      status: 404,
    };
  }

  // Fail closed when owner or caller subject is missing or mismatched
  const normalizedCallerId = callerUserId?.trim();
  const order = ordersStore.get(ticket.bookingId);
  const ticketOwnerUserId = (
    ticketOwnersStore.get(ticket.ticketCode) ??
    ticketOwnersStore.get(ticket.bookingId) ??
    order?.ownerUserId ??
    ''
  ).trim();
  if (!normalizedCallerId || !ticketOwnerUserId || ticketOwnerUserId !== normalizedCallerId) {
    return {
      success: false,
      code: 'FORBIDDEN',
      error: 'Bạn không có quyền truy cập vé của tài khoản khác.',
      status: 403,
    };
  }

  return { success: true, ticket };
}

export function seedMissingOwnerOrderAndTicketForTesting(params: {
  bookingId: string;
  ticketCode: string;
  contactEmailSnapshot: string;
}): void {
  const holdExpiresAt = Date.now() + 300 * 1000;
  ordersStore.set(params.bookingId, {
    orderId: `ORD-LEGACY-${params.bookingId}`,
    bookingId: params.bookingId,
    holdId: `HOLD-LEGACY-${params.bookingId}`,
    showtimeId: 'slot-dk-04-1',
    movieTitle: 'Chuyến tàu cuối hè',
    posterUrl: '/posters/chuyen-tau-cuoi-he.jpg',
    durationMinutes: 128,
    format: AVAILABLE_COMBOS[0] ? ('2D_SUBTITLE' as never) : ('2D_SUBTITLE' as never),
    cinemaName: 'CGV Vincom Đồng Khởi',
    hallName: 'Phòng 1',
    showDate: '2026-11-04',
    showTime: '19:30',
    seats: [{ id: 'D1', label: 'D1', price: 110000, type: 'standard' as never }],
    combos: [],
    seatsAmount: 110000,
    combosAmount: 0,
    discountAmount: 0,
    serviceFee: 0,
    totalAmount: 110000,
    status: BookingStatus.CONFIRMED,
    paymentMethod: PaymentMethod.MOMO,
    paymentStatus: PaymentStatus.SUCCEEDED,
    holdExpiresAt,
    holdDurationSeconds: 300,
    ownerUserId: '',
    contactEmailSnapshot: params.contactEmailSnapshot,
  });
  ticketsStore.set(params.ticketCode, {
    ticketCode: params.ticketCode,
    bookingId: params.bookingId,
    partnerTxnId: 'LEGACY-TXN',
    paidAt: new Date().toISOString(),
    movieTitle: 'Chuyến tàu cuối hè',
    movieSlug: 'chuyen-tau-cuoi-he',
    cinemaName: 'CGV Vincom Đồng Khởi',
    hallName: 'Phòng 1',
    showDate: '2026-11-04',
    showTime: '19:30',
    seats: ['D1'],
    seatType: 'STANDARD',
    comboDescription: '',
    totalPaid: 110000,
    paymentMethod: PaymentMethod.MOMO,
    status: TicketStatus.ISSUED,
    qrPayload: '{}',
  });
  ticketsStore.set(params.bookingId, ticketsStore.get(params.ticketCode)!);
}

export function expireOrderForTesting(bookingId: string): void {
  const order = ordersStore.get(bookingId);
  if (order) {
    order.holdExpiresAt = Date.now() - 1000;
    if (order.status === BookingStatus.PENDING_PAYMENT) {
      order.status = BookingStatus.EXPIRED;
    }
  }
}

export function getTicketById(
  ticketCodeOrBookingId: string,
  callerUserId?: string
): ETicketDto | null {
  const result = getTicketResult(ticketCodeOrBookingId, callerUserId);
  return result.success ? result.ticket : null;
}

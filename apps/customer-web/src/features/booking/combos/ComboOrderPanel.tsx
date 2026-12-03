'use client';

/**
 * B-03 Add Order Combos — Reusable Ferrari Dark Cinema Combo Order & Recovery Panel
 * (T015-ui / T022-ui / T026-ui, ready for B-01 Booking Web integration at T002/T035).
 */

import { useEffect, useRef } from 'react';
import {
  canConfirmComboAction,
  computeRemainingHoldSecondsFromCore,
  formatPickupWindowDisplay,
  formatVndString,
  translateComboReasonCode,
  type ComboUiState,
} from './combo-selection-controller.ts';
import styles from './combo-order-panel.module.css';

export interface ComboOrderPanelProps {
  readonly state: ComboUiState;
  readonly onQuantityChange: (comboId: string, nextQuantity: number) => void;
  readonly onRefreshSnapshot: () => void;
  readonly onDropAllCombos: () => void;
  readonly onProceedTicketOnly: () => void;
  readonly onConfirmQuote: () => void;
  readonly onLookupAmbiguousOperation?: () => void;
}

/** Accessible combo selector, Core quote summary, Method B recovery alert & O-04 handover section. */
export function ComboOrderPanel({
  state,
  onQuantityChange,
  onRefreshSnapshot,
  onDropAllCombos,
  onProceedTicketOnly,
  onConfirmQuote,
  onLookupAmbiguousOperation,
}: ComboOrderPanelProps) {
  const alertRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (state.errorBanner && alertRef.current) {
      alertRef.current.focus();
    }
  }, [state.errorBanner]);

  const quantityById = new Map(state.selections.map((s) => [s.comboId, s.quantity]));
  const availableOfferIds = new Set(state.offers.map((o) => o.comboId));
  const unresolvedSelections = state.selections.filter(
    (s) => state.comboAvailability !== 'AVAILABLE' || !availableOfferIds.has(s.comboId)
  );
  const isOperationLockMode =
    state.recoveryMode === 'AMBIGUOUS_LOOKUP_REQUIRED' ||
    state.recoveryMode === 'OPERATION_NOT_FOUND_RETRY_ONLY' ||
    state.pendingOperation !== null;
  const isRecoveryLocked = state.isSubmittingCommand || isOperationLockMode;
  const firstOfferWindow = state.offers[0]?.pickupWindow ?? state.quote?.pickupWindow ?? null;
  const canConfirm = canConfirmComboAction(state);
  const holdSecondsLeft = state.pendingOrder
    ? computeRemainingHoldSecondsFromCore(
        state.pendingOrder.holdExpiresAt,
        state.pendingOrder.serverTime
      )
    : null;

  return (
    <section className={styles.panel} aria-labelledby="combo-panel-heading">
      <header className={styles.header}>
        <div>
          <p className={styles.eyebrow}>Dịch vụ rạp · Tùy chọn B-03</p>
          <h2 id="combo-panel-heading" className={styles.title}>
            Chọn combo bắp nước
          </h2>
        </div>

        <button
          type="button"
          className={styles.secondaryBtn}
          onClick={onProceedTicketOnly}
          disabled={isRecoveryLocked}
        >
          Bỏ qua, tiếp tục chỉ với vé
        </button>
      </header>

      {firstOfferWindow && (
        <div className={styles.shiftBanner}>
          {formatPickupWindowDisplay(firstOfferWindow).label}
        </div>
      )}

      {state.errorBanner && (
        <div
          id={state.errorBanner.focusAlertId}
          ref={alertRef}
          tabIndex={-1}
          role="alert"
          aria-live="assertive"
          className={styles.alertBox}
        >
          <p className={styles.alertHeading}>
            Cần kiểm tra lại combo ({state.errorBanner.code})
          </p>
          <p className={styles.alertText}>{state.errorBanner.message}</p>

          {state.errorBanner.lineChanges.length > 0 && (
            <ul className={styles.reasonList}>
              {state.errorBanner.lineChanges.map((change) => (
                <li key={change.comboId}>
                  <strong>{change.currentName ?? change.comboId}:</strong>{' '}
                  {change.reasonCodes.map(translateComboReasonCode).join(' ')}
                  {change.currentUnitPriceVnd
                    ? ` (Giá mới: ${formatVndString(change.currentUnitPriceVnd)})`
                    : ''}
                  {change.currentPickupWindow
                    ? ` (${formatPickupWindowDisplay(change.currentPickupWindow).label})`
                    : ''}
                </li>
              ))}
            </ul>
          )}

          <div className={styles.actionRow}>
            {isOperationLockMode ? (
              onLookupAmbiguousOperation ? (
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={state.isSubmittingCommand}
                  onClick={onLookupAmbiguousOperation}
                >
                  Tra cứu kết quả từ Core
                </button>
              ) : (
                <p className={styles.statusNotice}>
                  Đang khóa chỉnh sửa cho thao tác {state.pendingOperation?.operationId ?? ''} để chờ
                  kết quả cuối cùng từ Cinema Core.
                </p>
              )
            ) : (
              <>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={state.isSubmittingCommand}
                  onClick={onRefreshSnapshot}
                >
                  Cập nhật danh sách & báo giá lại
                </button>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={state.isSubmittingCommand}
                  onClick={onDropAllCombos}
                >
                  Bỏ combo, chỉ giữ vé
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {unresolvedSelections.length > 0 && (
        <div className={styles.alertBox} aria-label="Combo đã chọn cần xem lại">
          <p className={styles.alertHeading}>Combo đã chọn hiện chưa khả dụng ({unresolvedSelections.length})</p>
          <ul className={styles.reasonList}>
            {unresolvedSelections.map((sel) => {
              const detail = state.unresolvedSelectionReasons[sel.comboId];
              const reasonText = detail
                ? detail.reasonCodes.map(translateComboReasonCode).join(' ')
                : 'Combo không còn khả dụng theo dữ liệu mới nhất.';
              return (
                <li key={sel.comboId}>
                  <span>
                    <strong>{detail?.currentName ?? sel.comboId}</strong> × {sel.quantity}:{' '}
                    {reasonText}
                  </span>{' '}
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={isRecoveryLocked}
                    aria-label={`Bỏ ${detail?.currentName ?? sel.comboId}`}
                    onClick={() => onQuantityChange(sel.comboId, 0)}
                  >
                    Bỏ combo này
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {state.comboAvailability === 'UNVERIFIED' && (
        <div className={styles.emptyNotice} role="status">
          <p>
            Trạng thái nguồn chưa xác minh: Cinema Core chưa đọc được danh mục combo cho suất này.
            Không thể chọn combo hoặc dùng giá dự phòng.
          </p>
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={isRecoveryLocked}
              onClick={onRefreshSnapshot}
            >
              Thử đọc lại từ Core
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={isRecoveryLocked}
              onClick={onProceedTicketOnly}
            >
              Tiếp tục chỉ với vé
            </button>
          </div>
        </div>
      )}

      {state.comboAvailability === 'EMPTY' && (
        <div className={styles.emptyNotice} role="status">
          <p>Suất chiếu này hiện không mở bán combo tại rạp. Bạn có thể tiếp tục đặt vé bình thường.</p>
        </div>
      )}

      {state.comboAvailability === 'AVAILABLE' && (
        <div className={styles.offerGrid}>
          {state.offers.map((offer) => {
            const qty = quantityById.get(offer.comboId) ?? 0;
            const qtyId = `combo-qty-${offer.comboId}`;
            return (
              <article key={offer.comboId} className={styles.offerCard}>
                <div>
                  <h3 className={styles.offerTitle}>{offer.name}</h3>
                  <ul className={styles.componentList}>
                    {offer.components.map((comp, idx) => (
                      <li key={`${offer.comboId}-${idx}`}>
                        {comp.quantity} {comp.unit} {comp.name}
                      </li>
                    ))}
                  </ul>
                </div>

                <div>
                  <p className={styles.priceValue}>
                    {formatVndString(offer.unitDisplayPriceVnd)}
                  </p>
                  <div className={styles.stepperRow}>
                    <span id={qtyId} className={styles.statusNotice}>
                      Số lượng: <strong className={styles.qtyValue}>{qty}</strong>
                    </span>
                    <div className={styles.stepperControls}>
                      <button
                        type="button"
                        className={styles.stepBtn}
                        aria-label={`Giảm số lượng ${offer.name}`}
                        disabled={qty <= 0 || isRecoveryLocked}
                        onClick={() => onQuantityChange(offer.comboId, qty - 1)}
                      >
                        -
                      </button>
                      <button
                        type="button"
                        className={styles.stepBtn}
                        aria-label={`Tăng số lượng ${offer.name}`}
                        disabled={isRecoveryLocked}
                        onClick={() => onQuantityChange(offer.comboId, qty + 1)}
                      >
                        +
                      </button>
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <div className={styles.quoteSection} aria-live="polite">
        {state.isQuoteLoading && (
          <p className={styles.statusNotice}>
            Đang tính lại báo giá từ Cinema Core... Báo giá cũ đã vô hiệu.
          </p>
        )}

        {state.quote && state.isQuoteValidForCurrentSelection && (
          <>
            <table className={styles.summaryTable}>
              <tbody>
                {state.quote.comboLines.map((line) => (
                  <tr key={line.lineId} className={styles.summaryRow}>
                    <td>
                      {line.name} × {line.quantity}
                    </td>
                    <td className={styles.summaryAmount}>
                      Gốc {formatVndString(line.baseAmountVnd)} · Giảm{' '}
                      {formatVndString(
                        (
                          BigInt(line.autoDiscountVnd) + BigInt(line.voucherDiscountVnd)
                        ).toString()
                      )}{' '}
                      · <strong>Phải trả {formatVndString(line.payableAmountVnd)}</strong>
                    </td>
                  </tr>
                ))}
                <tr className={styles.summaryRow}>
                  <th>Tổng phải trả toàn đơn</th>
                  <td className={styles.summaryAmount}>
                    <strong>{formatVndString(state.quote.totalPayableVnd)}</strong>
                  </td>
                </tr>
              </tbody>
            </table>
          </>
        )}

        <div className={styles.actionRow}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={!canConfirm}
            onClick={onConfirmQuote}
          >
            {state.isSubmittingCommand
              ? 'Đang gửi xác nhận...'
              : state.recoveryMode === 'OPERATION_NOT_FOUND_RETRY_ONLY'
                ? 'Thử gửi lại đúng xác nhận đã khóa mã'
                : 'Xác nhận đơn với báo giá hiện tại'}
          </button>
        </div>
      </div>

      {state.pendingOrder && !state.purchasedHandover && (
        <div className={styles.orderSection}>
          <h3 className={styles.offerTitle}>
            Đơn chờ #{state.pendingOrder.orderId} · Revision {state.pendingOrder.currentRevision}
          </h3>
          <p className={styles.statusNotice}>
            Trạng thái: {state.pendingOrder.orderStatus} · Giữ ghế còn{' '}
            <strong>{holdSecondsLeft ?? 0} giây</strong> · Chưa mua (0 quyền nhận combo tại quầy).
          </p>
          <p className={styles.priceValue}>
            Số phải trả đã chốt: {formatVndString(state.pendingOrder.totalPayableVnd)}
          </p>
        </div>
      )}

      {state.purchasedHandover && state.purchasedHandover.confirmationStatus === 'CONFIRMED' && (
        <div className={styles.handoverSection}>
          <h3 className={styles.offerTitle}>
            Quyền nhận combo O-04 · Đơn #{state.purchasedHandover.orderId} (Revision đã mua{' '}
            {state.purchasedHandover.paidRevision})
          </h3>
          <p className={styles.statusNotice}>
            {formatPickupWindowDisplay(state.purchasedHandover.pickupWindow).label} · Trạng thái
            nhận:{' '}
            {state.purchasedHandover.claimStatus === 'CLAIMED'
              ? 'Đã nhận hết 1 lần'
              : 'Sẵn sàng nhận 1 lần cho cả đơn'}
          </p>
          <table className={styles.summaryTable}>
            <tbody>
              {state.purchasedHandover.lines.map((line) => (
                <tr key={line.lineId} className={styles.summaryRow}>
                  <td>
                    {line.name} × {line.quantity}
                  </td>
                  <td className={styles.summaryAmount}>
                    Thực trả: <strong>{formatVndString(line.paidAmountVnd)}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

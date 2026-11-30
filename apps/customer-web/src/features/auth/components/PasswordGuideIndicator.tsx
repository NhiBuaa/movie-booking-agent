'use client';

import React from 'react';
import { countUnicodeCodePointsNFC } from '@platform/contracts';
import styles from '../styles/auth.module.css';

interface PasswordGuideIndicatorProps {
  password: string;
}

export const PasswordGuideIndicator: React.FC<PasswordGuideIndicatorProps> = ({ password }) => {
  const lengthNFC = countUnicodeCodePointsNFC(password);
  const isBlank = lengthNFC === 0;
  const isTooLong = lengthNFC > 128;
  const isValidLength = lengthNFC >= 15 && lengthNFC <= 128;

  let statusText = 'Cần từ 15 đến 128 ký tự (khuyến khích dùng cụm từ dễ nhớ).';
  let statusClassName = styles.passwordGuideCount;

  if (!isBlank && isTooLong) {
    statusText = `Vượt quá giới hạn tối đa ${lengthNFC - 128} ký tự.`;
    statusClassName = `${styles.passwordGuideCount} ${styles.passwordGuideCountError}`;
  } else if (!isBlank && !isValidLength) {
    statusText = `Cần thêm ${15 - lengthNFC} ký tự nữa (tối thiểu 15 ký tự).`;
    statusClassName = `${styles.passwordGuideCount} ${styles.passwordGuideCountWarn}`;
  } else if (isValidLength) {
    statusText = 'Độ dài mật khẩu đạt chuẩn an toàn.';
    statusClassName = `${styles.passwordGuideCount} ${styles.passwordGuideCountOk}`;
  }

  return (
    <div
      className={styles.passwordGuideBox}
      data-testid="password-guide-indicator"
      aria-live="polite"
    >
      <div className={styles.passwordGuideHeader}>
        <span className={statusClassName}>{statusText}</span>
        <span data-testid="password-nfc-counter" className={styles.passwordGuideLengthTag}>
          {lengthNFC} / 128 ký tự (NFC)
        </span>
      </div>
      <ul className={styles.passwordGuideList}>
        <li>Độ dài bắt buộc từ 15 đến 128 ký tự Unicode (giữ nguyên khoảng trắng &amp; chữ có dấu).</li>
        <li>Không bắt buộc chữ hoa, chữ số hoặc ký tự đặc biệt phức tạp.</li>
        <li>Mật khẩu phổ biến hoặc từng bị lộ sẽ bị từ chối khi tạo tài khoản.</li>
      </ul>
    </div>
  );
};

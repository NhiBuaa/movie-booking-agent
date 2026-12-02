'use client';

import type { DiscoveryIssueCode } from '@platform/contracts';
import styles from '../styles/discovery-panels.module.css';

interface DiscoveryStatusBannerProps {
  issues?: readonly (DiscoveryIssueCode | string)[];
  title?: string;
  compact?: boolean;
}

const ISSUE_MESSAGES: Record<string, string> = {
  CATALOG_DEGRADED:
    'Nguồn thông tin phim đang gián đoạn. Dữ liệu hiển thị có thể chưa đầy đủ và không thay bằng danh sách mẫu.',
  CATALOG_UNAVAILABLE:
    'Nguồn thông tin phim đang tạm ngưng; hệ thống không thay bằng danh sách mẫu.',
  CORE_DEGRADED:
    'Nguồn lịch chiếu và tình trạng chỗ ngồi tạm thời gián đoạn. Vui lòng thử tải lại sau ít phút.',
  SCHEDULE_UNAVAILABLE:
    'Lịch chiếu và trạng thái mở bán từ Cinema Core đang gián đoạn.',
  COMMUNITY_DEGRADED:
    'Điểm đánh giá và bình luận cộng đồng tạm chưa tải được. Thông tin phim và lịch chiếu vẫn sẵn sàng.',
  REVIEWS_UNAVAILABLE:
    'Đánh giá cộng đồng tạm thời chưa sẵn sàng.',
  SEARCH_INDEX_DEGRADED:
    'Chỉ mục tìm kiếm đang gián đoạn. Bạn vẫn có thể tìm theo tên hoặc tên gọi khác và dùng bộ lọc. Tìm theo nội dung, sửa lỗi gõ và xếp hạng cá nhân hóa đang tạm dừng.',
  INDEX_UNAVAILABLE:
    'Chỉ mục tìm kiếm đang gián đoạn; kết quả đã đối chiếu trực tiếp từ nguồn chính.',
  SEMANTIC_UNAVAILABLE:
    'Tìm kiếm theo ngữ nghĩa tạm thời không khả dụng; hệ thống đang dùng đối chiếu từ khóa chính xác.',
  SEMANTIC_GATE_PENDING:
    'Tìm kiếm ngữ nghĩa bằng mô hình ngoài đang ở chế độ kiểm chứng từ khóa an toàn.',
  IDENTITY_UNCONFIRMED:
    'Không xác nhận được phiên tài khoản ngay lúc này nên đang hiển thị chế độ khám phá công khai.',
  PERSONALIZATION_UNCONFIRMED:
    'Chưa xác nhận được trạng thái cá nhân hóa; đang hiển thị danh sách công khai.',
  PERSONALIZATION_EXPIRED:
    'Phiên cá nhân hóa tạm thời cho khách đã hết hạn hoặc được đặt lại.',
  PERSONALIZATION_UNAVAILABLE:
    'Dịch vụ cá nhân hóa tạm thời gián đoạn; kết quả công khai vẫn hoạt động bình thường.',
  PRICE_UNCONFIRMED:
    'Giá vé của suất chiếu đang được cập nhật lại từ nguồn chính.',
  RESULT_INCOMPLETE:
    'Một phần kết quả có thể chưa đầy đủ do nguồn phụ trợ đang tạm bận.',
  CATALOG_OR_CORE_UNCONFIGURED:
    'Dịch vụ Catalog hoặc Cinema Core chưa được kết nối trong môi trường hiện tại.',
};

export function DiscoveryStatusBanner({
  issues = [],
  title = 'Thông báo trạng thái dữ liệu',
  compact = false,
}: DiscoveryStatusBannerProps) {
  const uniqueIssues = Array.from(new Set(issues)).filter(Boolean);
  if (uniqueIssues.length === 0) return null;

  return (
    <section
      role="status"
      aria-live="polite"
      data-testid="discovery-degraded-banner"
      className={compact ? styles.statusBannerCompact : styles.statusBanner}
    >
      <p className={styles.statusTitle}>{title}</p>
      <ul className={styles.statusList}>
        {uniqueIssues.map((code) => (
          <li key={code} data-issue-code={code}>
            {ISSUE_MESSAGES[code] ?? `Trạng thái hệ thống: ${code}`}
          </li>
        ))}
      </ul>
    </section>
  );
}

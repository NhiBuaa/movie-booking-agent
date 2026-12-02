# Bộ chuẩn đo chất lượng tìm kiếm D-01 (T019 — Chờ Product Owner duyệt ngưỡng)

> [!IMPORTANT]
> **Trạng thái cổng T019 / T026:** **CHỜ PRODUCT OWNER PHÊ DUYỆT**. Agent chưa tự phê duyệt ngưỡng và chưa gọi nhà cung cấp embedding thật (`T025`).

## 1. Bộ mẫu tiếng Việt tổng hợp có nhãn (`benchmark-corpus.json`)

- Nguồn dữ liệu: 100% dữ liệu tổng hợp không chứa PII tại `services/cinema-core/src/discovery/benchmark-corpus.json` (tập seed D-01 gồm 7 phim phát hành + 1 phim `UNPUBLISHED` đối chứng âm tính).
- Phân nhóm truy vấn:
  - Khớp chính xác tiêu đề có dấu & không dấu (`exact_title`, `alias_no_diacritics`)
  - Lỗi gõ nhẹ / mất dấu (`typo_title`)
  - Truy vấn ngữ nghĩa tự nhiên tiếng Việt (`mood_semantic`)
  - Truy vấn kết hợp định dạng & ngày chiếu (`facet_filter`)
  - Truy vấn đối chứng âm tính phim ngừng phát hành (`unpublished_negative`)

## 2. Phương pháp đo & Baseline đề xuất

- **Baseline so sánh:** Đối chiếu chế độ `LEXICAL` (truy vấn trực tiếp không có vector ngữ nghĩa) với chế độ `HYBRID` sau khi Product Owner mở cổng `T025`.
- **Chỉ số đo (`K = 5` và `K = 10`):**
  - `Recall@5`, `Recall@10`
  - `MRR@10` (Mean Reciprocal Rank)
  - `nDCG@10`
  - **Bất biến cứng (Zero-tolerance):** `unpublishedLeakCount === 0` và `piiOutboundCalls === 0`.

## 3. Ngưỡng đề xuất trình Product Owner phê duyệt

| Chỉ số | Baseline Lexical | Ngưỡng mục tiêu đề xuất (Hybrid + Ranking) | Ghi chú |
|---|---:|---:|---|
| `Exact-title Hit@1` | >= 0.95 | >= 0.98 | Khớp chính xác tiêu đề/alias phải đứng đầu |
| `Recall@5` | >= 0.65 | >= 0.85 | Bắt buộc tính sau khi mở `T025` với vector thật |
| `MRR@10` | >= 0.65 | >= 0.80 | - |
| `nDCG@10` | >= 0.68 | >= 0.82 | - |
| `Unpublished Leak` | 0 | 0 | Cứng, không ngoại lệ |

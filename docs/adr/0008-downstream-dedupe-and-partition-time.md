# ADR 0008: Khử trùng ở tầng query và partition theo thời điểm nhận

- **Trạng thái:** Accepted. Người dùng ủy quyền cho người review kiến trúc tự chốt (2026-12-09). Đã áp dụng trong code.
- **Ngày:** 2026-12-09

## Bối cảnh

Hai vấn đề nằm trong thiết kế lake:

1. **Trùng lặp.** Firehose có ngữ nghĩa at-least-once. Client retry khi gặp 503 có thể gửi lại cùng một `event_id`. Lake không xóa trùng khi ghi.
2. **Partition theo thời điểm nhận.** `dt` lấy từ `!{timestamp:yyyy-MM-dd}` của Firehose, tức thời điểm ghi, không phải `occurred_at` của event. Event phát sinh gần nửa đêm hoặc bị trễ do mạng sẽ rơi vào ngày khác.

## Quyết định

1. **Khử trùng ở query.** `event_counts` dùng `COUNT(DISTINCT event_id)` thay cho `COUNT(*)`. Xem [queries.ts](../../services/analyst-api/src/queries.ts) và [queries.test.ts](../../services/analyst-api/test/queries.test.ts). Quy tắc này là một phần của danh mục metric: metric mới đếm event phải dùng `DISTINCT event_id`.
2. **Giữ `dt` là ngày UTC của thời điểm nhận.** Namespace `!{timestamp:...}` của Firehose dùng UTC và lấy thời điểm của record cũ nhất trong object (đã đối chiếu tài liệu AWS, ngày 2026-12-09). Đổi sang `occurred_at` cần JQ parse timestamp trong pipeline ghi, và event trễ vẫn phải có một partition để nằm.
3. **Mô tả metric nói rõ điều này.** `daily_active_users` ghi trong description: "dt is the day the event reached the lake, not occurred_at."

## Các phương án khử trùng

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| A. `COUNT(DISTINCT event_id)` trong query (đã chọn) | Một dòng SQL, không thêm thành phần | Chậm hơn `COUNT(*)`. Phải làm ở mọi metric đếm event. Chưa đo trên Athena thật. | Đo khi có dữ liệu thật |
| B. Job Athena CTAS định kỳ, `ROW_NUMBER()` theo `event_id` | Bảng sạch cho mọi query | Thêm job, thêm bảng, thêm chi phí và độ trễ | Cân nhắc khi lượng dữ liệu lớn |
| C. Khử trùng lúc ingest (DynamoDB conditional write) | Chặn trùng từ client | Thêm latency và chi phí mỗi request. Không chặn được trùng do Firehose. | Không chọn |

## Các phương án partition

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| Giữ `dt` theo thời điểm nhận (đã chọn) | Không phụ thuộc parse timestamp, event trễ có chỗ nằm rõ ràng | Metric theo ngày lệch với thời điểm người dùng hành động | Đã ghi trong description metric |
| `dt` theo ngày UTC của `occurred_at` | Metric đúng với thời điểm người dùng hành động | JQ phải parse `occurred_at`. Event sai định dạng phải có đường xử lý riêng. Event trễ vẫn rơi vào partition cũ. | Đổi khi có yêu cầu metric theo thời điểm hành động |

## Hệ quả

- Trùng vẫn nằm trong lake. Chỉ được khử khi đọc, nên mọi query mới phải nhớ điều này.
- Batch retry gửi lại toàn bộ batch khi gặp 503, nên một lần retry có thể sinh trùng nhiều event hơn single event. Xem [ADR 0009](0009-batch-endpoint-and-record-packing.md).
- Số theo ngày là "ngày event đến lake". Khi có backfill hoặc sự cố ingest kéo dài, số ngày đó sẽ dồn vào ngày đến, không phải ngày xảy ra.
- Nếu sau này thêm job CTAS (phương án B), quyết định khử trùng ở query có thể được thay thế. Khi đó cập nhật ADR này.

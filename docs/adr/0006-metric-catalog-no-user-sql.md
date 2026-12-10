# ADR 0006: Danh mục metric cố định, client không gửi SQL

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

analyst-api mở ra cho nội bộ truy vấn dữ liệu sự kiện. Nếu nhận SQL từ client, một request có thể quét toàn bộ lake, đọc cột nhạy cảm, hoặc làm Athena tốn tiền.

## Quyết định

- Mỗi metric là một mục trong `METRICS` ở [queries.ts](../../services/analyst-api/src/queries.ts), có `id`, `description`, `maxRows` và hàm `sql`.
- Client chỉ gửi `metricId`, `app_id` và khoảng ngày. Giá trị được bind qua `ExecutionParameters` của Athena. Athena thay mỗi `?` bằng một biểu thức SQL, nên mỗi chuỗi phải được bọc dấu nháy đơn, dấu `'` bên trong nhân đôi (`toAthenaParameter` trong [athena.ts](../../services/analyst-api/src/athena.ts)). Trước bản vá 2026-12-10, thiếu bước này nên mọi query thật lỗi.
- Cột đếm (`numeric` trong `METRICS`) được chuyển thành số trong response. Client không phải parse chuỗi. Chỉ chuỗi toàn chữ số mới thành số. Ô trống hoặc không hợp lệ thành `null` (`toCount` trong [app.ts](../../services/analyst-api/src/app.ts)), vì `Number('')` và `Number(' ')` đều bằng 0 và sẽ báo sai là không có người dùng nào.
- Mọi `?` trong SQL phải so sánh với chuỗi, vì mỗi giá trị bind được gửi dưới dạng literal có nháy đơn. Một placeholder số sẽ không khớp kiểu. Ghi chú này nằm trong `MetricDefinition` ở [queries.ts](../../services/analyst-api/src/queries.ts).
- Mỗi API call tới Athena có deadline riêng (`callTimeoutMs`, mặc định 5 s) qua `AbortSignal`. Timeout tổng của query chỉ được kiểm tra giữa các lần poll, nên không có deadline riêng thì một call treo có thể vượt xa ngân sách. Khi một lần poll trạng thái lỗi hoặc bị abort, runner vẫn gọi `StopQueryExecution` trước khi trả lỗi, vì query có thể vẫn đang chạy.
- Mọi route metric yêu cầu bearer token ([ADR 0011](0011-analyst-api-bearer-token.md)).
- Mọi query đều lọc `app_id` và `dt` để Athena chỉ đọc prefix cần thiết.
- Khoảng ngày tối đa 365 ngày, kiểm tra trong [app.ts](../../services/analyst-api/src/app.ts).

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| Client gửi SQL | Linh hoạt nhất | Rủi ro quét toàn bộ lake, SQL injection, lộ cột | Không bao giờ |
| Query builder từ JSON | Linh hoạt có kiểm soát | Phải viết và test bộ builder. Dễ mở rộng thành SQL nửa vời. | Không chọn ở giai đoạn này |
| Danh mục cố định (đã chọn) | Mỗi SQL được review trong PR. Chi phí biết trước. | Thêm metric phải sửa code và deploy | Giữ |

## Hệ quả

- Thêm metric mới là một thay đổi có review. Điều này là chủ đích.
- Analyst bằng ngôn ngữ tự nhiên (text-to-SQL với Bedrock) chưa được xây dựng. Nếu làm, nó phải đi qua cùng danh mục hoặc một lớp validate riêng.
- Metric đếm event dùng `COUNT(DISTINCT event_id)` để khử trùng khi đọc. Quy tắc này và phần còn lại của rủi ro trùng nằm trong [ADR 0008](0008-downstream-dedupe-and-partition-time.md).

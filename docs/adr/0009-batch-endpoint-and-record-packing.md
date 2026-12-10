# ADR 0009: Endpoint batch và đóng gói nhiều event vào một record Firehose

- **Trạng thái:** Accepted (2026-12-09). Đã áp dụng trong code.
- **Ngày:** 2026-12-09

## Bối cảnh

Firehose tính phí theo record, và mỗi record được làm tròn lên bội số 5 KB khi ghi bằng Direct PUT hoặc Kinesis Data Streams. `PutRecordBatch` vẫn tính phí từng record, không gộp (đã đối chiếu trang giá và FAQ của AWS Firehose, ngày 2026-12-09).

Một event JSON thường chỉ vài trăm byte. Nếu mỗi event là một record, phần lớn byte được tính phí là phần đệm. Đây là lever chi phí lớn nhất của ingest, nhưng chi phí tiết kiệm được chưa đo bằng dữ liệu thật.

Giới hạn cần tuân thủ: record tối đa 1000 KiB, `PutRecordBatch` tối đa 500 record và 4 MiB mỗi lần gọi.

## Quyết định

1. **Thêm `POST /v1/events/batch`** nhận tối đa 100 event (`MAX_BATCH_EVENTS`), body tối đa 2 MiB. Trần này bằng `MAX_BATCH_EVENTS × MAX_EVENT_BYTES` cộng 64 KiB biên, lấy từ contract để hai con số không lệch nhau. Route `POST /v1/events` giữ nguyên cho một event.
2. **Đóng gói greedy** trong [records.ts](../../services/ingest/src/records.ts): các dòng JSON được ghép vào record cho đến khi gần `RECORD_TARGET_BYTES` (900 KiB, chừa khoảng trống dưới giới hạn 1000 KiB). Một dòng vượt giới hạn record thì ném `RangeError`.
3. **Chia nhóm cho `PutRecordBatch`**: mỗi lần gọi không quá 500 record và 4 MiB ([limits.ts](../../services/ingest/src/limits.ts)).
4. **Validation là all-or-nothing.** Một event sai schema làm cả batch trả 422, kèm `events.<i>.<field>` để client biết event nào.

## Các phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| A. Một `PutRecord` cho mỗi event | Đơn giản, lỗi cô lập từng event | Phí đệm 5 KB cho mỗi event nhỏ | Giữ cho route single |
| B. Batch endpoint và đóng gói (đã chọn) | Giảm số record tính phí khi client gửi batch | Lỗi một record làm cả batch retry. Logic đóng gói phải test kỹ. | Khuyến khích client dùng batch |
| C. Kinesis Data Streams đệm trước Firehose | Gom ghi tốt hơn, có replay | Thêm thành phần và chi phí shard. Không cần ở quy mô hiện tại. | Không chọn |

## Hệ quả

- **Retry gây trùng.** `PutRecordBatch` có thể ghi thành công một phần. Sink gửi lại chỉ các record bị từ chối, tối đa 3 lần. Khi hết lượt, code ném `SinkWriteError`, handler trả 503 cho cả batch, và client retry cả batch. Các record đã ghi trước đó sẽ bị ghi lại. Trùng này được xử lý ở query theo [ADR 0008](0008-downstream-dedupe-and-partition-time.md).
- **Không có ghi một phần từ phía API.** Batch hoặc được chấp nhận toàn bộ, hoặc bị từ chối toàn bộ. Client không phải tự tách lỗi.
- **Tiết kiệm chi phí chưa đo.** Con số phụ thuộc kích thước event thực tế, chưa có dữ liệu production. Cần đo tỷ lệ byte đệm trước và sau khi client chuyển sang batch.
- **Route single vẫn tốn 5 KB mỗi request.** Đây là giá của sự đơn giản. Tài liệu client nên khuyến khích batch khi gửi nhiều event cùng lúc.
- **Lambda phải giữ toàn bộ batch trong bộ nhớ.** Một batch đầy đủ chiếm khoảng 1.6 MiB body. Memory 256 MB, chưa đo thời gian chạy thật.
- **Khoảng trắng trong JSON tính vào trần body.** Trần 413 áp dụng lên body thô, còn giới hạn 16 KiB áp dụng lên event đã serialize. Client gửi JSON nhiều khoảng trắng có thể bị 413 dù mỗi event đều hợp lệ. Khuyến nghị client gửi JSON compact.
- **Bản vá lần này.** Trước đó trần là 1 MiB, nên một batch 100 event hợp lệ cỡ 1.5 MB bị 413. Test `accepts a full batch of MAX_BATCH_EVENTS events near the per-event cap` ghi lại trường hợp này.
- **Bản vá ngày 2026-12-10.** Trước đó sink không retry nội bộ: một lỗi từ chối một phần ném ngay. Nay chỉ record bị từ chối được gửi lại. Route batch vẫn không ghi một phần từ phía client.
- **WAF không chặn body batch.** `SizeRestrictions_BODY` của managed rule set chặn body trên 8 KB, nên một batch 100 event bị chặn trước khi tới Lambda. Rule này nay chỉ đếm (`count`). Ba rule body khác (`CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) cũng chỉ đếm. Group `AWSManagedRulesSQLiRuleSet` (chứa `SQLi_BODY`) được gắn ở chế độ count từ [ADR 0014](0014-prod-gaps-closed-without-deploy.md). Trần thực là `MAX_BATCH_BODY_BYTES` trong Lambda và giới hạn của API Gateway. Xem [ADR 0013](0013-time-budgets-concurrency-waf-and-alarm-key.md) về rủi ro còn lại.

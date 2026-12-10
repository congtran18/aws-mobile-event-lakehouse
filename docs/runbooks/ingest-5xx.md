# Runbook: ingest trả 503 hoặc 5xx tăng

> **Trạng thái:** Quy trình dự kiến. Chưa diễn tập trên AWS vì repo chưa được deploy. Tên metric CloudWatch dưới đây cần đối chiếu với tài liệu AWS trước khi dùng thật.

## Triệu chứng

- Tỷ lệ 503 từ `POST /v1/events` tăng so với baseline.
- Hoặc `5XXError` của API Gateway tăng.
- Hoặc Lambda `Errors` và `Throttles` tăng.

## Hiểu trước: 503 đến từ đâu

| Status | Nguồn | Ý nghĩa | Client nên làm |
|---|---|---|---|
| 503 kèm `retry-after: 5` | Handler, khi sink lỗi | Firehose throttle hoặc lỗi tạm thời | Retry sau 5 giây |
| 5xx do API Gateway | Gateway hoặc integration | Lambda lỗi hoặc timeout | Retry, nhưng cần xem log |
| 422, 413, 400 | Handler | Lỗi phía client | Không retry, sửa payload |

Chỉ 503 từ handler là tín hiệu có chủ đích. Các status còn lại có nghĩa Lambda hoặc gateway đang lỗi.

Với `POST /v1/events/batch` (tối đa 100 event trong một request), sink đã gửi lại các record bị từ chối tối đa 3 lần trước khi trả 503. Khi 503 xuất hiện, cả batch không được xác nhận. Các record đã ghi trong lượt trước đó có thể bị ghi lại khi client retry. Trùng được khử khi query theo [ADR 0008](../adr/0008-downstream-dedupe-and-partition-time.md). Xem [ADR 0009](../adr/0009-batch-endpoint-and-record-packing.md).

## Cảnh báo đã cấu hình

Stack `ingest` tạo bốn alarm, gửi về SNS topic `<prefix>-ingest-alarms`. Topic được mã hóa bằng khóa riêng `IngestAlarmKey` (CMK, xoay khóa hằng năm). Không dùng `aws/sns` vì CloudWatch không gửi được thông báo tới topic mã hóa bằng khóa đó. Topic từ chối request không dùng TLS và chỉ cho phép CloudWatch publish trong account này. Xem [ADR 0013](../adr/0013-time-budgets-concurrency-waf-and-alarm-key.md).

Kiểm tra sau mỗi lần deploy: gửi một alarm thử (`aws cloudwatch set-alarm-state` tới trạng thái ALARM) và xác nhận subscriber nhận được thông báo. Việc này chưa được kiểm chứng trên AWS thật.

| Alarm | Ngưỡng | Ý nghĩa |
|---|---|---|
| `LambdaErrorsAlarm` | 5 lỗi trong 5 phút | Lambda ingest đang lỗi |
| `LambdaThrottlesAlarm` | 1 throttle trong 5 phút | Đã chạm reserved concurrency |
| `Api5xxAlarm` | 10 lỗi 5xx trong 5 phút | API trả 5xx |
| `LakeDeliveryFailedAlarm` | Trung bình `DeliveryToS3.Success` dưới 1 trong 15 phút | Có lần giao hàng tới S3 thất bại |

Không có dữ liệu thì alarm không báo (`notBreaching`), vì không có traffic không phải là sự cố.

**Topic chưa có người nhận.** Thêm subscriber sau khi deploy, ví dụ `aws sns subscribe --topic-arn <ARN> --protocol email --notification-endpoint <địa chỉ trực>`. Không có subscriber thì alarm đổi trạng thái nhưng không ai được báo.

## Bước xử lý

1. **Xác định nguồn.** So sánh `5XXError` của API Gateway với số 503 trong log Lambda. Nếu khớp, lỗi nằm ở sink.
2. **Xem log Lambda.** Log là JSON có cấu trúc, có trường `level`. Lọc `message = "sink_write_failed"` để thấy lỗi ghi Firehose. Dòng này có `requestId`, `events` (số event trong request) và `error` (tên lỗi). Không có `event_id`, vì một request batch có nhiều event. Dòng `event_accepted` mới có `event_id`. Log không chứa payload của event.
3. **Kiểm tra Firehose.** Xem metric throttle của delivery stream `<prefix>-events`, và metric giao hàng thành công tới S3.
4. **Kiểm tra `errors/` trên S3.** Nếu có object mới, Firehose đang không giao được record. Đây là dữ liệu cần xử lý lại, không phải mất.
5. **Quyết định.**
   - Throttle ngắn: để client retry. Không cần làm gì.
   - Lỗi cấu hình sau deploy mới: rollback stack CDK về commit trước, rồi deploy lại.
   - Lỗi IAM: kiểm tra role Lambda và role Firehose trong `ingest-stack.ts` và `data-stack.ts`.

## Tiêu chí xác nhận đã xử lý

- Tỷ lệ 503 về mức baseline trong 15 phút.
- Không có object mới trong `errors/` sau thời điểm xử lý.
- Số event trong S3 tăng đều theo giờ, không có khoảng trống.

## Không làm

- Không tăng `maxAttempts` ở client để che lỗi. Làm vậy chỉ đẩy tải vào Firehose.
- Không tắt WAF hoặc throttling để "thông" traffic. Đây là kiểm soát bảo mật.

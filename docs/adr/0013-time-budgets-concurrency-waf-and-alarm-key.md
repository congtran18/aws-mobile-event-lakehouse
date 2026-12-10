# ADR 0013: Ngân sách thời gian, giới hạn đồng thời, WAF đếm body và khóa KMS cho alarm

- **Trạng thái:** Accepted (đề xuất của người viết code, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-10

## Bối cảnh

Review bên ngoài đợt hai nêu bốn rủi ro trong đường ingest và analyst API:

1. **Alarm không bao giờ tới được ai.** Topic SNS của alarm dùng khóa `alias/aws/sns`. CloudWatch không gửi được thông báo tới topic mã hóa bằng khóa AWS-managed này, nên alarm đổi trạng thái nhưng không có gì được gửi đi. Review xếp đây là mức nghiêm trọng cao nhất.
2. **Retry lồng nhau có thể vượt timeout Lambda.** SDK retry tối đa 3 lần, sink retry tối đa 3 lần, và Lambda chỉ có 15 s. Không có giới hạn tổng thì một Firehose chậm có thể làm hàm bị dừng giữa chừng.
3. **Rule WAF trên body chặn event hợp lệ.** `SizeRestrictions_BODY` đã được chuyển sang đếm ở đợt trước. Ba rule body khác của Common Rule Set (`CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) vẫn chặn, và chúng khớp các chuỗi thường gặp trong JSON như `<`, `../`, URL.
4. **analyst-api không giới hạn số query đồng thời.** Athena có quota DML dùng chung cho cả account. HPA theo CPU không phản ánh đúng tải, vì service chủ yếu chờ Athena, CPU thấp nhưng query vẫn chồng lên nhau.

## Quyết định

**Alarm có khóa riêng.** `IngestAlarmKey` là CMK có xoay khóa hằng năm. Key policy chỉ cho `cloudwatch.amazonaws.com` dùng `kms:Decrypt` và `kms:GenerateDataKey*`, với điều kiện `aws:SourceAccount` là account này. Topic policy cho phép đúng principal đó `sns:Publish`, cũng có điều kiện `aws:SourceAccount`. Prod giữ khóa (`RETAIN`), sandbox và dev xóa khi destroy. Chi tiết ở [ingest-stack.ts](../../infra/lib/stacks/ingest-stack.ts).

**Ngân sách thời gian theo tầng:**

| Tầng | Giới hạn | Ở đâu |
|---|---|---|
| Một lần `writeRecords` | 10 s, dùng chung cho mọi chunk | `timeBudgetMs` trong [sink.ts](../../services/ingest/src/sink.ts) |
| Một lần gọi `PutRecordBatch` | Bằng thời gian còn lại, qua `AbortSignal.timeout` | sink.ts |
| Pause giữa các lượt retry | Bị cắt theo thời gian còn lại. Hết ngân sách thì không retry. | sink.ts |
| Một HTTP request tới Firehose | `requestTimeout` 3 s, `connectionTimeout` 1 s, `maxAttempts` 3, `retryMode` adaptive | [index.ts](../../services/ingest/src/index.ts) |
| Lambda | 15 s, cao hơn ngân sách 10 s để có chỗ khởi tạo và trả lời | [ingest-stack.ts](../../infra/lib/stacks/ingest-stack.ts) |
| Một query Athena | `ATHENA_TIMEOUT_MS` (30 s) cho cả query. Mỗi API call có `callTimeoutMs` 5 s. | [athena.ts](../../services/analyst-api/src/athena.ts) |

Hai lớp retry được giữ có chủ đích. SDK retry các lỗi tầng mạng và throttle. Sink retry các record bị từ chối trong `FailedPutCount`, là lỗi mà SDK không thấy. Ngân sách làm cho tổng thời gian bị chặn, dù số lần gọi có thể nhiều hơn một lớp đơn lẻ.

**WAF:** bốn rule body trong `AWSManagedRulesCommonRuleSet` (`SizeRestrictions_BODY`, `CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`) chuyển sang `count`. Lambda là điểm kiểm soát thật, nhờ schema Zod và `MAX_BATCH_BODY_BYTES`.

Lưu ý sửa lại so với bản nháp: trước đây ADR ghi `SQLi_BODY` vẫn chặn. Điều đó sai. `SQLi_BODY` thuộc `AWSManagedRulesSQLiRuleSet`, không thuộc Common Rule Set, và group này chưa được gắn vào WebACL lúc viết ADR. Từ [ADR 0014](0014-prod-gaps-closed-without-deploy.md), group được gắn ở chế độ count. Chưa có rule SQLi nào chặn request.

**Giới hạn đồng thời trong analyst-api:** mỗi pod có `ConcurrencyLimit` ([limiter.ts](../../services/analyst-api/src/limiter.ts)), mặc định 2 (`ATHENA_MAX_CONCURRENCY`, từ 1 đến 16). Request vượt giới hạn nhận `503 {"error":"busy"}` và `retry-after: 1`, không được xếp hàng. Request không hợp lệ không chiếm slot.

**Lifecycle S3:** `events/` chuyển sang Intelligent-Tiering sau 30 ngày, không dùng STANDARD_IA. Xem [ADR 0005](0005-json-lake-before-iceberg.md).

**Sandbox:** `systemNodeMin` từ 1 lên 2, để một node lỗi hoặc đang nâng cấp không làm Argo CD và các pod hệ thống mất hết.

## Phương án đã cân nhắc

| Hạng mục | Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|---|
| Khóa alarm | `alias/aws/sns` (cũ) | Không tạo khóa | CloudWatch không gửi được, alarm vô hình | Loại bỏ |
| Khóa alarm | CMK riêng (chọn) | Alarm hoạt động, có key policy rõ ràng | Thêm một khóa KMS phải trả phí | Giữ |
| Retry | Tắt SDK retry, chỉ sink retry | Ít lớp hơn | Mất retry tầng mạng và throttle | Không chọn |
| Retry | Giữ cả hai và đặt ngân sách (chọn) | Phủ cả hai loại lỗi | Số lần gọi tối đa khó đoán hơn | Giữ, kiểm bằng test ngân sách |
| Concurrency | Xếp hàng (queue) | Không trả lỗi cho client | Request giữ kết nối khi quota đầy, pod trông khỏe trong khi mọi caller chờ | Không chọn |
| Concurrency | Từ chối 503 (chọn) | Phản hồi nhanh, client tự retry | Client phải xử lý 503 | Giữ |
| WAF body | Chặn cả bốn rule | Chặn sớm tấn công | Chặn event hợp lệ | Không chọn |
| WAF body | Đếm bốn rule của Common Rule Set (chọn) | Không mất event hợp lệ | Request khớp pattern vẫn vào Lambda | Đọc metric đếm sau hai tuần, rồi quyết định chặn |
| S3 | STANDARD_IA | Giá lưu trữ thấp hơn | Tính tối thiểu 128 KB mỗi object nhỏ | Không chọn |
| S3 | Intelligent-Tiering (chọn) | Không có kích thước tối thiểu | Có phí giám sát theo object | Đối chiếu bảng giá, xem rủi ro bên dưới |

## Hệ quả và rủi ro còn lại

- **Quota Athena chưa được xác nhận.** Tôi tra được quota DML của ap-southeast-1 là 100 trong tài liệu AWS. Review ghi 20. Nếu là 20, thì 10 pod × 2 = 20 sẽ chiếm hết quota và các người dùng khác (ETL, console) bị từ chối. **Next Action:** đọc giá trị trong Service Quotas của account prod trước khi deploy, và chỉnh `maxConcurrency` hoặc `maxReplicas` cho khớp.
- **WAF đếm nghĩa là payload độc hại vẫn đi tới Lambda.** Rủi ro thấp hơn với analytics vì không có chỗ nào render HTML và Lambda validate schema. Nhưng đây là một thay đổi về chính sách bảo mật. **Next Action:** bật metric đếm, xem `CountedRequests` theo rule trong hai tuần trên traffic thật, rồi quyết định có chuyển sang block không.
- **Chưa có rule SQL injection nào chặn ở edge.** Rule SQLi đã gắn ở chế độ count từ [ADR 0014](0014-prod-gaps-closed-without-deploy.md). Lambda validate schema và không ghép giá trị vào SQL, nên không có đường SQL injection vào Athena. Rủi ro còn lại là payload SQL đi vào lake như dữ liệu thường. **Next Action:** đọc metric đếm của cả hai group trong hai tuần, rồi quyết định chặn.
- **Alarm qua CMK chưa được kiểm chứng trên AWS.** Đây là hành vi theo tài liệu CloudWatch và SNS. Chỉ xác nhận khi có deploy thật và một alarm thử nghiệm đến được subscriber.
- **Phí giám sát của Intelligent-Tiering tính theo số object.** Mỗi partition trong 5 phút có thể tạo nhiều file nhỏ. Chưa đối chiếu con số phí với bảng giá hiện hành. **Next Action:** đếm object mỗi ngày trên lake, đối chiếu với bảng giá, rồi xác nhận lại lựa chọn này.
- **HPA theo CPU vẫn là tín hiệu yếu.** Giữ lại vì đã có sẵn. Tín hiệu đúng hơn là số lần `busy` hoặc số query đang chạy, cần metric tùy chỉnh. **Next Action:** thêm khi có dữ liệu về tần suất 503 busy.
- **Chưa có test end-to-end cho ngân sách thời gian.** Các test dùng fake clock để kiểm logic. Thời gian thật của Firehose và Lambda chưa đo.

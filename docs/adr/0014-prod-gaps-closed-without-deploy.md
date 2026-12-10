# ADR 0014: Bổ sung những phần còn thiếu so với prod, không deploy

- **Trạng thái:** Accepted (đề xuất của người viết code, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-10

## Bối cảnh

Người dùng không deploy lên AWS. Yêu cầu là chỉ bổ sung những gì thật sự cần để repo giống một hệ thống prod, và phải kiểm chứng được ở local bằng test hoặc synth. Ba thiếu sót lớn nhất đã nêu trước đó là: không có client SDK, không có đối soát dữ liệu, và WebACL không có rule SQL injection nào đang chạy.

## Quyết định

**1. WAF có rule SQL injection, ở chế độ count.** Thêm `AWSManagedRulesSQLiRuleSet` vào WebACL với `overrideAction: count` và priority 2. Tên group và mức 200 WCU đã đối chiếu với tài liệu AWS. `SQLi_BODY` nằm trong group này, không nằm trong Common Rule Set như ADR 0013 bản nháp đã ghi sai. Chuyển sang block chỉ làm sau khi đọc metric đếm. Chi tiết ở [ingest-stack.ts](../../infra/lib/stacks/ingest-stack.ts).

**2. Rate limit trả 429, không trả 403.** Action của `RateLimitPerIp` là block với `customResponse` mã 429. Mặc định của WAF là 403. Client SDK retry 429 nhưng bỏ mọi 4xx khác, nên nếu trả 403 thì client sẽ vứt event đúng lúc đang bị giới hạn. Ngưỡng 2000 request mỗi 5 phút mỗi IP chưa đo trên traffic mobile. Carrier-grade NAT có thể gom nhiều điện thoại sau một IP.

**3. Email nhận alarm là cấu hình tùy chọn.** `StageConfig.ingest.alarmEmail` mặc định không có. Khi có, stack tạo một SNS email subscription. Repo không tự đặt địa chỉ nào, vì một địa chỉ mặc định sẽ gửi alarm đi sai chỗ. Người nhận phải bấm link xác nhận AWS gửi, nếu không alarm vẫn không tới.

**4. Client SDK tham chiếu trong `packages/client-sdk`.** SDK làm các việc mà client thật phải làm:
- Kiểm tra event bằng chính schema trong `@mel/event-contract` và giới hạn 16 KiB theo UTF-8 (`serializedEventBytes`, cùng cách server đo) trước khi đưa vào hàng đợi. Event sai bị báo cáo và không làm hỏng batch.
- Giữ `event_id` không đổi qua mọi lần retry, để lake khử trùng được.
- Retry khi gặp 408, 429, 5xx, lỗi mạng hoặc timeout, với backoff có jitter. Nếu server gửi `Retry-After` thì chờ ít nhất bằng giá trị đó. Khi hết số lần thử, event **vẫn nằm trong hàng đợi** và được gửi ở lần flush sau. Lỗi tạm thời không được tính là mất dữ liệu.
- Gặp 413 (batch quá lớn) hoặc 422 (một event không qua validation): chia đôi batch để cô lập event lỗi. Chỉ event bị từ chối khi đứng một mình mới bị bỏ. Nếu nửa trái gặp lỗi tạm thời, nửa phải không được gửi và giữ lại trong hàng đợi. Chi phí là khoảng hai request thêm cho mỗi event lỗi, bị chặn trên bởi kích thước batch.
- Gặp 4xx khác (400, 403, 404 và tương tự): bỏ cả batch và báo cáo số event bị bỏ với lý do `rejected`. Các mã này mô tả request, không mô tả một event, nên chia đôi chỉ nhân số request. Ví dụ, nếu route sai và trả 404 cho cả batch 100 event, chia đôi sẽ tốn gần 200 request rồi vẫn bỏ hết.
- Hàng đợi có giới hạn `maxQueued` (mặc định 10 000). Khi đầy, chỉ bỏ event đang chờ cũ nhất, không bỏ event đang gửi. Nếu toàn bộ hàng đợi đang gửi thì từ chối event mới. Mỗi lần bỏ đều báo cáo `queue_full`.
- Mỗi request có timeout. Timeout được xử lý như lỗi tạm thời.
- Chỉ một lần flush chạy tại một thời điểm. Gọi `flush()` khi đang chạy sẽ nhận cùng promise, không nhận 0 sớm.
- Xóa event đã gửi theo tham chiếu object, không theo `event_id`. Một hàm sinh id trùng không thể làm xóa nhầm event.
- Callback báo cáo lỗi bị ném ra không làm hỏng hàng đợi.

Các lý do báo cáo là `invalid`, `queue_full` và `rejected`. Không còn `retries_exhausted`, vì event không bị bỏ khi hết lượt thử.

**5. Đối soát là hàm thuần `findLoss`.** Hàm so số event đã nhận với số event trong lake theo app và ngày. Chỉ báo thiếu hụt vượt 0,1%. Lake thừa số lượng do retry at-least-once không được tính là mất, vì query đã khử trùng theo [ADR 0008](0008-downstream-dedupe-and-partition-time.md). Phía gọi phải truyền `landed` là `COUNT(DISTINCT event_id)` theo app và ngày, không dùng số dòng thô. Số dòng thô gồm cả bản trùng từ retry, và bản trùng có thể bù cho event thiếu, khiến một lần mất dữ liệu hiện thành 0. Test "hides a loss behind retry duplicates" trong [reconcile.test.ts](../../packages/event-contract/test/reconcile.test.ts) chứng minh điều này. Chi tiết ở [reconcile.ts](../../packages/event-contract/src/reconcile.ts).

**6. Rà soát lần cuối trên analyst-api.**
- `StartQueryExecution` gửi `ClientRequestToken` là một UUID mới cho mỗi lần chạy. SDK retry lời gọi bị throttle với cùng body và cùng token. Tài liệu SDK xác nhận token là khóa idempotency, nên Athena trả cùng execution thay vì tạo execution thứ hai. Tài liệu không quy định độ dài token, và độ dài 36 ký tự chưa được kiểm chứng trên AWS thật.
- `ConcurrencyLimit.release()` ném `RangeError` khi không có acquire tương ứng, thay vì clamp về 0. Clamp sẽ che lỗi release kép. Khi đó đếm `active` nhỏ hơn số query đang chạy thật, và pod vượt cap mà không ai biết.

## Phương án đã cân nhắc và chưa làm

| Hạng mục | Lý do chưa làm | Next Action |
|---|---|---|
| Token theo client hoặc OIDC | ADR 0011 đã đặt trigger là khi có nhiều đội gọi. Hiện một đội. | Làm khi trigger xảy ra |
| Quét image bằng Trivy trong CI | Cần ghim action bằng SHA đã kiểm chứng. Chưa xác minh được. | Ghim SHA rồi thêm vào CI |
| Job đối soát chạy hàng ngày | Cần ingest phát số accepted theo app và ngày, và cần AWS để kiểm chứng. Hiện chỉ có hàm thuần. | Thêm metric accepted theo app, rồi viết job lập lịch |
| Hàng đợi bền vững trên thiết bị | Phụ thuộc nền tảng của app (SQLite, Core Data, và tương tự). SDK hiện chỉ giữ trong bộ nhớ. | Quyết định khi tích hợp app thật |
| Chặn SQL injection ở edge | Cần đọc metric đếm trước. Chặn sớm có thể chặn event hợp lệ. | Đọc metric hai tuần, rồi chuyển sang block |

## Hệ quả và rủi ro còn lại

- **Client SDK chưa được tích hợp vào app thật.** Test dùng `fetch` giả. Hàng đợi chỉ ở bộ nhớ, nên app bị đóng khi còn event chưa gửi thì mất các event đó. **Next Action:** tích hợp vào một app thật và quyết định lưu hàng đợi bền vững.
- **Hàng đợi giữ event lâu khi server lỗi kéo dài.** Hàng đợi trong bộ nhớ đầy tới `maxQueued`, rồi bắt đầu bỏ event chờ cũ nhất và báo cáo `queue_full`. Giới hạn 10 000 event là giá trị chọn để có mặc định, chưa đo theo lượng event thật của app. **Next Action:** đặt `maxQueued` theo số event một phiên tạo ra khi offline.
- **Đối soát chưa được nối vào đâu.** Hàm đã có test, nhưng chưa có nguồn số accepted theo app và ngày, cũng chưa có job chạy. **Next Action:** làm theo bảng trên.
- **Rule SQLi ở chế độ count** nghĩa là payload khớp vẫn đi tới Lambda. Lambda validate schema, và không có đường SQL injection từ ingest vào Athena. Rủi ro còn lại là payload SQL đi vào lake như dữ liệu thường.
- **Ngưỡng rate limit 2000 mỗi 5 phút mỗi IP chưa đo.** NAT hoặc carrier có thể gom nhiều người dùng hợp lệ sau một IP, và họ sẽ nhận 429. **Next Action:** sau khi deploy, đếm request bị 429 trong metric WAF và chỉnh ngưỡng theo số liệu.
- **Email alarm chưa có địa chỉ nào.** Khi có, người nhận phải xác nhận link của AWS trước.
- **Nhánh của `queue.ts` đạt 100% sau khi viết lại.** Các dòng 71, 101 và 156 trong ghi chú trước đây thuộc phiên bản cũ của file, không còn áp dụng.
- **Chưa kiểm chứng trên AWS**: rule SQLi, email subscription, response 429 của WAF, và độ dài `ClientRequestToken` chỉ được kiểm bằng synth, template hoặc tài liệu SDK. Chưa có deploy nào xác nhận hành vi thật.

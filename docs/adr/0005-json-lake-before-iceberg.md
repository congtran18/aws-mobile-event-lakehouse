# ADR 0005: Lake dạng JSON lines trước, chưa dùng Iceberg hay Parquet

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

Firehose ghi dữ liệu ngay khi nhận. Schema event còn đang thay đổi. Cần một lake đơn giản để kiểm chứng luồng trước, rồi mới tối ưu định dạng.

## Quyết định

- Firehose ghi JSON lines, nén GZIP, mã hóa SSE-KMS.
- Glue table dùng OpenX `org.openx.data.jsonserde.JsonSerDe` (khai báo trong `data-stack.ts`). Danh sách cột lấy từ `LAKE_COLUMNS` trong [lake.ts](../../packages/event-contract/src/lake.ts). Analyst-api khai báo cột metric bằng kiểu `LakeColumnName` lấy từ cùng nguồn, và [queries.test.ts](../../services/analyst-api/test/queries.test.ts) kiểm tra hai phía khớp nhau. (Trước đây là `events-table.ts`, đã xóa.)
- Partition là `app_id` và `dt`, dùng partition projection.
- Chưa có Iceberg, chưa có job compaction sang Parquet.

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| JSON lines (đã chọn) | Ghi thẳng từ Firehose, dễ đọc khi debug, không cần job | Athena quét nhiều byte hơn. Chưa có kiểu dữ liệu nghiêm ngặt cho `properties`. | Giữ cho giai đoạn đầu |
| Parquet qua Firehose record format conversion | Quét ít byte hơn, chi phí Athena thấp hơn | Phải có schema cố định trước. Thay đổi schema khó hơn. | Chuyển khi schema ổn định |
| Iceberg | Schema evolution, time travel, compaction | Thêm nhiều thành phần vận hành. Chưa cần ở quy mô hiện tại. | Cân nhắc sau |

## Hệ quả

- Cột `properties` khai báo là `map<string,string>`. Chưa kiểm chứng trên Athena thật rằng SerDe đọc đúng các giá trị số bị ép thành chuỗi. Đây là một trong các mục chưa kiểm chứng.
- Chi phí Athena tỷ lệ với byte quét. Partition projection giúp giảm số prefix được quét, nhưng không giảm kích thước từng file JSON.
- **Bản vá ngày 2026-12-10: Firehose phải tách record trước.** Ingest ghép nhiều dòng JSON vào một record ([ADR 0009](0009-batch-endpoint-and-record-packing.md)). Theo tài liệu AWS, record như vậy phải bật `RecordDeAggregation` (SubRecordType `JSON`), nếu không cả record thành một dòng không đọc được. Thứ tự processor là `RecordDeAggregation`, rồi `MetadataExtraction` (JQ lấy `app_id`), rồi `AppendDelimiterToRecord` để mỗi event nằm trên một dòng. `AppendDelimiterToRecord` không cần tham số: tài liệu AWS ghi rõ điều này.
- **Bản vá cùng ngày:** Glue đặt `ignore.malformed.json = true`, nên một dòng hỏng thành NULL thay vì làm lỗi cả query. Bucket lake chuyển `events/` sang Intelligent-Tiering sau 30 ngày (không dùng STANDARD_IA vì nó tính tối thiểu 128 KB cho mỗi object nhỏ mà Firehose tạo ra), và xóa `errors/` sau 30 ngày. Lake không tự xóa event.

# ADR 0012: Điều kiện chuyển Parquet/Iceberg và cách giữ liên kết giữa các stack

- **Trạng thái:** Accepted (đề xuất của người viết code, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-10

## Bối cảnh

Hai câu hỏi từ review bên ngoài:

1. Lake đang là JSON lines. Khi nào chuyển sang Parquet hoặc Iceberg?
2. `PlatformStack` đọc trực tiếp các public field của `DataStack` (bucket, key, tên workgroup). CloudFormation tạo cross-stack export, nên stack nguồn không thể đổi hoặc xóa export đang được dùng. Có nên tách bằng SSM parameter không?

Repo chưa có dữ liệu production. Mọi con số dưới đây là ngưỡng do người viết code đề xuất. Chưa đo được bằng dữ liệu thật.

## Quyết định

### Lake format

Giữ JSON lines cho đến khi có một trong các trigger sau. Khi chuyển, dùng Firehose record format conversion sang Parquet trước. Iceberg chỉ khi cần thay đổi schema thường xuyên hoặc xóa theo dòng.

| Trigger | Ngưỡng đề xuất | Cách đo |
|---|---|---|
| Chi phí quét | Byte quét trung bình của `daily_active_users` vượt 10% `bytesScannedCutoffPerQuery` trong 2 tuần liên tiếp | Metric Athena theo workgroup |
| Kích thước lake | Vượt 1 TB ở `events/` | S3 Storage Lens hoặc metric `BucketSizeBytes` |
| Schema ổn định | Không đổi cột trong 60 ngày | Lịch sử thay đổi `lake.ts` |
| Xóa theo người dùng | Có yêu cầu xóa dữ liệu từng user | Yêu cầu nghiệp vụ. Đây là trigger cho Iceberg. |

### Cross-stack reference

Giữ nguyên cross-stack reference. Lý do:

- `cdk deploy --all` deploy theo thứ tự phụ thuộc. CloudFormation từ chối một thay đổi xóa export đang được stack khác dùng. Đây là kiểm tra an toàn. Chuyển sang SSM parameter thì mất kiểm tra đó, vì SSM không có ràng buộc tương tự.
- `cdk.json` đã bật `defaultCrossStackReferences: strong`, nên CDK báo rõ khi tạo phụ thuộc mới.
- Đổi sang SSM có giá trị khi cần deploy độc lập từng stack, hoặc khi một stack nằm ở repo khác. Hiện tại cả bốn stack cùng một repo và một lần deploy.

Xem lại quyết định này khi có một trong hai điều kiện: stack `platform` cần deploy riêng với nhịp khác `data`, hoặc `data` cần được quản lý bởi một repo khác.

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| JSON lines hiện tại | Đơn giản, debug dễ, không cần job | Athena quét nhiều byte hơn | Giữ, theo dõi trigger |
| Parquet qua record format conversion | Ít byte quét hơn | Phải có schema cố định. Đổi schema khó. | Chuyển khi đạt trigger chi phí hoặc kích thước |
| Iceberg | Schema evolution, xóa theo dòng, compaction | Thêm nhiều thành phần vận hành | Chỉ khi có trigger xóa theo người dùng |
| Cross-stack reference (đã chọn) | CloudFormation chặn thay đổi gây hỏng | Buộc deploy chung thứ tự | Giữ |
| SSM parameter | Deploy độc lập từng stack | Mất kiểm tra của CloudFormation khi export đổi | Chuyển khi có điều kiện ở trên |

## Hệ quả

- Các ngưỡng là ước lượng. Trước khi chuyển format, cần đo trên dữ liệu thật và cập nhật ADR này.
- Chuyển sang Parquet đổi cả Glue table lẫn Firehose processor. Đây là thay đổi có rủi ro, cần migration có kế hoạch.
- Các số liệu cost trong ADR này chưa được đối chiếu với bảng giá AWS. Trước khi dùng để quyết định ngân sách, cần kiểm tra lại bảng giá hiện hành.

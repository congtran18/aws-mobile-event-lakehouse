# ADR 0007: cdk-nag là cổng chặn ở bước synth

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

Lỗi cấu hình bảo mật như bucket không mã hóa, IAM wildcard hay API không có validation thường chỉ lộ ra khi đã deploy. Cần chặn chúng trước khi có tài nguyên thật.

## Quyết định

- cdk-nag v3 chạy như validation plugin qua `cdk.Validations.of(app).addPlugins(...)` với rule pack `AwsSolutions`.
- Finding không có acknowledgement làm `app.synth()` throw.
- Mỗi acknowledgement phải có `id` và `reason`, viết ngay tại construct liên quan.
- [compliance.test.ts](../../infra/test/compliance.test.ts) synth toàn bộ sandbox. Test fail thì CI fail.

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| Không có kiểm tra tĩnh | Không tốn thời gian | Lỗi lộ ra khi deploy hoặc không bao giờ lộ | Không chọn |
| Checkov hoặc tfsec trên template | Độc lập với CDK | Đọc CloudFormation sau synth, khó map về construct | Không chọn |
| cdk-nag trong synth (đã chọn) | Chạy đúng lúc synth, acknowledgement nằm cạnh code | Synth chậm hơn vài giây | Giữ |

## Hệ quả

- Acknowledgement là chỗ cần đọc kỹ. Mỗi cái là một quyết định bảo mật có lý do viết ra. Ví dụ: managed policy của AWS cho EKS, IAM wildcard của X-Ray, API công khai cho ingest.
- Test gate cần timeout dài hơn mặc định. Synth đầy đủ mất vài giây và có thể vượt 5 giây khi chạy song song. Đã đặt 60 giây trong test.
- Gate không thay thế review. Nó chỉ bắt được lỗi mà rule pack biết.

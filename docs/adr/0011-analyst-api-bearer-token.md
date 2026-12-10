# ADR 0011: Xác thực analyst-api bằng bearer token từ Kubernetes Secret

- **Trạng thái:** Accepted (đề xuất của người viết code, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-10

## Bối cảnh

analyst-api là Service `ClusterIP`, không có ingress. NetworkPolicy chỉ cho phép CIDR của VPC đi vào. Vì vậy mọi pod trong VPC đều đọc được mọi app qua API. Pod Identity cấp credential AWS cho chính analyst-api, không kiểm tra ai gọi nó. Phiên bản đầu không có xác thực, và đó là lỗ hổng được ghi nhận trong review.

## Quyết định

1. Mọi route metric yêu cầu `Authorization: Bearer <token>`. `/healthz` và `/readyz` không yêu cầu, vì kubelet gọi chúng và không có credential.
2. Token là biến môi trường `ANALYST_API_TOKEN`, lấy từ Kubernetes Secret qua `secretKeyRef`. Token không nằm trong values, không nằm trong git.
3. `loadConfig` yêu cầu token dài ít nhất 32 ký tự. Thiếu hoặc quá ngắn thì pod không khởi động, và thông báo lỗi chỉ nêu tên biến, không in giá trị.
4. So sánh bằng SHA-256 digest và `timingSafeEqual`. Hai digest luôn dài 32 byte, nên thời gian so sánh không lộ độ dài token.
5. Fail closed: mọi route không phải probe đều cần token, kể cả đường dẫn không tồn tại. Phản hồi 401 kèm `www-authenticate: Bearer`, không echo token.

Runbook tạo và xoay token: [analyst-api-token.md](../runbooks/analyst-api-token.md).

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| A. Không xác thực, chỉ NetworkPolicy (trạng thái trước đó) | Không cần secret | Mọi pod trong VPC đọc được mọi app | Loại |
| B. Bearer token dùng chung (đã chọn) | Đơn giản, không phụ thuộc ALB controller, test được trong repo | Một secret cho mọi client. Xoay cần restart pod. Không có phân quyền theo app. | Chấp nhận cho giai đoạn một đội gọi |
| C. OIDC hoặc Cognito qua ALB | Có danh tính từng người, hết hạn tự động | Cần AWS Load Balancer Controller, mà repo chưa cài. Thêm nhiều thành phần. | Xem xét khi có ingress nội bộ |
| D. SigV4 (IAM) | Không có secret tĩnh, có danh tính từng role | Client phải có role AWS. Hợp với service AWS, không hợp với nhiều client nội bộ. | Xem xét nếu client là service AWS |

## Hệ quả

- **Không có phân quyền theo app.** Ai có token đều đọc được mọi `app_id`. Đây là giới hạn đã biết và được ghi trong [architecture.md](../architecture.md), mục ranh giới bảo mật.
- **Xoay token cần restart.** Biến môi trường chỉ đọc khi khởi động. Runbook mô tả rollout restart.
- **Token trong biến môi trường.** Ai có quyền `exec` vào pod hoặc đọc Secret trong namespace `analytics` đều lấy được token. Kiểm soát bằng RBAC của cluster, chưa được kiểm chứng trên cluster thật.
- **Secret không do repo tạo.** Pod không chạy nếu Secret chưa có. Đây là chủ đích, vì token không được commit.
- **Kiểm chứng.** Test trong `app.test.ts` và `config.test.ts` xác nhận logic. Chưa kiểm chứng trên cluster, vì repo không deploy.

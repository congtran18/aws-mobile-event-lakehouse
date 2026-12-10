# ADR 0004: EKS Pod Identity thay vì IRSA

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

analyst-api cần đọc Athena, Glue và S3 lake. Pod cần credential AWS mà không mang secret trong image hay ConfigMap.

## Quyết định

Dùng EKS Pod Identity:

- Addon `eks-pod-identity-agent` được cài trong cluster.
- Một `CfnPodIdentityAssociation` nối namespace `analytics`, service account `analyst-api` với role analyst.
- Trust policy của role cho phép `pods.eks.amazonaws.com` thực hiện `sts:AssumeRole` và `sts:TagSession`. Đã đối chiếu với tài liệu AWS trong phiên làm việc trước.

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| IRSA (OIDC provider) | Hệ sinh thái lâu đời, nhiều tài liệu | Phải quản lý OIDC provider cho cluster. Trust policy gắn với issuer URL. | Không chọn cho repo mới |
| Pod Identity (đã chọn) | Trust policy đơn giản, không gắn với OIDC URL, đổi cluster ít việc hơn | Cần addon agent. Phiên bản Kubernetes phải hỗ trợ. | Giữ |
| Access key trong Secret | Dễ làm | Vi phạm nguyên tắc không có credential dài hạn | Không bao giờ |

## Hệ quả

- Chart tắt automount service account token (`automountServiceAccountToken: false`). Đây là hardening độc lập với việc chọn Pod Identity: pod không cần gọi Kubernetes API.
- Chưa kiểm chứng trên cluster thật: association có được tạo và credential có được cấp đúng không. Đây là một trong các mục chưa kiểm chứng trong [README](../../README.md#trạng-thái-kiểm-chứng).

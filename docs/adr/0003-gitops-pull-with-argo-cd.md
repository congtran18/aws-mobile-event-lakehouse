# ADR 0003: GitOps kiểu pull với Argo CD

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

Cần một cách đưa thay đổi Helm lên cluster mà không có pipeline nào giữ kubeconfig. Cần biết chính xác cluster đang chạy commit nào, và rollback phải là một thao tác git.

## Quyết định

- Argo CD chạy trong cluster, được cài bởi CDK (chart `argo-cd` 10.20.6, pin version).
- Một root Application trỏ tới `deploy/envs/<stage>`. Root quản lý các Application con: Kyverno, policies, analyst-api.
- Sandbox và dev tự sync. Prod sync thủ công.
- Chart analyst-api và values nằm trong cùng repo. Dùng multi-source với `$values`.

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| `helm upgrade` từ CI (push) | Đơn giản, dễ hiểu | CI cần quyền vào cluster. Không có trạng thái mong muốn được lưu lại. | Không chọn |
| Argo CD pull (đã chọn) | Cluster tự kéo từ git. Trạng thái mong muốn nằm trong git. | Thêm một controller để vận hành | Giữ |
| Flux | Tương đương Argo về mặt GitOps | Ít UI hơn cho việc review diff | Không chọn |

## Hệ quả

- Rollback là `git revert` rồi sync. Xem [runbook Argo rollback](../runbooks/argo-rollback.md).
- Root Application có `prune: false`. Xóa file Application khỏi git không làm xóa workload đang chạy. Đây là lựa chọn an toàn có chủ đích.
- Prod sync thủ công nghĩa là có thể lệch nhau giữa git và cluster cho đến khi có người bấm sync. Cần theo dõi trạng thái OutOfSync.

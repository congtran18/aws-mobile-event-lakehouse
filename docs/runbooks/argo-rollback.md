# Runbook: rollback analyst-api qua Argo CD

> **Trạng thái:** Quy trình dự kiến. Chưa diễn tập trên cluster thật. Repo chưa được deploy.

## Nguyên tắc

Rollback bằng `git revert`, không sửa trực tiếp trong cluster. Lý do:

- Dev và sandbox bật `selfHeal: true`. Mọi chỉnh sửa tay bằng `kubectl` sẽ bị Argo CD ghi đè về trạng thái trong git.
- Git luôn phản ánh trạng thái đang chạy. Lần sau không ai bị bất ngờ khi sync.
- `argocd app rollback` đưa cluster về một revision trong lịch sử, nhưng git vẫn giữ commit lỗi. Với auto-sync bật, thao tác này có thể bị từ chối hoặc bị đảo lại. Chưa kiểm chứng hành vi này trong phiên này, nên không dùng làm đường chính.

## Điều kiện tiên quyết

Argo CD đọc manifest từ git remote. Repo này nằm tại `https://github.com/congtran18/aws-mobile-event-lakehouse` (private). URL được khai báo trong `infra/lib/config.ts` (`GITOPS_REPO_URL`) và trong các file `deploy/envs/*/*.application.yaml`. Nếu repo là private, Argo CD cần một credential đọc repo (deploy key hoặc GitHub App) được khai báo trong cluster. Repo này chưa cấu hình credential đó, nên Argo CD chưa đọc được repo cho tới khi làm bước này.

## Các bước

1. **Tìm commit gây lỗi.**

   ```bash
   git log --oneline -- deploy/envs/<stage>/analyst-api.values.yaml charts/analyst-api
   ```

2. **Revert commit đó.** Không dùng `git reset` và không force push.

   ```bash
   git revert <sha>
   git push
   ```

3. **Đưa về trạng thái đúng theo môi trường.**
   - **Sandbox và dev:** Argo CD tự sync sau khi có commit mới. Theo dõi trong UI hoặc:

     ```bash
     argocd app get analyst-api-<stage>
     ```

   - **Prod:** sync thủ công. Mở Argo CD UI, xem diff giữa revision đã revert và cluster, rồi bấm Sync.

4. **Xác nhận.**

   ```bash
   kubectl -n analytics rollout status deploy/analyst-api
   kubectl -n analytics get pods -l app.kubernetes.io/name=analyst-api
   ```

   Gọi `/readyz` qua port-forward hoặc từ pod có NetworkPolicy cho phép. Kỳ vọng: 200.

## Lưu ý theo cấu hình hiện tại

- **Tên Application** theo môi trường: `analyst-api-<stage>`, `kyverno-<stage>`, `policies-<stage>`. Ví dụ: `argocd app get analyst-api-sandbox`.
- **Root Application** chỉ đọc file khớp `*.application.yaml` (xem [ADR 0010](../adr/0010-gitops-appprojects-and-root-scope.md)). Đổi `analyst-api.values.yaml` không tạo Application mới. Values được Application đọc qua `$values` của chính nó.
- **Kyverno và policy** nằm trong AppProject `cluster-addons`, có quyền cluster-scoped. Rollback chúng bằng revert commit trên `kyverno.application.yaml` hoặc `policies.application.yaml`.
- **Sandbox và dev** bật `selfHeal` cho `policies-<stage>`, nên sửa `ClusterPolicy` bằng `kubectl` sẽ bị ghi đè. **Prod** không tự sync Kyverno và policy. Commit revert chỉ có tác dụng sau khi có người bấm Sync.
- **Root Application** có `prune: false`. Xóa một file Application khỏi git không làm xóa workload đang chạy. Nếu cần gỡ hẳn, phải xóa thủ công và có kế hoạch.
- **Prod analyst-api** không tự sync. Commit revert không có tác dụng cho đến khi có người bấm Sync.
- **Image tag:** rollback chart không đổi image nếu commit lỗi chỉ đổi image. Revert đúng commit đã đổi `image.tag` trong values của môi trường đó.

## Tiêu chí dừng

- Pod đang chạy đúng image tag đã kỳ vọng.
- `rollout status` báo thành công.
- Argo CD hiển thị `Synced` và `Healthy`.

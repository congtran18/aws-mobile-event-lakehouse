# ADR 0010: Hai AppProject trong Argo CD và phạm vi của root Application

- **Trạng thái:** Accepted (2026-12-09). Đã áp dụng trong code. Chưa kiểm chứng trên cluster thật.
- **Ngày:** 2026-12-09

## Bối cảnh

Kyverno cần CRD cluster-scoped (`ClusterPolicy`) và namespace `kyverno`. Analyst-api chỉ cần namespace `analytics`. Nếu gộp cả hai vào một AppProject, muốn cài Kyverno thì phải cấp quyền cluster-scoped cho mọi Application trong project đó, kể cả analyst-api. Điều này trái với nguyên tắc tối thiểu quyền.

Root Application cũng không được đọc `analyst-api.values.yaml` như một manifest. Nếu không giới hạn `directory.include`, Argo CD sẽ cố parse file values.

## Quyết định

1. **Project `platform`** (cho analyst-api):
   - `sourceRepos`: chỉ repo GitOps.
   - `destinations`: namespace `analytics` và `argocd`.
   - Không có `clusterResourceWhitelist`. Analyst-api không tạo được tài nguyên cluster-scoped.
2. **Project `cluster-addons`** (cho Kyverno và policy):
   - `sourceRepos`: repo GitOps và repo Helm của Kyverno.
   - `destinations`: namespace `kyverno`.
   - `clusterResourceWhitelist`: `*/*`. Đây là quyền rộng, nên chỉ Application của Kyverno và policy được dùng project này.
3. **Root Application** đọc `deploy/envs/<stage>` với `directory.include: '*.application.yaml'`. Thứ tự: Kyverno ở sync-wave 0, policy ở wave 1.
4. **`CreateNamespace=true`** trên Application của Kyverno, để namespace tồn tại trước khi cài chart.
5. **`prune: false` ở root**, `selfHeal: true`. Xóa file Application khỏi git không tự xóa workload đang chạy.

Code: [gitops.ts](../../infra/lib/gitops.ts), [platform-stack.ts](../../infra/lib/stacks/platform-stack.ts). Test: [gitops-projects.test.ts](../../infra/test/gitops-projects.test.ts), [gitops-consistency.test.ts](../../infra/test/gitops-consistency.test.ts).

## Các phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| Một AppProject với quyền rộng | Ít object | Analyst-api có quyền cluster-scoped. Vi phạm tối thiểu quyền. | Không chọn |
| Hai AppProject (đã chọn) | Quyền rộng chỉ nằm ở addons | Thêm một object để review | Giữ |
| Argo CD instance riêng cho addons | Cô lập hoàn toàn | Thêm một control plane để vận hành | Cân nhắc khi số addon tăng |

## Hệ quả

- `cluster-addons` có quyền `*/*`. Mọi thay đổi trong `kyverno.application.yaml` và `policies.application.yaml` cần review kỹ. Chỉ thêm repo vào `sourceRepos` của project này khi thật sự cần.
- Với `prune: false` ở root, file Application bị xóa sẽ để lại Application mồ côi trong cluster. Phải xóa thủ công. Xem [runbook rollback](../runbooks/argo-rollback.md).
- `gitops-projects.test.ts` kiểm tra cấu hình AppProject và root Application được synth đúng. `gitops-consistency.test.ts` kiểm tra YAML trong `deploy/envs` khớp với config CDK (repo URL, path, chính sách sync). Không test nào kiểm tra Argo CD thật có áp dụng đúng quyền hay không.

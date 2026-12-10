# ADR 0001: Kiến trúc lai, serverless cho ingest, EKS cho query API

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

Ingest là luồng ghi nhiều, cần co giãn theo lưu lượng app và gần như không có trạng thái. Query API là service dài hạn, cần kiểm soát rollout, probe, HPA, NetworkPolicy. Đặt cả hai lên một loại compute sẽ ép một trong hai bên phải chấp nhận phần vận hành không cần thiết.

## Quyết định

- Ingest: API Gateway REST, WAF, Lambda arm64, Firehose, S3 lake. Không có server để patch.
- Query: analyst-api trên EKS, Helm chart, Argo CD.
- Hai phần nối với nhau qua S3 và Glue catalog. Không có kết nối đồng bộ giữa Lambda và pod.

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| Toàn bộ trên EKS | Một loại compute, một cách deploy | Ingest phải tự scale, tự vận hành Kafka hoặc consumer | Không chọn |
| Toàn bộ serverless | Ít vận hành nhất | Query API dài hạn khó kiểm soát rollout và probe | Không chọn |
| Lai (đã chọn) | Mỗi phần dùng đúng công cụ | Hai mô hình deploy, cần hiểu cả hai | Giữ, nếu người dùng xác nhận |

## Hệ quả

- Repo có cả CDK stack serverless lẫn Helm chart. Người đọc cần đọc `infra/` và `charts/` cùng lúc.
- Bất kỳ thay đổi schema event nào phải đi qua `event-contract`, vì cả hai phía đều phụ thuộc vào nó.

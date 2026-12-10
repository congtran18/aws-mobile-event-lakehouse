# Runbook: analyst-api trả 503 busy, 502 hoặc 504

> **Trạng thái:** Quy trình dự kiến. Chưa chạy trên cluster, vì repo không được deploy. Các lệnh `kubectl` và tên metric cần kiểm chứng trên cluster thật trước khi dùng.

## Hiểu trước: mỗi status nghĩa là gì

| Status | Nguồn | Ý nghĩa | Việc cần làm |
|---|---|---|---|
| 503 `busy`, `retry-after: 1` | `ConcurrencyLimit` trong pod | Pod đã chạy đủ `ATHENA_MAX_CONCURRENCY` query. Request bị từ chối ngay, không vào Athena | Xem tần suất. Nếu kéo dài, tăng replica hoặc concurrency (xem bước 3) |
| 504 `query_timeout` | `AthenaQueryRunner` | Query chạy quá `ATHENA_TIMEOUT_MS` (30 s). Runner đã gọi `StopQueryExecution` | Xem query đó có chậm vì dữ liệu lớn hay vì Athena |
| 502 `query_failed` | `AthenaQueryRunner` | Athena báo `FAILED` hoặc `CANCELLED`, hoặc một API call bị lỗi hay bị abort sau 5 s | Đọc log để biết state hoặc tên lỗi SDK. Log không chứa SQL |

Trong log có dòng `athena query may still run after its timeout` nghĩa là `StopQueryExecution` đã lỗi. Query có thể vẫn đang chạy và quét dữ liệu. Đây là trường hợp cần xử lý ngay.

## 1. Xác định có phải quá tải không

Nhánh 503 `busy` không ghi log riêng, để tránh một dòng log cho mỗi request bị từ chối khi đang quá tải. Đếm bằng access log của Fastify (trường `res.statusCode` bằng 503), hoặc bằng metric của load balancer khi đã có. Một vài lần rải rác là bình thường, vì mỗi query mất vài giây và có thể trùng nhau. Tỷ lệ cao kéo dài là quá tải thật.

Kiểm tra số pod và giới hạn hiện tại:

```bash
kubectl -n analytics get deploy analyst-api
kubectl -n analytics get hpa analyst-api
kubectl -n analytics get deploy analyst-api -o jsonpath='{.spec.template.spec.containers[0].env}'
```

## 2. Kiểm tra quota Athena trước khi tăng bất cứ thứ gì

Tổng query đồng thời từ service là `số pod × ATHENA_MAX_CONCURRENCY`. Quota DML của account dùng chung với ETL và người dùng console. Nếu quota đã chạm trần, tăng pod chỉ làm tăng số `FAILED`, không giúp gì.

Xem quota trong Service Quotas của ap-southeast-1 (mục Athena, DML query). Đối chiếu với con số trong [ADR 0013](../adr/0013-time-budgets-concurrency-waf-and-alarm-key.md).

## 3. Điều chỉnh có kiểm soát

Chỉ thay đổi trong `deploy/envs/<stage>/analyst-api.values.yaml`, rồi để Argo CD áp dụng qua PR. Không sửa trực tiếp trên cluster.

- Tăng `config.maxConcurrency` nếu quota còn đủ chỗ và Athena không báo `FAILED` do thiếu tài nguyên.
- Tăng `autoscaling.maxReplicas` chỉ sau khi đã tính `maxReplicas × maxConcurrency` không vượt quota.
- Không tăng cả hai cùng lúc, để biết thay đổi nào có tác dụng.

## 4. Khi có dòng "may still run after its timeout"

1. Lấy query id từ log (trường `queryExecutionId`).
2. Trong console Athena, mở lịch sử query và kiểm tra trạng thái của query đó.
3. Nếu còn `RUNNING`, dừng bằng console hoặc `aws athena stop-query-execution --query-execution-id <id>`.
4. Ghi lại số lần xảy ra. Nếu lặp lại, nguyên nhân thường là Athena control plane chậm, và cần xem xét kết hợp với ngân sách 5 s của từng call.

## Sau khi xử lý

- Ghi nguyên nhân và con số 503, 502, 504 trong khoảng thời gian đó vào ticket.
- Nếu nguyên nhân là quota, cập nhật [README](../../README.md) mục quota Athena đã được xác nhận hay chưa.
- Nếu là lần đầu xảy ra, kiểm tra có cần thêm metric tùy chỉnh cho số 503 `busy` không ([ADR 0013](../adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) đã ghi đây là việc cần làm).

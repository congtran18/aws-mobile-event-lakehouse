# Runbook: tạo và xoay bearer token của analyst-api

> **Trạng thái:** Quy trình dự kiến. Chưa chạy trên cluster, vì repo không được deploy. Các lệnh `kubectl` cần kiểm chứng trên cluster thật trước khi dùng.

## Vì sao có runbook này

analyst-api từ chối mọi request metric không có `Authorization: Bearer <token>` đúng ([ADR 0011](../adr/0011-analyst-api-bearer-token.md)). Token nằm trong một Kubernetes Secret do con người tạo, không nằm trong git và không nằm trong values của Helm. Pod không chạy nếu thiếu Secret hoặc thiếu key.

## Tạo token lần đầu

Chạy trong namespace `analytics`. Không ghi token vào file, không dán vào chat hay ticket.

```bash
kubectl -n analytics create secret generic analyst-api-token \
  --from-literal=token="$(openssl rand -hex 32)"
```

`openssl rand -hex 32` cho 64 ký tự, vượt ngưỡng 32 ký tự của `loadConfig`.

Sau đó deploy chart. Pod đọc token khi khởi động qua `secretKeyRef`.

## Xoay token

1. Tạo token mới và ghi đè Secret. Các pod đang chạy vẫn giữ token cũ đến khi khởi động lại.
2. Khởi động lại rollout, và chờ nó xong:

   ```bash
   kubectl -n analytics rollout restart deployment/analyst-api
   kubectl -n analytics rollout status deployment/analyst-api
   ```

3. Cập nhật client để dùng token mới. Trong khoảng giữa bước 2 và 3, client cũ nhận 401.

Với xoay có cửa sổ chuyển tiếp, cần hai Secret và hai deployment, hoặc một cơ chế accept-both. Repo này chưa làm vậy, vì chỉ có một đội gọi.

## Khi xảy ra sự cố

| Triệu chứng | Nguyên nhân | Việc làm |
|---|---|---|
| Pod ở `CreateContainerConfigError` | Secret hoặc key không tồn tại | Tạo Secret đúng tên và key (xem `charts/analyst-api/values.yaml`, mục `auth`) |
| Pod `CrashLoopBackOff`, log `invalid configuration: ANALYST_API_TOKEN` | Token ngắn hơn 32 ký tự hoặc rỗng | Ghi lại token 64 ký tự bằng lệnh ở trên |
| Client nhận 401 sau khi xoay | Client còn token cũ | Cập nhật client, không đổi phía server |

## Không làm

- Không đặt token vào `deploy/envs/*/analyst-api.values.yaml`. Chart không có chỗ đó, và git sẽ giữ lịch sử.
- Không bỏ kiểm tra token để "thông" traffic. Kiểm tra fail closed là có chủ đích.
- Không log token. Chuỗi bị từ chối cũng không được phản hồi lại.

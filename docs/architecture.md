# Kiến trúc

Tài liệu này mô tả kiến trúc **đã được viết trong code**. Mọi chỗ chưa kiểm chứng trên AWS được đánh dấu rõ. Lý do của từng quyết định nằm trong [docs/adr/](adr/).

## 1. Luồng dữ liệu

```mermaid
flowchart LR
  app[Mobile app] -->|POST /v1/events<br/>POST /v1/events/batch| apigw[API Gateway REST]
  apigw --> waf[WAFv2: managed rules + rate limit per IP]
  waf --> lambda[Lambda ingest<br/>arm64, Node 26]
  lambda -->|PutRecordBatch| fh[Firehose<br/>tách record, partition theo app_id]
  fh -->|events/app_id=…/dt=…/| s3[(S3 lake<br/>JSON lines, SSE-KMS)]
  fh -.->|lỗi giao hàng| errs[(S3 errors/)]
  s3 --- glue[Glue catalog<br/>partition projection]
  analyst[analyst-api<br/>Fastify trên EKS] -->|StartQueryExecution| athena[Athena workgroup<br/>bytes-scanned cutoff]
  athena --> glue
  athena --> s3
  athena -->|kết quả| results[(S3 results<br/>SSE-KMS)]
  analyst -->|GET /v1/apps/:id/metrics/:metric| client[Client nội bộ]
```

Hai nhánh tách biệt:

- **Ingest (serverless):** không có server để vận hành. Lambda validate, enrich, đóng gói rồi gọi `PutRecordBatch`, kể cả với một event. Firehose tách record nhiều dòng JSON trước khi partition. Không ghi trực tiếp vào S3.
- **Query (EKS):** API dài hạn. Mọi truy vấn đi qua danh mục metric trong [queries.ts](../services/analyst-api/src/queries.ts). Client không gửi SQL.

## 2. Thành phần

| Thành phần | Vai trò | Code |
|---|---|---|
| Event contract | Schema Zod chung. `strictObject`, `schema_version` là literal `1`, giới hạn 16 KiB và 50 property. Batch tối đa 100 event. | [event.ts](../packages/event-contract/src/event.ts) |
| Lake schema | Danh sách cột và partition của bảng lake. Glue và analyst-api cùng đọc từ đây. | [lake.ts](../packages/event-contract/src/lake.ts) |
| Ingest handler | Route `POST /v1/events` (một event) và `POST /v1/events/batch` (tối đa 100 event). Validate, thêm `received_at` và `ingest_version` ở server, map lỗi sang HTTP. | [handler.ts](../services/ingest/src/handler.ts) |
| Đóng gói record | Ghép JSON lines vào record tối đa 900 KiB (dưới giới hạn 1000 KiB). Chia nhóm cho `PutRecordBatch`: tối đa 500 record và 4 MiB mỗi lần gọi. | [records.ts](../services/ingest/src/records.ts), [limits.ts](../services/ingest/src/limits.ts) |
| Sink | Interface `EventSink`, implementation Firehose. Chỉ gửi lại record bị từ chối, tối đa 3 lần, pause nhân đôi từ 100 ms. Hết lượt thì ném `SinkWriteError`. | [sink.ts](../services/ingest/src/sink.ts) |
| Firehose | Xử lý theo thứ tự: `RecordDeAggregation` (JSON), `MetadataExtraction` (JQ lấy `app_id`), `AppendDelimiterToRecord`. Dynamic partitioning theo `app_id`, prefix theo `dt`, SSE-KMS, GZIP. Thiếu bước tách record thì dữ liệu ghi xuống hỏng. | [data-stack.ts](../infra/lib/stacks/data-stack.ts) |
| Glue table | Partition projection: `app_id` được inject, `dt` là date. Không cần crawler. Dòng JSON hỏng thành NULL (`ignore.malformed.json`), không làm hỏng query. Cột lấy từ `LAKE_COLUMNS`. | [data-stack.ts](../infra/lib/stacks/data-stack.ts), [lake.ts](../packages/event-contract/src/lake.ts) |
| Metric catalog | Hai metric, mỗi metric có `LIMIT` cứng và chỉ nhận giá trị qua tham số bind. `event_counts` dùng `COUNT(DISTINCT event_id)`. | [queries.ts](../services/analyst-api/src/queries.ts) |
| Athena runner | Start, poll với backoff nhân đôi từ 250 ms, trần 2 s. `StopQueryExecution` khi hết deadline. Tham số được bọc thành SQL literal (dấu nháy đơn, `'` thành `''`), vì Athena thay `?` bằng biểu thức SQL. Lỗi SDK được bọc thành lỗi có tên, không kèm SQL. Nếu `StopQueryExecution` lỗi, báo qua `onStopFailure` thay vì nuốt. | [athena.ts](../services/analyst-api/src/athena.ts) |
| Client SDK (tham chiếu) | Kiểm tra event bằng contract và giới hạn 16 KiB, hàng đợi có giới hạn, `event_id` giữ nguyên qua retry. Retry 408, 429, 5xx, lỗi mạng và timeout với backoff có jitter, tôn trọng `Retry-After`. Hết lượt retry thì event giữ lại trong hàng đợi. Gặp 413 hoặc 422 thì chia đôi batch để cô lập event lỗi, chỉ bỏ event bị từ chối đứng một mình. Các 4xx khác bỏ cả batch và báo cáo. Hàng đợi chỉ ở bộ nhớ. | [client-sdk](../packages/client-sdk/src/queue.ts) |
| Đối soát | `findLoss` so số accepted với số trong lake theo app và ngày. Chỉ báo thiếu hụt vượt 0,1%. Lake thừa do retry không tính là mất. Phía gọi phải truyền `landed` là `COUNT(DISTINCT event_id)`. Chưa có job lập lịch. | [reconcile.ts](../packages/event-contract/src/reconcile.ts) |
| analyst-api | Fastify. `/healthz`, `/readyz` không cần token. Route metric yêu cầu `Authorization: Bearer`, fail closed ([ADR 0011](adr/0011-analyst-api-bearer-token.md)). Cột đếm trả về số nguyên, ô không hợp lệ thành `null`. Vượt `ATHENA_MAX_CONCURRENCY` (mặc định 2 mỗi pod) thì trả 503 `busy` với `retry-after: 1`, không xếp hàng ([ADR 0013](adr/0013-time-budgets-concurrency-waf-and-alarm-key.md)). Lỗi map: 400 tham số sai, 404 metric lạ, 500 lỗi không lường trước, 502 Athena lỗi, 504 timeout. | [app.ts](../services/analyst-api/src/app.ts) |
| EKS platform | Cluster private endpoint, Kubernetes 1.36, nodegroup hệ thống, Pod Identity. | [platform-stack.ts](../infra/lib/stacks/platform-stack.ts) |
| Helm chart | Deployment hardening, HPA, PDB, NetworkPolicy, Service. Ingress tắt mặc định. Grace period 60 s. Token lấy từ Secret qua `secretKeyRef`. NetworkPolicy cho egress DNS, HTTPS tới AWS trừ IMDS, và Pod Identity agent ở `169.254.170.23:80`. | [charts/analyst-api](../charts/analyst-api/) |
| Argo CD | Pull-based GitOps. Root Application trỏ tới `deploy/envs/<stage>`. Hai AppProject: `platform` cho analyst-api, `cluster-addons` cho Kyverno. | [deploy/envs](../deploy/envs/), [gitops.ts](../infra/lib/gitops.ts) |
| Kyverno | Policy ở chế độ `Audit`: tag không phải `latest`, có requests và limits, chỉ dùng registry ECR. Áp dụng cho `initContainers`, và `ephemeralContainers` khi kiểm tra image. | [policies/kyverno](../policies/kyverno/) |
| Cảnh báo | Bốn alarm CloudWatch: Lambda `Errors`, Lambda `Throttles`, API `5XXError`, Firehose `DeliveryToS3.Success`. Gửi tới SNS topic mã hóa bằng CMK riêng (`IngestAlarmKey`), chỉ CloudWatch trong account này được publish. Có subscriber email nếu stage cấu hình `alarmEmail` (mặc định không có). Xem [ADR 0013](adr/0013-time-budgets-concurrency-waf-and-alarm-key.md). | [ingest-stack.ts](../infra/lib/stacks/ingest-stack.ts) |

## 3. Ranh giới bảo mật

| Ranh giới | Kiểm soát | Kiểm chứng |
|---|---|---|
| Internet → API | WAF managed rules (bốn rule body chỉ đếm: `SizeRestrictions_BODY` vì batch 100 event vượt 8 KB, cùng `CrossSiteScripting_BODY`, `GenericLFI_BODY`, `GenericRFI_BODY`; rule SQLi `AWSManagedRulesSQLiRuleSet` gắn ở chế độ count, xem ADR 0014), rate limit theo IP trả 429 thay vì 403 mặc định, throttling API Gateway, request validator | Có test cấu hình CDK |
| Lambda → Firehose | Role chỉ có `firehose:PutRecordBatch` | Có test IAM |
| Firehose → S3 | Role chỉ ghi prefix `events/*` và `errors/*`, TLS bắt buộc qua bucket policy | Có test IAM |
| Athena → lake | Workgroup bắt buộc, cutoff theo bytes scanned, kết quả mã hóa SSE-KMS | Có test cấu hình |
| Pod → AWS | Pod Identity, role analyst chỉ đọc prefix event và ghi results | Test trust policy. Chưa kiểm chứng trên cluster thật. Chưa xác nhận `automountServiceAccountToken: false` không làm mất token của Pod Identity. |
| Client → analyst-api | Bearer token từ Kubernetes Secret, so sánh hằng thời gian, fail closed. Không có phân quyền theo app: mọi client có token đọc được mọi app. | Có test trong `app.test.ts`. Chưa kiểm chứng trên cluster. |
| Pod → pod | NetworkPolicy, chỉ cho CIDR được phép. Helm fail nếu danh sách rỗng. | `helm unittest` chưa chạy |
| Pod spec | PSA `restricted`, non-root UID 10001, read-only rootfs, drop ALL, không mount SA token | Chart chưa render được qua helm binary |
| Cổng deploy | cdk-nag `AwsSolutions` là validation plugin. Finding không có acknowledgement làm `cdk synth` fail. | Đã chạy, exit 0. Synth sandbox không cần credential, đã kiểm chứng với config file trỏ về `/dev/null`. |

## 4. Luồng GitOps

```mermaid
flowchart TD
  cdk[CDK synth/deploy<br/>mel-&lt;stage&gt;-platform] --> argo[Argo CD trong cluster]
  argo --> root[Root Application<br/>path: deploy/envs/&lt;stage&gt;<br/>include: *.application.yaml<br/>prune: false]
  root --> kyv[kyverno-&lt;stage&gt;<br/>project cluster-addons<br/>sync-wave 0]
  root --> pol[policies-&lt;stage&gt;<br/>project cluster-addons<br/>sync-wave 1]
  root --> api[analyst-api-&lt;stage&gt;<br/>project platform<br/>multi-source: chart + $values]
  api --> chart[charts/analyst-api]
  api --> vals[deploy/envs/&lt;stage&gt;/analyst-api.values.yaml]
```

- **Sandbox và dev:** Application tự sync, có `prune` và `selfHeal`.
- **Prod:** `analyst-api`, Kyverno và policy đều sync thủ công. Người review diff trong Argo CD UI rồi mới bấm sync.
- **Root Application:** `automated` với `prune: false`. Nghĩa là thêm hoặc sửa file Application sẽ tự áp dụng, nhưng xóa file không làm xóa Application đang chạy. Chỉ đọc file khớp `*.application.yaml`, nên values file không bị coi là manifest.
- **Hai AppProject:** `platform` chỉ có namespace `analytics` và `argocd`, không có quyền cluster-scoped. `cluster-addons` có quyền `*/*` và chỉ dành cho Kyverno và policy. Chi tiết trong [ADR 0010](adr/0010-gitops-appprojects-and-root-scope.md).
- **Thứ tự:** Kyverno (wave 0) cài trước, policy (wave 1) sau, vì CRD của Kyverno phải có trước khi áp dụng ClusterPolicy. Kyverno có `CreateNamespace=true` để tự tạo namespace `kyverno`.

## 5. Failure mode

| Tình huống | Hành vi | Ở đâu |
|---|---|---|
| Event sai schema | 422, trả field path và code, không trả giá trị gây lỗi. Với batch, cả batch bị từ chối và path có dạng `events.<i>.<field>`. | handler |
| Body quá lớn | 413 | handler |
| Firehose throttle hoặc lỗi | 503 với `retry-after: 5`. Sink gửi lại record bị từ chối tối đa 3 lần. Ngân sách 10 s cho cả lần ghi: hết ngân sách thì dừng sớm, để Lambda không chạm giới hạn 15 s. Nếu vẫn lỗi, cả batch chưa được xác nhận và retry của client có thể tạo trùng. | handler, sink |
| Firehose không giao được record | Ghi vào `errors/` trên S3, không mất im lặng | data-stack |
| Lambda thiếu `FIREHOSE_STREAM_NAME` | Fail ngay khi cold start, không chạy với cấu hình thiếu | index.ts |
| Athena quá deadline | `StopQueryExecution`, trả 504 | athena, app |
| Athena stop lỗi sau deadline | Log `athena query may still run after its timeout` kèm query id | server |
| Một API call tới Athena treo quá 5 s (`callTimeoutMs`) | Call bị abort. Nếu là lần poll, runner gọi `StopQueryExecution` rồi trả 502 `query_failed` | athena |
| analyst-api đã đủ slot đồng thời | 503 `busy` với `retry-after: 1`, không gọi Athena | app, limiter |
| Lambda quá 15 s | Lambda bị dừng, API Gateway trả 5xx. Alarm `Errors` báo. | ingest-stack |
| Lambda vượt concurrency dành riêng | Request bị throttle. Alarm `Throttles` báo. | ingest-stack |
| Athena query lỗi | 502. Thông báo lỗi không kèm SQL. | athena, app |
| Lỗi không lường trước trong analyst-api | 500, log ở mức error, không trả chi tiết cho client | app |
| Pod nhận SIGTERM | Đóng server có kiểm soát, `preStop` sleep để LB rút khỏi endpoint | server, chart |
| Rollout analyst-api | `maxUnavailable: 0`, PDB prod giữ tối thiểu 2 trong 3 pod | chart |

## 6. Đánh đổi và giới hạn

- **At-least-once:** Firehose và retry của client có thể tạo event trùng. Lake không xóa trùng khi ghi. `event_counts` khử trùng ở query bằng `COUNT(DISTINCT event_id)`. Xem [ADR 0008](adr/0008-downstream-dedupe-and-partition-time.md).
- **Batch retry:** `PutRecordBatch` có thể ghi một phần. Sink chỉ gửi lại record bị từ chối, nên retry nội bộ không ghi lại record đã thành công. Nhưng 503 trả về client vẫn khiến client retry cả batch, nên trùng vẫn có thể xảy ra. Xem [ADR 0009](adr/0009-batch-endpoint-and-record-packing.md).
- **Partition theo thời điểm nhận:** `dt` lấy từ Firehose, không phải `occurred_at`. Event trễ rơi vào partition của ngày đến. Giữ quyết định này theo [ADR 0008](adr/0008-downstream-dedupe-and-partition-time.md).
- **JSON lake:** dễ đọc, nhưng Athena quét nhiều byte hơn Parquet. Xem [ADR 0005](adr/0005-json-lake-before-iceberg.md).
- **Chưa kiểm chứng trên AWS:** Athena đọc `map<string,string>` qua JSON SerDe, Firehose dynamic partitioning end to end, Pod Identity trên cluster thật, Argo CD áp dụng AppProject, runtime Lambda `NODEJS_26_X`, `RecordDeAggregation` và `AppendDelimiterToRecord` trên stream thật, alarm gửi thông báo tới người nhận thật (SNS chưa có subscriber), EKS Auth endpoint khi Pod Identity agent đi qua VPC endpoint, và reserved concurrency có đủ 100 execution không dành riêng trong account. Thêm: CloudWatch publish được vào SNS topic mã hóa bằng CMK, thời gian thật của ngân sách 10 s trên Firehose, và quota Athena DML của account prod (xem [ADR 0013](adr/0013-time-budgets-concurrency-waf-and-alarm-key.md)). Danh sách đầy đủ trong [README](../README.md#trạng-thái-kiểm-chứng).
- **Chưa có:** Karpenter, AWS Load Balancer Controller, Kyverno `verifyImages`, Iceberg, DR và RPO/RTO, ước tính chi phí. Các mục này chưa được viết vào code. Chuyển Parquet/Iceberg có điều kiện xem lại trong [ADR 0012](adr/0012-lake-format-and-stack-coupling-triggers.md).

# aws-mobile-event-lakehouse

Monorepo mẫu cho pipeline sự kiện mobile trên AWS: nhận event qua HTTP, ghi vào data lake, truy vấn bằng Athena, và phục vụ số liệu qua một API chạy trên EKS, triển khai theo GitOps.

Repo được viết để **đọc và hiểu kiến trúc**. Không có tài nguyên AWS nào được tạo từ repo này.

## Tổng quan

- **Ingest serverless:** API Gateway → WAF → Lambda → Firehose → S3 (JSON lines, partition theo `app_id` và `dt`). Không có server để vận hành.
- **Một hợp đồng event dùng chung:** schema Zod trong `packages/event-contract` được ingest, analyst-api, client SDK và infra cùng import. Hai phía không thể lệch nhau âm thầm.
- **Truy vấn có kiểm soát:** analyst-api chỉ nhận tên metric và tham số, không nhận SQL. Mọi query đi qua Athena với timeout, giới hạn đồng thời và `StopQueryExecution` khi lỗi.
- **Vận hành theo GitOps:** Argo CD kéo manifest từ Git, Helm chart có hardening, Kyverno kiểm tra manifest trong cluster, CDK kiểm tra với cdk-nag.
- **Có các phần còn thiếu được ghi rõ:** client SDK tham chiếu, hàm đối soát dữ liệu, và danh sách gap còn lại với Next Action cho từng mục.

## Kiến trúc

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

Chi tiết luồng, ranh giới bảo mật và luồng GitOps nằm trong [docs/architecture.md](docs/architecture.md).

## Đọc gì trước

| Thứ tự | File | Vì sao đọc |
|---|---|---|
| 1 | [docs/architecture.md](docs/architecture.md) | Sơ đồ luồng dữ liệu, ranh giới bảo mật, luồng GitOps |
| 2 | [packages/event-contract/src/event.ts](packages/event-contract/src/event.ts) | Hợp đồng event: thứ duy nhất hai phía cùng tin |
| 3 | [services/ingest/src/handler.ts](services/ingest/src/handler.ts) | Validate, enrich, và map lỗi thành HTTP status |
| 4 | [services/ingest/src/records.ts](services/ingest/src/records.ts) | Đóng gói nhiều event vào một record Firehose để giảm phí |
| 5 | [infra/lib/stacks/data-stack.ts](infra/lib/stacks/data-stack.ts) | Firehose, S3 lake, Glue partition projection, Athena workgroup |
| 6 | [services/analyst-api/src/queries.ts](services/analyst-api/src/queries.ts) | Danh mục metric: client không bao giờ gửi SQL |
| 7 | [services/analyst-api/src/athena.ts](services/analyst-api/src/athena.ts) | Polling có backoff, timeout và `StopQueryExecution` |
| 8 | [infra/lib/stacks/platform-stack.ts](infra/lib/stacks/platform-stack.ts) | EKS, Pod Identity, namespace, Argo CD |
| 9 | [infra/lib/gitops.ts](infra/lib/gitops.ts) | Hai AppProject và root Application |
| 10 | [charts/analyst-api/templates/deployment.yaml](charts/analyst-api/templates/deployment.yaml) | Hardening của pod |
| 11 | [deploy/envs/](deploy/envs/) | Giá trị theo môi trường và Argo Application |
| 12 | [docs/adr/](docs/adr/) | Lý do của từng quyết định |

## Cấu trúc

| Đường dẫn | Vai trò |
|---|---|
| `packages/event-contract` | Schema Zod của event, batch, và danh sách cột của lake. Ingest, analyst-api và infra dùng chung. |
| `packages/client-sdk` | Client tham chiếu: kiểm tra event, hàng đợi có giới hạn, retry với backoff có jitter. |
| `services/ingest` | Lambda nhận `POST /v1/events` và `POST /v1/events/batch`, đóng gói rồi đẩy vào Firehose. |
| `services/analyst-api` | Fastify API trên EKS, truy vấn Athena qua danh mục metric. |
| `infra` | CDK TypeScript: bốn stack `network`, `data`, `ingest`, `platform`. |
| `charts/analyst-api` | Helm chart của analyst-api. |
| `deploy/envs/<stage>` | Giá trị Helm và Argo CD Application theo môi trường. |
| `policies/kyverno` | ClusterPolicy kiểm tra manifest trong cluster, chế độ `Audit`. |
| `.github/workflows` | CI (`ci.yml`) chạy trên PR và push vào `main`. Workflow deploy (`infra-deploy.yml`) chỉ chạy thủ công và chưa được dùng. |
| `docs` | `architecture.md`, `adr/` (14 quyết định), `runbooks/` (ingest 5xx, analyst-api quá tải và 502/504, token, rollback Argo). |

## Bắt đầu nhanh

**Yêu cầu:**

- Node 22.23.5 (ghi trong `.nvmrc`). `engines` cho phép `>=22.12.0`, nhưng Node 22.11 gặp lỗi `require(esm)` từ `cookie@2` khi chạy test của Fastify.
- pnpm 12.5.1 (ghim trong trường `packageManager` của `package.json`).
- `make`. `helm` và plugin `helm-unittest` chỉ cần cho `make helm-lint`.

```bash
git clone https://github.com/congtran18/aws-mobile-event-lakehouse.git
cd aws-mobile-event-lakehouse
nvm use            # đọc .nvmrc
make install       # pnpm install --frozen-lockfile
make check         # lint + typecheck + test + synth, đúng những gì CI chạy
```

Repo là private, nên `git clone` cần tài khoản có quyền đọc.

### Lệnh

| Lệnh | Việc làm |
|---|---|
| `make help` | Liệt kê các target |
| `make install` | Cài dependency từ lockfile |
| `make lint` | Biome lint và kiểm tra format |
| `make typecheck` | TypeScript strict cho mọi workspace |
| `make test` | Unit test và infra assertion test |
| `make synth` | Synth CloudFormation và chạy cdk-nag, không gọi AWS |
| `make helm-lint` | Lint, unit test, và render chart theo values thật của từng môi trường (cần helm) |
| `make format` | Biome format và fix an toàn |
| `make check` | Mọi thứ CI chạy: lint, typecheck, test, synth |
| `make clean` | Xóa `dist` và `cdk.out`, giữ `node_modules` |

### Synth không cần credential

`pnpm --filter @mel/infra exec cdk synth -c stage=sandbox` chạy được khi không có AWS credential nào, kể cả khi file config trỏ tới `/dev/null` (đã kiểm chứng bằng `AWS_SHARED_CREDENTIALS_FILE` và `AWS_CONFIG_FILE`). `dev` synth thành công khi unset biến môi trường AWS. `prod` cũng synth thành công không cần credential, sau khi đã sửa guard repo và security group của interface endpoint (xem bảng dưới).

## Trạng thái kiểm chứng

Kiểm chứng ngày 2026-12-10. Trừ khi ghi rõ "trên CI", kết quả chạy local với Node 22.23.5. Lần chạy CI xanh gần nhất: [run 48488383077](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/runs/48488383077).

| Hạng mục | Kết quả | Cách kiểm | Việc tiếp theo |
|---|---|---|---|
| Lint (Biome, 87 file) | Đạt | `pnpm lint` | Không có |
| Typecheck strict | Đạt, 0 lỗi | `pnpm typecheck` | Không có |
| Unit và infra test | Đạt: 344 test | `pnpm test`: event-contract 31, client-sdk 39, ingest 61, analyst-api 95, infra 118 | Không có |
| Coverage | Đạt ngưỡng | Event-contract: dòng 100, nhánh 95.83, hàm 100. Client-sdk: dòng 100, nhánh 100, hàm 100. Ingest: dòng 100, nhánh 100, hàm 96.77. Analyst-api: dòng 100, nhánh 93.66, hàm 95.12. Infra lib: 100/100/100/100. | Nâng nhánh và hàm của analyst-api (`athena.ts` nhánh 87%), và nhánh của `reconcile.ts`. Ngưỡng vẫn đạt. |
| `make check` | Đạt, exit 0 | Lint, typecheck, test, synth | Không có |
| CDK synth sandbox, không credential | Đạt | `cdk synth` với `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE` trỏ `/dev/null`, tắt IMDS | Không có |
| CDK synth dev | Đạt | `cdk synth -c stage=dev`, unset biến môi trường AWS | Không có |
| CDK synth prod | Đạt, không credential, không còn lỗi cdk-nag | Trước đó synth prod fail vì hai lý do: guard từ chối repo placeholder, và cdk-nag EC23 không đánh giá được security group của interface endpoint vì dùng CIDR token. Đã đổi repo sang URL thật, và security group dùng CIDR literal từ config (có test hồi quy). | Không có cho synth. Deploy vẫn cần `ACCOUNT_ID` và các bước ở mục Placeholder. |
| cdk-nag gate | Đạt, không còn annotation cảnh báo cross-stack | Sau khi khai báo `defaultCrossStackReferences: strong` trong `cdk.json` | Không có |
| Lớp dependency của Dockerfile | Đạt (mô phỏng) | Copy đúng layout manifest của Dockerfile, `pnpm install --frozen-lockfile` exit 0 | Chạy `docker build` khi có Docker daemon |
| Smoke test analyst-api đã build | Đạt (chạy trước khi format và đổi kiểu `ShutdownTarget`) | Health, readiness, lỗi tham số, SIGTERM | Chạy lại sau thay đổi tiếp theo |
| `helm lint`, `helm unittest`, `helm template` (theo từng môi trường) | Đạt trên CI, chưa chạy trên máy này | Job `helm lint, unit tests, render per environment`, run [48488383077](https://github.com/congtran18/aws-mobile-event-lakehouse/actions/runs/48488383077). Helm 3.22.2 được ghim, vì Helm 4 không cài được helm-unittest v1.3.0. Máy local không có helm và không tải được binary trong phiên này. Test mới: token lấy từ Secret, grace period 60 s. | Không có. Chạy `make helm-lint` trên máy có helm để kiểm chứng lại. |
| Policy Kyverno (`kyverno apply`) | **Chưa chạy** | Kyverno CLI chưa có, tải bị từ chối cùng lý do. | Test tĩnh `infra/test/policies.test.ts` kiểm cấu trúc anchor. Hành vi runtime chưa kiểm chứng. |
| Lambda runtime `NODEJS_26_X` | Đạt theo thông báo GA của AWS (tháng 11/2026). Enum có trong CDK 2.278.0. | Tìm kiếm trên tài liệu và blog AWS. Trang runtime tổng quát còn ghi "public preview", nên đây là nguồn mâu thuẫn. Ưu tiên thông báo GA. | Mở console Lambda hoặc trang runtime khi có tài khoản để xác nhận |
| Cài helm-unittest trong CI | Đạt trên CI | Đã ghim `v1.3.0`, chạy với Helm 3.22.2. Run 48488383077 cài thành công. Run đầu tiên thất bại vì Helm 4 từ chối plugin (xem commit `dcc3d9e` và `32a3991`). | Không có |
| `kubeconform` trên manifest đã render | Đạt trên CI | Job `validate rendered manifests against Kubernetes schemas`, run 48488383077. CI đặt `-kubernetes-version 1.34.12` vì repo `kubernetes-json-schema` chưa có schema 1.36 (kiểm tra 2026-12-10). Phiên bản kubeconform `v0.8.0` là bản mới nhất. | Không có |
| `docker build` image analyst-api | Đạt trên CI, không push | Job `build analyst-api image (no push)`, run 48488383077. Chưa chạy trên máy này, vì Docker daemon không chạy ở đó. | Không có |
| Dependency audit | Đạt trên CI | `pnpm audit --audit-level high` đã fail do hai advisory critical của `tinypool` (qua vitest). Đã ghim `tinypool >=2.1.2` trong `pnpm-workspace.yaml`. Local và CI đều sạch high/critical. Còn 7 advisory moderate, chỉ báo cáo, không gate. | Xem xét 7 moderate khi có thời gian |
| Deploy AWS, Athena đọc JSON `map<string,string>`, Firehose dynamic partitioning, `RecordDeAggregation` và `AppendDelimiterToRecord` trên stream thật (đã đối chiếu tài liệu AWS, chưa chạy), SNS alarm có người nhận thật, CloudWatch publish vào topic mã hóa bằng CMK, quota Athena DML của account prod (review ghi 20, tài liệu AWS tôi tra được ghi 100), `ANALYST_API_TOKEN` từ Secret trong cluster, reserved concurrency có đủ 100 execution không dành riêng, `PutRecordBatch` trên Firehose thật, Pod Identity trong cluster thật (kể cả khi `automountServiceAccountToken: false`: tài liệu AWS không nói rõ token projected của Pod Identity có bị ảnh hưởng không), Pod Identity agent khi egress bị NetworkPolicy chặn, Argo CD áp dụng AppProject | **Chưa kiểm chứng** | Không deploy theo yêu cầu | Chỉ làm khi có quyết định deploy |

## Gap còn lại

Đợt rà soát thứ hai, cùng tháng: alarm dùng khóa `aws/sns` nên CloudWatch không gửi được thông báo (nay có CMK riêng); retry lồng nhau không có ngân sách thời gian (nay 10 s cho một lần ghi, mỗi call Firehose và Athena có `AbortSignal`); bốn rule WAF body chặn event hợp lệ (nay chỉ đếm; rule SQLi đã gắn ở chế độ count, xem ADR 0014); analyst-api không giới hạn query Athena đồng thời (nay 503 `busy` khi vượt `ATHENA_MAX_CONCURRENCY`); số đếm chuyển bằng `Number()` nên ô trống thành 0 (nay `null`); lifecycle S3 dùng STANDARD_IA, tính tối thiểu 128 KB mỗi object (nay Intelligent-Tiering); sandbox có 1 node hệ thống (nay 2). Chi tiết trong [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md).

<details>
<summary>Lịch sử các gap đã sửa</summary>

Các gap đã sửa trong đợt rà soát tháng 12/2026 (theo review bên ngoài): Athena nhận tham số chưa quote, làm mọi query thật lỗi; Firehose thiếu `RecordDeAggregation`, làm dữ liệu batch hỏng; WAF chặn body trên 8 KB, làm batch bị chặn; quyền IAM thừa `firehose:PutRecord`; Lambda timeout 10 s không bao được retry SDK; thiếu reserved concurrency và alarm; sink gửi lại cả chunk khi lỗi một phần (nay chỉ gửi lại record bị từ chối); Glue không bỏ qua dòng JSON hỏng; S3 thiếu lifecycle; analyst-api không có xác thực (nay có bearer token, [ADR 0011](docs/adr/0011-analyst-api-bearer-token.md)); số đếm trả về chuỗi; grace period 30 s ngắn hơn query Athena; PDB prod chỉ giữ 1 pod; Kyverno quét cả namespace hệ thống; `plan` và `deploy` nằm chung một job; thiếu `pnpm audit`; thiếu VPC endpoint EKS Auth cho prod. Các gap cũ đã sửa trước đó: `event_counts` dùng `COUNT(DISTINCT event_id)`, `dt` được chốt là ngày nhận có tài liệu, Dockerfile chỉ cài dependency của analyst-api, trần body batch được nâng lên 2 MiB để khớp contract, ngày không tồn tại như `2026-02-30` bị từ chối đúng lý do, policy Kyverno phủ `initContainers` và `ephemeralContainers`, VPC flow log có retention tường minh theo stage, và schema kubeconform trên CI được đặt về bản có thật (1.34.12).

Đợt rà soát tháng 12/2026 (lượt cuối, cùng ngày): WAF `RateLimitPerIp` trả 429 thay vì 403 mặc định; client SDK không còn drop batch khi hết lượt retry; `ConcurrencyLimit.release()` không còn clamp âm; `ClientRequestToken` cho `StartQueryExecution`; security group của interface endpoint dùng CIDR literal để cdk-nag kiểm được.

</details>

Các điểm dưới đây là chủ đích hoặc phụ thuộc môi trường:

| # | Vấn đề | Bằng chứng | Next Action |
|---|---|---|---|
| 1 | Trùng vẫn nằm trong lake, chỉ được khử khi đọc. Khi 503 của batch khiến client retry cả batch, trùng vẫn xảy ra. | [ADR 0008](docs/adr/0008-downstream-dedupe-and-partition-time.md), [ADR 0009](docs/adr/0009-batch-endpoint-and-record-packing.md) | Chấp nhận. Nếu cần bảng sạch, làm phương án B của ADR 0008 |
| 2 | Event trễ rơi vào partition của ngày đến, không phải ngày xảy ra. | [ADR 0008](docs/adr/0008-downstream-dedupe-and-partition-time.md) | Đổi partition nếu metric cần theo thời điểm người dùng hành động |
| 3 | Tiết kiệm chi phí của batch chưa đo bằng dữ liệu thật. | [ADR 0009](docs/adr/0009-batch-endpoint-and-record-packing.md) | Đo tỷ lệ byte đệm trước và sau khi client chuyển sang batch |
| 4 | `exactOptionalPropertyTypes` tắt cho infra vì 4 chỗ không gán được class CDK vào interface. | [ADR 0002](docs/adr/0002-cdk-typescript-over-terraform.md) | Thêm `\| undefined` ở 4 chỗ rồi bật cờ |
| 5 | Chưa có Karpenter, AWS Load Balancer Controller, Kyverno `verifyImages`, Iceberg, DR. | [architecture.md](docs/architecture.md#6-đánh-đổi-và-giới-hạn) | Ngoài phạm vi học |
| 6 | Xác thực là một token dùng chung: mọi client có token đọc được mọi app. Không có phân quyền theo app, không rotate tự động. | [ADR 0011](docs/adr/0011-analyst-api-bearer-token.md) | Khi có nhiều đội gọi, chuyển sang token theo client hoặc OIDC |
| 7 | Chưa quét image (Trivy) trong CI. Không có ref action đã kiểm chứng để ghim SHA. `pnpm audit` đã có. | [ci.yml](.github/workflows/ci.yml) | Thêm sau khi ghim được action bằng SHA đã kiểm |
| 8 | Lake vẫn JSON. Điều kiện chuyển Parquet/Iceberg và cách giữ cross-stack reference được ghi lại, chưa đo bằng dữ liệu thật. | [ADR 0012](docs/adr/0012-lake-format-and-stack-coupling-triggers.md) | Đo theo các trigger trong ADR 0012 |
| 9 | HPA theo CPU là tín hiệu yếu cho service chờ Athena. CPU thấp trong khi query vẫn chồng lên nhau. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md), [prod values](deploy/envs/prod/analyst-api.values.yaml) | Đo tần suất 503 `busy` rồi thêm metric tùy chỉnh. Giữ CPU HPA cho đến lúc đó. |
| 10 | Quota Athena DML của account chưa được xác nhận. Nếu là 20, 10 pod × 2 query sẽ chiếm hết quota và ETL, console bị từ chối. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Đọc Service Quotas của prod trước khi deploy, chỉnh `maxConcurrency` hoặc `maxReplicas` cho khớp |
| 11 | WAF chỉ đếm bốn rule body và rule SQLi, nên payload khớp vẫn vào Lambda. Lambda validate schema nhưng không lọc nội dung. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Đọc metric đếm của WAF hai tuần trên traffic thật, rồi quyết định có chặn hay không |
| 12 | Phí giám sát của Intelligent-Tiering tính theo số object, và Firehose tạo nhiều file nhỏ. Chưa đối chiếu với bảng giá. | [ADR 0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md), [data-stack.ts](infra/lib/stacks/data-stack.ts) | Đếm object mỗi ngày, đối chiếu bảng giá S3, rồi xác nhận lựa chọn |
| 13 | Client SDK là bản tham chiếu, chưa tích hợp vào app thật. Hàng đợi chỉ ở bộ nhớ, nên event chưa gửi sẽ mất khi app đóng. | [client-sdk](packages/client-sdk/src/queue.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Tích hợp vào một app thật, rồi quyết định lưu hàng đợi bền vững |
| 14 | Đối soát `findLoss` là hàm thuần. Chưa có nguồn số accepted theo app và ngày, cũng chưa có job chạy hàng ngày. | [reconcile.ts](packages/event-contract/src/reconcile.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Ingest phát số accepted theo app và ngày, rồi viết job đối soát |
| 15 | Email nhận alarm là tùy chọn và hiện chưa có địa chỉ nào. Người nhận phải xác nhận link của AWS trước khi nhận alert. | [ingest-stack.ts](infra/lib/stacks/ingest-stack.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Đặt `alarmEmail` ở stage cần dùng, rồi xác nhận link |
| 16 | Ngưỡng WAF 2000 request mỗi 5 phút mỗi IP chưa đo trên traffic thật. NAT hoặc carrier có thể gom nhiều người dùng hợp lệ sau một IP, họ nhận 429 và client tạm dừng gửi. | [ingest-stack.ts](infra/lib/stacks/ingest-stack.ts), [ADR 0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Sau deploy, đọc số request bị 429 trong metric WAF rồi chỉnh `wafRateLimitPer5Min` theo số liệu |
| 17 | Repo private. Argo CD chưa có credential đọc repo, nên chưa sync được từ GitHub. | [argo-rollback.md](docs/runbooks/argo-rollback.md) | Tạo deploy key hoặc GitHub App cho Argo CD khi có cluster |

## Còn lại trước khi dùng thật

- **`ACCOUNT_ID`** trong `deploy/envs/*/analyst-api.values.yaml` (URL ECR). Chưa có account thật.
- **GitOps repo URL** đã là URL thật: `https://github.com/congtran18/aws-mobile-event-lakehouse.git`, khai báo tại `GITOPS_REPO_URL` trong [infra/lib/config.ts](infra/lib/config.ts). Stage `prod` từ chối synth nếu URL này còn chứa `CHANGE-ME`, hoặc không phải URL HTTPS tới GitHub. Nếu fork repo, đổi URL ở cả `config.ts` lẫn các file `deploy/envs/*/*.application.yaml`.
- **Argo CD credential** cho repo private. Xem [runbook rollback](docs/runbooks/argo-rollback.md).
- **GitHub environment và IAM role** cho workflow `infra-deploy.yml`, theo hướng dẫn ở đầu file đó.

## Quyết định mặc định đang dùng

Người dùng đã ủy quyền cho người viết code tự chốt các quyết định kỹ thuật, và mỗi quyết định có ADR riêng. Phần này chỉ liệt kê các mặc định chung từ đầu dự án:

| Quyết định | Mặc định | Lý do | Đảo lại khi |
|---|---|---|---|
| Kiến trúc | Hybrid: serverless cho ingest và lake, EKS cho analyst-api | Ingest không cần cluster, query API cần long-running service | Cần toàn bộ trên EKS |
| IaC | CDK TypeScript | Cùng ngôn ngữ với app | Đội đã chuẩn hóa Terraform |
| Region | `ap-southeast-1` | Mặc định tôi chọn. Chưa có yêu cầu về vị trí người dùng hay data residency. | Có yêu cầu region khác |
| Môi trường chạy | Chỉ local | Theo yêu cầu học, không deploy | Có quyết định deploy |

## Tài liệu

**Architecture Decision Records** (lý do của từng quyết định):

| ADR | Chủ đề |
|---|---|
| [0001](docs/adr/0001-hybrid-serverless-and-eks.md) | Kiến trúc lai, serverless cho ingest, EKS cho query API |
| [0002](docs/adr/0002-cdk-typescript-over-terraform.md) | CDK TypeScript thay vì Terraform |
| [0003](docs/adr/0003-gitops-pull-with-argo-cd.md) | GitOps kiểu pull với Argo CD |
| [0004](docs/adr/0004-pod-identity-over-irsa.md) | EKS Pod Identity thay vì IRSA |
| [0005](docs/adr/0005-json-lake-before-iceberg.md) | Lake dạng JSON lines trước, chưa dùng Iceberg hay Parquet |
| [0006](docs/adr/0006-metric-catalog-no-user-sql.md) | Danh mục metric cố định, client không gửi SQL |
| [0007](docs/adr/0007-cdk-nag-as-synth-gate.md) | cdk-nag là cổng chặn ở bước synth |
| [0008](docs/adr/0008-downstream-dedupe-and-partition-time.md) | Khử trùng ở tầng query và partition theo thời điểm nhận |
| [0009](docs/adr/0009-batch-endpoint-and-record-packing.md) | Endpoint batch và đóng gói nhiều event vào một record Firehose |
| [0010](docs/adr/0010-gitops-appprojects-and-root-scope.md) | Hai AppProject trong Argo CD và phạm vi của root Application |
| [0011](docs/adr/0011-analyst-api-bearer-token.md) | Xác thực analyst-api bằng bearer token từ Kubernetes Secret |
| [0012](docs/adr/0012-lake-format-and-stack-coupling-triggers.md) | Điều kiện chuyển Parquet/Iceberg và cách giữ liên kết giữa các stack |
| [0013](docs/adr/0013-time-budgets-concurrency-waf-and-alarm-key.md) | Ngân sách thời gian, giới hạn đồng thời, WAF đếm body và khóa KMS cho alarm |
| [0014](docs/adr/0014-prod-gaps-closed-without-deploy.md) | Bổ sung những phần còn thiếu so với prod, không deploy |

**Runbook** (việc làm khi có sự cố):

- [ingest 5xx](docs/runbooks/ingest-5xx.md)
- [analyst-api quá tải, 502/504](docs/runbooks/analyst-api-overload.md)
- [analyst-api token](docs/runbooks/analyst-api-token.md)
- [rollback Argo CD](docs/runbooks/argo-rollback.md)

## Giấy phép

Chưa chọn giấy phép. Repo là private và chỉ dùng để học, nên chưa có điều khoản sử dụng lại.

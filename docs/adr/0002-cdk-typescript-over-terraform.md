# ADR 0002: CDK TypeScript thay vì Terraform

- **Trạng thái:** Accepted (mặc định, chưa được người dùng xác nhận)
- **Ngày:** 2026-12-09

## Bối cảnh

Repo đã có application code bằng TypeScript. Infra cần cùng toolchain (pnpm, Biome, Vitest) và cần test được bằng code thường.

## Quyết định

Dùng AWS CDK v2 viết bằng TypeScript. Mỗi stack là một class. Test dùng `aws-cdk-lib/assertions` và `Template.fromStack`. Security gate dùng cdk-nag (xem [ADR 0007](0007-cdk-nag-as-synth-gate.md)).

## Phương án đã cân nhắc

| Phương án | Ưu | Nhược | Next Action |
|---|---|---|---|
| Terraform (HCL) | Hệ sinh thái lớn, state rõ ràng, phổ biến ở nhiều đội | Ngôn ngữ thứ hai, test khó hơn, module phải tự quản | Cân nhắc nếu đội đã dùng Terraform |
| CDK TypeScript (đã chọn) | Cùng ngôn ngữ app, test bằng Vitest, type-check được | Synth phải chạy được trước khi biết diff, CloudFormation là backend | Giữ |
| Pulumi | Ngôn ngữ thật, multi-cloud | Thêm một vendor và state backend | Không chọn |

## Hệ quả

- `infra/tsconfig.json` tắt `exactOptionalPropertyTypes`, ngoại lệ so với `tsconfig.base.json`. Đã kiểm chứng (2026-12-09): bật cờ này cho infra cho ra 4 lỗi TS2375 ở `app-builder.ts`, `data-stack.ts` (2 chỗ) và `ingest-stack.ts`. Lỗi đều là class CDK cụ thể (`Vpc`, `Bucket`, `RestApi`) không gán được vào interface `IVpc`, `IBucket`, `IRestApi`. Sửa được bằng cách thêm `| undefined` ở chỗ khai báo, nhưng chưa làm vì ngoài phạm vi.
- Synth không gọi AWS API trong code hiện tại. Đã kiểm chứng (2026-12-09): `cdk synth -c stage=sandbox` exit 0 khi unset biến môi trường AWS, trỏ `AWS_SHARED_CREDENTIALS_FILE` và `AWS_CONFIG_FILE` về `/dev/null`, tắt IMDS. `dev` cũng synth được. `prod` cố ý fail cho tới khi `repoUrl` không còn là placeholder. Điều này xác nhận CI có thể chạy synth không cần credential.

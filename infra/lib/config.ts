import { KubernetesVersion } from 'aws-cdk-lib/aws-eks';

/**
 * Per-stage settings. Everything that differs between sandbox, dev, and prod
 * lives here, so stacks stay identical across stages and the difference is
 * reviewable in one file.
 */

export const STAGES = ['sandbox', 'dev', 'prod'] as const;
export type Stage = (typeof STAGES)[number];

export interface StageConfig {
  readonly stage: Stage;
  readonly region: string;
  readonly network: {
    readonly vpcCidr: string;
    readonly availabilityZones: readonly string[];
    /** One NAT per AZ survives an AZ failure. A single NAT is a cost trade-off for non-prod. */
    readonly natGateways: number;
    /**
     * Interface endpoints for ECR, STS and EKS Auth (Pod Identity), which remove NAT data charges for those calls.
     * They cost per AZ-hour. No Athena or Glue endpoint is created, so those calls still go through NAT.
     */
    readonly interfaceEndpoints: boolean;
    /** VPC flow log retention. Matches the stage's other log groups instead of CDK's two-year default. */
    readonly flowLogRetentionDays: number;
  };
  readonly data: {
    readonly lakeStartDate: string;
    readonly athenaBytesScanCutoff: number;
    readonly retainData: boolean;
  };
  readonly ingest: {
    readonly throttleRate: number;
    readonly throttleBurst: number;
    readonly wafRateLimitPer5Min: number;
    readonly logRetentionDays: number;
    /**
     * Hard ceiling on concurrent ingest Lambda executions. It caps what a flood can cost and
     * protects the account's other functions. Requires at least 100 unreserved executions in the account.
     */
    readonly reservedConcurrency: number;
    /**
     * Address that receives the ingest alarms through an SNS email subscription. Optional on purpose:
     * no default address is invented. The subscriber must confirm the link AWS sends before alerts arrive.
     */
    readonly alarmEmail?: string;
  };
  readonly platform: {
    readonly kubernetesVersion: KubernetesVersion;
    readonly systemNodeInstanceType: string;
    readonly systemNodeMin: number;
    readonly systemNodeMax: number;
    readonly argoCdChartVersion: string;
    readonly gitops: {
      readonly repoUrl: string;
      readonly targetRevision: string;
    };
  };
  readonly pipeline: {
    /** Glue G.1X workers for Silver Iceberg ETL and compaction. */
    readonly glueWorkerCount: number;
  };
}

/**
 * The GitOps source. Argo CD reads manifests from this repo, so it must be a repo the team controls.
 * If you fork this repo, change this URL. The prod guard refuses the CHANGE-ME placeholder.
 */
const GITOPS_REPO_URL = 'https://github.com/congtran18/aws-mobile-event-lakehouse.git';

const REGION = 'ap-southeast-1';
const AZS = ['ap-southeast-1a', 'ap-southeast-1b', 'ap-southeast-1c'] as const;

const BASE_PLATFORM = {
  kubernetesVersion: KubernetesVersion.V1_36,
  systemNodeInstanceType: 'm7i.large',
  // Pinned chart version. Check Artifact Hub before bumping it, since chart values change between majors.
  argoCdChartVersion: '10.20.6',
  gitops: {
    repoUrl: GITOPS_REPO_URL,
    targetRevision: 'main',
  },
} as const;

const CONFIGS: Record<Stage, StageConfig> = {
  sandbox: {
    stage: 'sandbox',
    region: REGION,
    network: {
      vpcCidr: '10.20.0.0/16',
      availabilityZones: AZS,
      natGateways: 1,
      interfaceEndpoints: false,
      flowLogRetentionDays: 14,
    },
    data: {
      lakeStartDate: '2026-01-01',
      athenaBytesScanCutoff: 1_000_000_000, // 1 GB per query
      retainData: false,
    },
    ingest: {
      throttleRate: 50,
      throttleBurst: 100,
      wafRateLimitPer5Min: 2_000,
      logRetentionDays: 14,
      reservedConcurrency: 10,
    },
    platform: {
      ...BASE_PLATFORM,
      // Two nodes, not one: a single node has no room for the platform pods during a node
      // upgrade or failure, and Argo CD would go down with it. Costs one extra small node.
      systemNodeMin: 2,
      systemNodeMax: 2,
    },
    pipeline: {
      glueWorkerCount: 2,
    },
  },
  dev: {
    stage: 'dev',
    region: REGION,
    network: {
      vpcCidr: '10.30.0.0/16',
      availabilityZones: AZS,
      natGateways: 1,
      interfaceEndpoints: false,
      flowLogRetentionDays: 30,
    },
    data: {
      lakeStartDate: '2026-01-01',
      athenaBytesScanCutoff: 5_000_000_000,
      retainData: false,
    },
    ingest: {
      throttleRate: 200,
      throttleBurst: 400,
      wafRateLimitPer5Min: 5_000,
      logRetentionDays: 30,
      reservedConcurrency: 50,
    },
    platform: {
      ...BASE_PLATFORM,
      systemNodeMin: 2,
      systemNodeMax: 3,
    },
    pipeline: {
      glueWorkerCount: 2,
    },
  },
  prod: {
    stage: 'prod',
    region: REGION,
    network: {
      vpcCidr: '10.40.0.0/16',
      availabilityZones: AZS,
      natGateways: 3,
      interfaceEndpoints: true,
      flowLogRetentionDays: 90,
    },
    data: {
      lakeStartDate: '2026-01-01',
      athenaBytesScanCutoff: 50_000_000_000,
      retainData: true,
    },
    ingest: {
      throttleRate: 1_000,
      throttleBurst: 2_000,
      wafRateLimitPer5Min: 10_000,
      logRetentionDays: 90,
      reservedConcurrency: 200,
    },
    platform: {
      ...BASE_PLATFORM,
      systemNodeMin: 3,
      systemNodeMax: 6,
    },
    pipeline: {
      glueWorkerCount: 5,
    },
  },
};

export function parseStage(value: unknown): Stage {
  if (typeof value === 'string' && (STAGES as readonly string[]).includes(value)) {
    return value as Stage;
  }
  throw new Error(`unknown stage "${String(value)}", expected one of ${STAGES.join(', ')}`);
}

/** Raw stage settings without the deploy guard. Use `getConfig` for anything that synthesizes. */
export function stageSettings(stage: Stage): StageConfig {
  return CONFIGS[stage];
}

export function getConfig(stage: Stage): StageConfig {
  const config = stageSettings(stage);
  if (stage === 'prod') assertDeployableRepoUrl(config.platform.gitops.repoUrl);
  return config;
}

/**
 * Refuses a GitOps URL that is still the placeholder, or that is not an HTTPS GitHub repo.
 * Argo CD reads from this URL, so a wrong one would sync from a repo nobody controls.
 */
export function assertDeployableRepoUrl(url: string): void {
  const isGitHubHttps = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(\.git)?$/.test(url);
  if (!isGitHubHttps || url.includes('CHANGE-ME')) {
    throw new Error('prod requires a real gitops.repoUrl in infra/lib/config.ts');
  }
}

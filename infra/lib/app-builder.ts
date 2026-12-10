import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { getConfig, type Stage, type StageConfig } from './config.js';
import { DataStack } from './stacks/data-stack.js';
import { IngestStack } from './stacks/ingest-stack.js';
import { NetworkStack } from './stacks/network-stack.js';
import { PipelineStack } from './stacks/pipeline-stack.js';
import { PlatformStack } from './stacks/platform-stack.js';

export interface PlatformStacks {
  readonly network: NetworkStack;
  readonly data: DataStack;
  readonly ingest: IngestStack;
  readonly platform: PlatformStack;
  readonly pipeline: PipelineStack;
}

/**
 * Creates the four stacks from explicit settings. No guard and no tags here, so
 * tests can build a stage's real shape (prod included) without the deploy
 * guard blocking them.
 */
export function buildStacks(app: cdk.App, stage: Stage, config: StageConfig): PlatformStacks {
  const prefix = `mel-${stage}`;

  // Account is intentionally left out. Stacks stay environment-agnostic, so synth needs no AWS credentials.
  const env = { region: config.region };

  const network = new NetworkStack(app, `${prefix}-network`, {
    env,
    network: config.network,
    description: `Network for ${stage}.`,
  });

  const data = new DataStack(app, `${prefix}-data`, {
    env,
    stage,
    prefix,
    data: config.data,
    description: `Event lake, Firehose delivery, Glue catalog, Athena workgroup for ${stage}.`,
  });

  const ingest = new IngestStack(app, `${prefix}-ingest`, {
    env,
    prefix,
    stage,
    ingest: config.ingest,
    deliveryStreamName: data.deliveryStreamName,
    description: `Public ingest API for ${stage}.`,
  });

  const platform = new PlatformStack(app, `${prefix}-platform`, {
    env,
    prefix,
    stage,
    platform: config.platform,
    vpc: network.vpc,
    data,
    description: `EKS cluster and Argo CD bootstrap for ${stage}.`,
  });

  const pipeline = new PipelineStack(app, `${prefix}-pipeline`, {
    env,
    prefix,
    stage,
    pipeline: config.pipeline,
    data,
    description: `Glue 5.0 Iceberg Silver ETL and maintenance jobs for ${stage}. Airflow schedules them.`,
  });

  return { network, data, ingest, platform, pipeline };
}

/**
 * Composes every stack for one stage. The CLI entry point (`bin/app.ts`) and
 * the tests call this same function, so the tests check what actually gets
 * deployed, not a copy of it. The prod guard runs here, before anything is built.
 */
export function buildPlatform(app: cdk.App, stage: Stage): PlatformStacks {
  const config = getConfig(stage);
  const stacks = buildStacks(app, stage, config);

  cdk.Tags.of(app).add('project', 'aws-mobile-event-lakehouse');
  cdk.Tags.of(app).add('stage', stage);
  cdk.Tags.of(app).add('managed-by', 'cdk');

  // cdk-nag runs as a validation plugin. A finding without a documented acknowledgement fails synth.
  cdk.Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));

  return stacks;
}

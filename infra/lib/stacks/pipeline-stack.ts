import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3Assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';
import type { StageConfig } from '../config.js';
import type { DataStack } from './data-stack.js';

export interface PipelineStackProps extends cdk.StackProps {
  readonly prefix: string;
  readonly stage: StageConfig['stage'];
  readonly pipeline: StageConfig['pipeline'];
  readonly data: DataStack;
}

/**
 * Lakehouse ETL jobs, triggered by Airflow (see dags/):
 * - AWS Glue 5.0 (PySpark + Apache Iceberg) Bronze -> Silver, with a quarantine table
 * - AWS Glue 5.0 Iceberg maintenance (sorted binpack compaction + snapshot expiry)
 *
 * This stack has no scheduler. The Airflow DAG starts each Glue job, so the schedule and
 * retries live in one place.
 */
export class PipelineStack extends cdk.Stack {
  readonly silverJobName: string;
  readonly maintenanceJobName: string;

  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);

    const removalPolicy =
      props.stage === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

    const pipelineKey = this.createPipelineKey(props, removalPolicy);
    const securityConfigName = this.createGlueSecurityConfig(props, pipelineKey);
    const assets = this.createScriptAssets();
    const glueRole = this.createGlueRole(props, assets, pipelineKey);

    this.silverJobName = `${props.prefix}-silver-etl`;
    this.maintenanceJobName = `${props.prefix}-iceberg-maintenance`;

    this.createGlueJobs(props, securityConfigName, glueRole, assets);

    cdk.Validations.of(this).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason:
        'Glue reads events/* in the Bronze lake, writes iceberg/* in the curated bucket, and writes logs to /aws-glue/*. Asset objects are read from the CDK bootstrap bucket. Object and log wildcards are scoped to explicit prefixes. cloudwatch:PutMetricData does not support resource-level permissions, so it uses Resource * narrowed by the cloudwatch:namespace = Glue condition.',
    });

    new cdk.CfnOutput(this, 'SilverGlueJobName', { value: this.silverJobName });
    new cdk.CfnOutput(this, 'MaintenanceGlueJobName', { value: this.maintenanceJobName });
  }

  private createPipelineKey(props: PipelineStackProps, removalPolicy: cdk.RemovalPolicy): kms.Key {
    const key = new kms.Key(this, 'PipelineKey', {
      description: `${props.prefix} Glue CloudWatch logs and job bookmarks`,
      enableKeyRotation: true,
      removalPolicy,
    });
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchLogs',
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:Describe*',
        ],
        resources: ['*'],
        conditions: {
          ArnLike: {
            'kms:EncryptionContext:aws:logs:arn': this.formatArn({
              service: 'logs',
              resource: 'log-group',
              resourceName: '*',
            }),
          },
        },
      }),
    );
    return key;
  }

  private createGlueSecurityConfig(props: PipelineStackProps, pipelineKey: kms.Key): string {
    const name = `${props.prefix}-glue-security`;
    new glue.CfnSecurityConfiguration(this, 'GlueSecurityConfig', {
      name,
      encryptionConfiguration: {
        cloudWatchEncryption: {
          cloudWatchEncryptionMode: 'SSE-KMS',
          kmsKeyArn: pipelineKey.keyArn,
        },
        jobBookmarksEncryption: {
          jobBookmarksEncryptionMode: 'CSE-KMS',
          kmsKeyArn: pipelineKey.keyArn,
        },
        s3Encryptions: [
          {
            s3EncryptionMode: 'SSE-KMS',
            kmsKeyArn: props.data.lakeKey.keyArn,
          },
        ],
      },
    });
    return name;
  }

  private createScriptAssets() {
    return {
      silverScript: new s3Assets.Asset(this, 'SilverScriptAsset', {
        path: fileURLToPath(new URL('../../../jobs/src/mel_jobs/glue_silver.py', import.meta.url)),
      }),
      maintenanceScript: new s3Assets.Asset(this, 'MaintenanceScriptAsset', {
        path: fileURLToPath(
          new URL('../../../jobs/src/mel_jobs/iceberg_maintenance.py', import.meta.url),
        ),
      }),
      // Zips jobs/src so Glue's --extra-py-files exposes the `mel_jobs` Python package.
      melJobsPackage: new s3Assets.Asset(this, 'MelJobsPackageAsset', {
        path: fileURLToPath(new URL('../../../jobs/src', import.meta.url)),
        exclude: ['**/__pycache__', '**/*.pyc'],
      }),
      lakeSchemaJson: new s3Assets.Asset(this, 'LakeSchemaAsset', {
        path: fileURLToPath(
          new URL('../../../packages/event-contract/lake-schema.json', import.meta.url),
        ),
      }),
    };
  }

  private createGlueRole(
    props: PipelineStackProps,
    assets: ReturnType<PipelineStack['createScriptAssets']>,
    pipelineKey: kms.Key,
  ): iam.Role {
    const role = new iam.Role(this, 'GluePipelineRole', {
      roleName: `${props.prefix}-glue-pipeline`,
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
      description: 'Least-privilege role for Glue 5.0 Iceberg Silver ETL and maintenance jobs.',
    });

    const { data } = props;
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadBronzeEvents',
        actions: ['s3:GetObject'],
        resources: [`${data.lakeBucket.bucketArn}/events/*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListBronzeBucket',
        actions: ['s3:ListBucket', 's3:GetBucketLocation'],
        resources: [data.lakeBucket.bucketArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ReadWriteCuratedIceberg',
        actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject'],
        resources: [`${data.curatedBucket.bucketArn}/iceberg/*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'ListCuratedBucket',
        actions: ['s3:ListBucket', 's3:GetBucketLocation'],
        resources: [data.curatedBucket.bucketArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'GlueCuratedCatalog',
        actions: [
          'glue:GetDatabase',
          'glue:CreateDatabase',
          'glue:GetTable',
          'glue:GetTables',
          'glue:CreateTable',
          'glue:UpdateTable',
          'glue:DeleteTable',
          'glue:GetPartition',
          'glue:GetPartitions',
          'glue:BatchCreatePartition',
        ],
        resources: [
          this.formatArn({
            service: 'glue',
            resource: 'catalog',
            arnFormat: cdk.ArnFormat.NO_RESOURCE_NAME,
          }),
          this.formatArn({
            service: 'glue',
            resource: 'database',
            resourceName: data.databaseName,
          }),
          this.formatArn({
            service: 'glue',
            resource: 'table',
            resourceName: `${data.databaseName}/*`,
          }),
          this.formatArn({
            service: 'glue',
            resource: 'database',
            resourceName: data.curatedDatabaseName,
          }),
          this.formatArn({
            service: 'glue',
            resource: 'table',
            resourceName: `${data.curatedDatabaseName}/*`,
          }),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'UseLakeAndPipelineKeys',
        actions: ['kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'],
        resources: [data.lakeKey.keyArn, pipelineKey.keyArn],
      }),
    );
    // CreateLogStream and PutLogEvents are authorized on log-stream ARNs, so they need the
    // ':log-stream:*' suffix. A log-group ARN alone results in AccessDeniedException on write.
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'GlueLogGroups',
        actions: ['logs:CreateLogGroup'],
        resources: [
          this.formatArn({
            service: 'logs',
            resource: 'log-group',
            resourceName: '/aws-glue/*',
          }),
        ],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'GlueLogStreams',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [
          this.formatArn({
            service: 'logs',
            resource: 'log-group',
            resourceName: '/aws-glue/*:log-stream:*',
          }),
        ],
      }),
    );
    // Glue --enable-metrics publishes to the Glue namespace. PutMetricData does not support
    // resource-level permissions, so the namespace condition is the only narrowing available.
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'GlueMetrics',
        actions: ['cloudwatch:PutMetricData'],
        resources: ['*'],
        conditions: { StringEquals: { 'cloudwatch:namespace': 'Glue' } },
      }),
    );

    assets.silverScript.grantRead(role);
    assets.maintenanceScript.grantRead(role);
    assets.melJobsPackage.grantRead(role);
    assets.lakeSchemaJson.grantRead(role);
    return role;
  }

  private createGlueJobs(
    props: PipelineStackProps,
    securityConfiguration: string,
    glueRole: iam.Role,
    assets: ReturnType<PipelineStack['createScriptAssets']>,
  ): void {
    const commonArguments = {
      '--datalake-formats': 'iceberg',
      '--enable-auto-scaling': 'true',
      '--enable-metrics': 'true',
      '--enable-continuous-cloudwatch-log': 'true',
      '--enable-job-insights': 'true',
      '--enable-spark-ui': 'false',
      '--job-bookmark-option': 'job-bookmark-disable',
      '--extra-py-files': assets.melJobsPackage.s3ObjectUrl,
      '--extra-files': assets.lakeSchemaJson.s3ObjectUrl,
      '--catalog': 'glue_catalog',
      '--database': props.data.curatedDatabaseName,
    };

    new glue.CfnJob(this, 'SilverEtlJob', {
      name: this.silverJobName,
      role: glueRole.roleArn,
      glueVersion: '5.0',
      workerType: 'G.1X',
      numberOfWorkers: props.pipeline.glueWorkerCount,
      executionProperty: { maxConcurrentRuns: 1 },
      timeout: 60,
      securityConfiguration,
      command: {
        name: 'glueetl',
        pythonVersion: '3',
        scriptLocation: assets.silverScript.s3ObjectUrl,
      },
      defaultArguments: {
        ...commonArguments,
        '--silver-table': 'silver_events',
        '--quarantine-table': 'quarantine_events',
        '--bronze-s3-uri': `s3://${props.data.lakeBucket.bucketName}/events`,
        '--curated-s3-uri': `s3://${props.data.curatedBucket.bucketName}/iceberg`,
      },
    });

    new glue.CfnJob(this, 'IcebergMaintenanceJob', {
      name: this.maintenanceJobName,
      role: glueRole.roleArn,
      glueVersion: '5.0',
      workerType: 'G.1X',
      numberOfWorkers: props.pipeline.glueWorkerCount,
      executionProperty: { maxConcurrentRuns: 1 },
      timeout: 60,
      securityConfiguration,
      command: {
        name: 'glueetl',
        pythonVersion: '3',
        scriptLocation: assets.maintenanceScript.s3ObjectUrl,
      },
      defaultArguments: {
        ...commonArguments,
        '--table': 'silver_events',
        '--warehouse': `s3://${props.data.curatedBucket.bucketName}/iceberg`,
      },
    });
  }
}

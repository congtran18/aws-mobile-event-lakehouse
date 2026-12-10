import { LAKE_COLUMNS, LAKE_PARTITION_KEYS } from '@mel/event-contract';
import * as cdk from 'aws-cdk-lib';
import * as athena from 'aws-cdk-lib/aws-athena';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as firehose from 'aws-cdk-lib/aws-kinesisfirehose';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import type { StageConfig } from '../config.js';

export interface DataStackProps extends cdk.StackProps {
  readonly stage: StageConfig['stage'];
  readonly data: StageConfig['data'];
  readonly prefix: string;
}

/**
 * The event lake: JSON Lines in S3, delivered by Firehose, cataloged in Glue,
 * and queried by Athena through a workgroup with a scan cap.
 *
 * Partitions are `app_id` (read from each record) and `dt` (the UTC day Firehose
 * received the record). Glue partition projection computes them, so the catalog
 * needs no crawler and no `MSCK REPAIR`.
 *
 * The constructor reads as the build order. Every resource that a later step
 * needs is a public readonly field.
 */
export class DataStack extends cdk.Stack {
  readonly lakeBucket: s3.Bucket;
  readonly curatedBucket: s3.Bucket;
  readonly resultsBucket: s3.Bucket;
  readonly lakeKey: kms.Key;
  readonly resultsKey: kms.Key;
  readonly deliveryStreamName: string;
  readonly databaseName: string;
  readonly curatedDatabaseName: string;
  readonly workGroupName: string;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const removalPolicy = props.data.retainData
      ? cdk.RemovalPolicy.RETAIN
      : cdk.RemovalPolicy.DESTROY;

    this.lakeKey = this.createKey(
      'LakeKey',
      `${props.prefix} event lake encryption`,
      removalPolicy,
    );
    this.resultsKey = this.createKey(
      'ResultsKey',
      `${props.prefix} Athena results encryption`,
      removalPolicy,
    );

    const accessLogs = this.createAccessLogsBucket(props, removalPolicy);
    this.lakeBucket = this.createLakeBucket(props, removalPolicy, accessLogs);
    this.curatedBucket = this.createCuratedBucket(props, removalPolicy, accessLogs);
    this.resultsBucket = this.createResultsBucket(props, removalPolicy, accessLogs);

    const deliveryLogs = new logs.LogGroup(this, 'DeliveryLogs', {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy,
    });
    this.deliveryStreamName = this.createDeliveryStream(props, deliveryLogs);

    this.databaseName = `${props.prefix.replace(/-/g, '_')}_lake`;
    this.curatedDatabaseName = `${props.prefix.replace(/-/g, '_')}_curated`;
    this.createCatalog(props);
    this.workGroupName = this.createWorkGroup(props);

    cdk.Validations.of(this).acknowledge({
      id: 'AwsSolutions-IAM5',
      reason:
        'Object-level wildcards are limited to the events/* and errors/* prefixes of the lake bucket. Firehose names objects itself, so the prefix wildcard is the narrowest valid scope. Bucket-level grants are explicit and TLS is enforced by the bucket policy.',
    });

    new cdk.CfnOutput(this, 'DeliveryStreamName', { value: this.deliveryStreamName });
    new cdk.CfnOutput(this, 'AthenaWorkGroup', { value: this.workGroupName });
    new cdk.CfnOutput(this, 'CuratedBucketName', { value: this.curatedBucket.bucketName });
  }

  private createKey(id: string, description: string, removalPolicy: cdk.RemovalPolicy): kms.Key {
    return new kms.Key(this, id, { description, enableKeyRotation: true, removalPolicy });
  }

  /** S3 server access logs cannot use SSE-KMS targets, so this bucket uses S3-managed keys. */
  private createAccessLogsBucket(
    props: DataStackProps,
    removalPolicy: cdk.RemovalPolicy,
  ): s3.Bucket {
    return new s3.Bucket(this, 'AccessLogs', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy,
      autoDeleteObjects: !props.data.retainData,
      lifecycleRules: [{ expiration: cdk.Duration.days(365) }],
    });
  }

  private createLakeBucket(
    props: DataStackProps,
    removalPolicy: cdk.RemovalPolicy,
    accessLogs: s3.Bucket,
  ): s3.Bucket {
    return new s3.Bucket(this, 'LakeBucket', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.lakeKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'lake/',
      removalPolicy,
      autoDeleteObjects: !props.data.retainData,
      lifecycleRules: [
        {
          noncurrentVersionExpiration: cdk.Duration.days(90),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
        // The lake is the product, so events are kept. Cold partitions move to a cheaper class.
        // Intelligent-Tiering, not STANDARD_IA: STANDARD_IA bills every object as at least 128 KB,
        // and Firehose writes many small files in low-traffic partitions. Intelligent-Tiering has no
        // minimum billable size. Objects under 128 KB stay in the frequent tier and are not monitored.
        // Both tiers read in milliseconds, so Athena queries need no restore step.
        {
          id: 'events-to-intelligent-tiering',
          prefix: 'events/',
          transitions: [
            {
              storageClass: s3.StorageClass.INTELLIGENT_TIERING,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
        },
        // Failed deliveries are for investigation. After 30 days they are noise and cost.
        {
          id: 'expire-delivery-errors',
          prefix: 'errors/',
          expiration: cdk.Duration.days(30),
        },
      ],
    });
  }

  private createCuratedBucket(
    props: DataStackProps,
    removalPolicy: cdk.RemovalPolicy,
    accessLogs: s3.Bucket,
  ): s3.Bucket {
    return new s3.Bucket(this, 'CuratedBucket', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.lakeKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'curated/',
      removalPolicy,
      autoDeleteObjects: !props.data.retainData,
      // Iceberg manages snapshot expiration and compaction on silver/ and gold/.
      // No age-based expiration on iceberg/ prefixes: S3 would delete data and metadata files that
      // the table still references, and readers would fail with FileNotFoundException. Quarantine
      // retention is an Iceberg DELETE plus expire_snapshots, run by the maintenance job.
      lifecycleRules: [
        {
          noncurrentVersionExpiration: cdk.Duration.days(30),
          abortIncompleteMultipartUploadAfter: cdk.Duration.days(1),
        },
      ],
    });
  }

  private createResultsBucket(
    props: DataStackProps,
    removalPolicy: cdk.RemovalPolicy,
    accessLogs: s3.Bucket,
  ): s3.Bucket {
    return new s3.Bucket(this, 'ResultsBucket', {
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: this.resultsKey,
      bucketKeyEnabled: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      serverAccessLogsBucket: accessLogs,
      serverAccessLogsPrefix: 'results/',
      removalPolicy,
      autoDeleteObjects: !props.data.retainData,
      // Athena results are cache-like. Expiring them after a week limits data exposure and cost.
      lifecycleRules: [{ expiration: cdk.Duration.days(7) }],
    });
  }

  /** Firehose role: the events and errors prefixes only, with explicit statements instead of grant helpers. */
  private createFirehoseRole(deliveryLogs: logs.LogGroup): iam.Role {
    const role = new iam.Role(this, 'FirehoseRole', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
      description: 'Lets Firehose write the event lake. Scoped to the events prefix only.',
    });
    // The grant helpers emit wildcard actions such as s3:Abort* and kms:ReEncrypt*.
    const statements = [
      new iam.PolicyStatement({
        sid: 'WriteLakeObjects',
        actions: ['s3:PutObject', 's3:AbortMultipartUpload', 's3:GetObject'],
        resources: [
          `${this.lakeBucket.bucketArn}/events/*`,
          `${this.lakeBucket.bucketArn}/errors/*`,
        ],
      }),
      new iam.PolicyStatement({
        sid: 'InspectLakeBucket',
        actions: ['s3:GetBucketLocation', 's3:ListBucket', 's3:ListBucketMultipartUploads'],
        resources: [this.lakeBucket.bucketArn],
      }),
      new iam.PolicyStatement({
        sid: 'UseLakeKey',
        actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
        resources: [this.lakeKey.keyArn],
      }),
    ];
    for (const statement of statements) {
      role.addToPolicy(statement);
    }
    deliveryLogs.grantWrite(role);
    return role;
  }

  /**
   * The Firehose stream. Dynamic partitioning takes `app_id` from each record
   * with a JQ query. `dt` comes from Firehose's timestamp namespace, which is the
   * UTC arrival time of the oldest record in the object. Late events therefore
   * land in the day they reached the lake.
   */
  private createDeliveryStream(props: DataStackProps, deliveryLogs: logs.LogGroup): string {
    const firehoseRole = this.createFirehoseRole(deliveryLogs);
    const name = `${props.prefix}-events`;

    const stream = new firehose.CfnDeliveryStream(this, 'EventsStream', {
      deliveryStreamName: name,
      deliveryStreamType: 'DirectPut',
      deliveryStreamEncryptionConfigurationInput: {
        keyType: 'CUSTOMER_MANAGED_CMK',
        keyArn: this.lakeKey.keyArn,
      },
      extendedS3DestinationConfiguration: {
        bucketArn: this.lakeBucket.bucketArn,
        roleArn: firehoseRole.roleArn,
        prefix: 'events/app_id=!{partitionKeyFromQuery:app_id}/dt=!{timestamp:yyyy-MM-dd}/',
        errorOutputPrefix: 'errors/!{firehose:error-output-type}/dt=!{timestamp:yyyy-MM-dd}/',
        dynamicPartitioningConfiguration: { enabled: true },
        processingConfiguration: {
          enabled: true,
          // Order matters. Ingest packs several JSON lines into one Firehose record, so the
          // record must be split first (RecordDeAggregation), then partitioned by app_id
          // (MetadataExtraction), then given a newline per event (AppendDelimiterToRecord).
          // Without the split, Firehose would write the whole record as one unparseable line.
          processors: [
            {
              type: 'RecordDeAggregation',
              parameters: [{ parameterName: 'SubRecordType', parameterValue: 'JSON' }],
            },
            {
              type: 'MetadataExtraction',
              parameters: [
                { parameterName: 'MetadataExtractionQuery', parameterValue: '{app_id: .app_id}' },
                { parameterName: 'JsonParsingEngine', parameterValue: 'JQ-1.6' },
              ],
            },
            // Deaggregation strips the newlines between events. The JsonSerDe needs one event per line.
            { type: 'AppendDelimiterToRecord' },
          ],
        },
        bufferingHints: { intervalInSeconds: 300, sizeInMBs: 64 },
        compressionFormat: 'GZIP',
        encryptionConfiguration: {
          kmsEncryptionConfig: { awskmsKeyArn: this.lakeKey.keyArn },
        },
        cloudWatchLoggingOptions: {
          enabled: true,
          logGroupName: deliveryLogs.logGroupName,
          logStreamName: 'lake-delivery',
        },
      },
    });
    stream.node.addDependency(firehoseRole);
    return name;
  }

  /**
   * Glue table over the lake. Columns come from the event contract, so the
   * table cannot drift from the schema the ingest service validates.
   */
  private createCatalog(props: DataStackProps): void {
    const database = new glue.CfnDatabase(this, 'LakeDatabase', {
      catalogId: this.account,
      databaseInput: { name: this.databaseName },
    });

    new glue.CfnDatabase(this, 'CuratedDatabase', {
      catalogId: this.account,
      databaseInput: {
        name: this.curatedDatabaseName,
        description: 'Apache Iceberg Silver, Quarantine, and Gold analytics tables.',
      },
    });

    new glue.CfnTable(this, 'EventsTable', {
      catalogId: this.account,
      databaseName: database.ref,
      tableInput: {
        name: 'events',
        tableType: 'EXTERNAL_TABLE',
        partitionKeys: LAKE_PARTITION_KEYS.map((name) => ({ name, type: 'string' })),
        parameters: {
          classification: 'json',
          compressionType: 'gzip',
          // A malformed line becomes a NULL row instead of failing every query that touches its partition.
          'ignore.malformed.json': 'true',
          // Partition projection: Athena derives partitions from these rules, so no crawler or repair job is needed.
          'projection.enabled': 'true',
          'projection.app_id.type': 'injected',
          'projection.dt.type': 'date',
          'projection.dt.format': 'yyyy-MM-dd',
          'projection.dt.range': `${props.data.lakeStartDate},NOW`,
          'projection.dt.interval': '1',
          'projection.dt.interval.unit': 'DAYS',
          'storage.location.template': `s3://${this.lakeBucket.bucketName}/events/app_id=\${app_id}/dt=\${dt}/`,
        },
        storageDescriptor: {
          location: `s3://${this.lakeBucket.bucketName}/events/`,
          columns: LAKE_COLUMNS.map((column) => ({ name: column.name, type: column.type })),
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          serdeInfo: {
            serializationLibrary: 'org.openx.data.jsonserde.JsonSerDe',
          },
        },
      },
    });
  }

  /** Workgroup with a hard bytes-scanned ceiling and results encrypted with the results key. */
  private createWorkGroup(props: DataStackProps): string {
    const name = `${props.prefix}-analytics`;
    new athena.CfnWorkGroup(this, 'AnalyticsWorkGroup', {
      name,
      recursiveDeleteOption: !props.data.retainData,
      workGroupConfiguration: {
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: true,
        // A hard ceiling on bytes read per query. A bad WHERE clause costs at most this much.
        bytesScannedCutoffPerQuery: props.data.athenaBytesScanCutoff,
        engineVersion: { selectedEngineVersion: 'AUTO' },
        resultConfiguration: {
          outputLocation: `s3://${this.resultsBucket.bucketName}/results/`,
          encryptionConfiguration: {
            encryptionOption: 'SSE_KMS',
            kmsKey: this.resultsKey.keyArn,
          },
        },
      },
    });
    return name;
  }
}

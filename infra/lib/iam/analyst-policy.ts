import * as iam from 'aws-cdk-lib/aws-iam';

/** Resource identifiers the analyst role needs. Plain strings, so tests can pass fake ARNs. */
export interface AnalystResourceRefs {
  readonly workGroupArn: string;
  readonly catalogArn: string;
  readonly databaseArn: string;
  readonly tablesArn: string;
  readonly curatedDatabaseArn: string;
  readonly curatedTablesArn: string;
  readonly lakeBucketArn: string;
  readonly curatedBucketArn: string;
  readonly resultsBucketArn: string;
  readonly lakeKeyArn: string;
  readonly resultsKeyArn: string;
}

/**
 * Permissions for the analyst-api pod. Read-only on the lake, write only to the
 * results prefix, and Athena only in its own workgroup. Each statement has a Sid
 * so a reviewer can see what it grants and why.
 */
export function analystPolicyStatements(refs: AnalystResourceRefs): iam.PolicyStatement[] {
  return [
    new iam.PolicyStatement({
      sid: 'AthenaQueries',
      actions: [
        'athena:StartQueryExecution',
        'athena:GetQueryExecution',
        'athena:GetQueryResults',
        'athena:StopQueryExecution',
        'athena:GetWorkGroup',
      ],
      resources: [refs.workGroupArn],
    }),
    new iam.PolicyStatement({
      sid: 'GlueCatalogRead',
      actions: [
        'glue:GetDatabase',
        'glue:GetTable',
        'glue:GetTables',
        'glue:GetPartition',
        'glue:GetPartitions',
      ],
      resources: [
        refs.catalogArn,
        refs.databaseArn,
        refs.tablesArn,
        refs.curatedDatabaseArn,
        refs.curatedTablesArn,
      ],
    }),
    new iam.PolicyStatement({
      sid: 'LakeReadEventsPrefixOnly',
      actions: ['s3:GetObject'],
      resources: [
        `${refs.lakeBucketArn}/events/*`,
        `${refs.curatedBucketArn}/iceberg/*`,
        `${refs.curatedBucketArn}/gold/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: 'LakeListEventsPrefixOnly',
      actions: ['s3:ListBucket'],
      resources: [refs.lakeBucketArn],
      conditions: { StringLike: { 's3:prefix': ['events/*'] } },
    }),
    new iam.PolicyStatement({
      sid: 'CuratedListIcebergPrefixesOnly',
      actions: ['s3:ListBucket'],
      resources: [refs.curatedBucketArn],
      conditions: { StringLike: { 's3:prefix': ['iceberg/*', 'gold/*'] } },
    }),
    new iam.PolicyStatement({
      sid: 'AthenaResultsReadWrite',
      actions: ['s3:GetObject', 's3:PutObject'],
      resources: [`${refs.resultsBucketArn}/results/*`],
    }),
    new iam.PolicyStatement({
      sid: 'AthenaResultsLocate',
      actions: ['s3:GetBucketLocation'],
      resources: [refs.resultsBucketArn],
    }),
    new iam.PolicyStatement({
      sid: 'DecryptLake',
      actions: ['kms:Decrypt'],
      resources: [refs.lakeKeyArn],
    }),
    new iam.PolicyStatement({
      sid: 'EncryptResults',
      actions: ['kms:Decrypt', 'kms:GenerateDataKey'],
      resources: [refs.resultsKeyArn],
    }),
  ];
}

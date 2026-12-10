import { LAKE_COLUMNS } from '@mel/event-contract';
import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { synthesize } from './helpers.js';

describe('data stack (sandbox)', () => {
  const { templates } = synthesize('sandbox');

  it('blocks all public access on every bucket', () => {
    templates.data.resourceCountIs('AWS::S3::Bucket', 3);
    templates.data.resourcePropertiesCountIs(
      'AWS::S3::Bucket',
      {
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      },
      3,
    );
  });

  it('encrypts the lake with a customer-managed KMS key and versions it', () => {
    templates.data.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: Match.objectLike({
        ServerSideEncryptionConfiguration: Match.arrayWith([
          Match.objectLike({
            ServerSideEncryptionByDefault: Match.objectLike({ SSEAlgorithm: 'aws:kms' }),
          }),
        ]),
      }),
      VersioningConfiguration: { Status: 'Enabled' },
    });
  });

  it('keeps Firehose encrypted with the lake key', () => {
    templates.data.hasResourceProperties('AWS::KinesisFirehose::DeliveryStream', {
      DeliveryStreamType: 'DirectPut',
      DeliveryStreamEncryptionConfigurationInput: { KeyType: 'CUSTOMER_MANAGED_CMK' },
    });
  });

  it('partitions the lake by app_id from the record and by arrival date', () => {
    templates.data.hasResourceProperties('AWS::KinesisFirehose::DeliveryStream', {
      ExtendedS3DestinationConfiguration: Match.objectLike({
        Prefix: Match.stringLikeRegexp(
          'app_id=!\\{partitionKeyFromQuery:app_id\\}/dt=!\\{timestamp:yyyy-MM-dd\\}/',
        ),
        DynamicPartitioningConfiguration: { Enabled: true },
        CompressionFormat: 'GZIP',
        ProcessingConfiguration: Match.objectLike({
          Enabled: true,
          // Exact order: deaggregate, then partition, then delimit. Changing it breaks the lake.
          Processors: [
            Match.objectLike({
              Type: 'RecordDeAggregation',
              Parameters: [{ ParameterName: 'SubRecordType', ParameterValue: 'JSON' }],
            }),
            Match.objectLike({
              Type: 'MetadataExtraction',
              Parameters: Match.arrayWith([
                { ParameterName: 'JsonParsingEngine', ParameterValue: 'JQ-1.6' },
              ]),
            }),
            Match.objectLike({ Type: 'AppendDelimiterToRecord' }),
          ],
        }),
      }),
    });
  });

  it('uses Glue partition projection so no crawler or repair job is needed', () => {
    templates.data.hasResourceProperties('AWS::Glue::Table', {
      TableInput: Match.objectLike({
        Parameters: Match.objectLike({
          'projection.enabled': 'true',
          'projection.app_id.type': 'injected',
          'projection.dt.type': 'date',
          'projection.dt.format': 'yyyy-MM-dd',
        }),
        PartitionKeys: [
          { Name: 'app_id', Type: 'string' },
          { Name: 'dt', Type: 'string' },
        ],
      }),
    });
  });

  it('tells the JSON SerDe to skip malformed lines instead of failing the query', () => {
    templates.data.hasResourceProperties('AWS::Glue::Table', {
      TableInput: Match.objectLike({
        Parameters: Match.objectLike({ 'ignore.malformed.json': 'true' }),
      }),
    });
  });

  it('moves events to Intelligent-Tiering after 30 days and expires delivery errors after 30 days', () => {
    // Intelligent-Tiering, not STANDARD_IA: STANDARD_IA bills small Firehose files at 128 KB each.
    templates.data.hasResourceProperties('AWS::S3::Bucket', {
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({
            Id: 'events-to-intelligent-tiering',
            Prefix: 'events/',
            Status: 'Enabled',
            Transitions: [{ StorageClass: 'INTELLIGENT_TIERING', TransitionInDays: 30 }],
          }),
          Match.objectLike({
            Id: 'expire-delivery-errors',
            Prefix: 'errors/',
            ExpirationInDays: 30,
          }),
        ]),
      },
    });
  });

  it('declares the properties column as a map so nested values survive the SerDe', () => {
    templates.data.hasResourceProperties('AWS::Glue::Table', {
      TableInput: Match.objectLike({
        StorageDescriptor: Match.objectLike({
          Columns: Match.arrayWith([{ Name: 'properties', Type: 'map<string,string>' }]),
        }),
      }),
    });
  });

  it('caps bytes scanned per Athena query in an enforced workgroup', () => {
    templates.data.hasResourceProperties('AWS::Athena::WorkGroup', {
      WorkGroupConfiguration: Match.objectLike({
        BytesScannedCutoffPerQuery: 1_000_000_000,
        EnforceWorkGroupConfiguration: true,
        ResultConfiguration: Match.objectLike({
          EncryptionConfiguration: Match.objectLike({ EncryptionOption: 'SSE_KMS' }),
        }),
      }),
    });
  });

  it('builds the Glue columns from the event contract, so the table cannot drift from the schema', () => {
    const tables = Object.values(templates.data.findResources('AWS::Glue::Table'));
    const [table] = tables as {
      Properties: { TableInput: { StorageDescriptor: { Columns: unknown } } };
    }[];
    expect(table?.Properties.TableInput.StorageDescriptor.Columns).toEqual(
      LAKE_COLUMNS.map((column) => ({ Name: column.name, Type: column.type })),
    );
  });
});

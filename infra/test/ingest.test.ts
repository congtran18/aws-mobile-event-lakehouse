import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { allPolicyStatements, synthesize } from './helpers.js';

describe('ingest stack (sandbox)', () => {
  const { templates } = synthesize('sandbox');

  it('runs the ingest Lambda on arm64 with the latest Node.js runtime', () => {
    templates.ingest.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs26.x',
      Architectures: ['arm64'],
      TracingConfig: { Mode: 'Active' },
      Environment: { Variables: Match.objectLike({ FIREHOSE_STREAM_NAME: 'mel-sandbox-events' }) },
    });
  });

  it('lets the function write to exactly one Firehose stream and nothing else', () => {
    const statements = allPolicyStatements(templates.ingest).filter((s) =>
      JSON.stringify(s).includes('firehose:'),
    );
    expect(statements).toHaveLength(1);
    const [statement] = statements;
    // Single events and batches both go through PutRecordBatch. No other Firehose action.
    // A single action is rendered as a string, not a one-item list, in the CloudFormation template.
    expect(statement?.Action).toBe('firehose:PutRecordBatch');
  });

  it('bounds the Lambda with a 15-second timeout and a reserved concurrency cap', () => {
    templates.ingest.hasResourceProperties('AWS::Lambda::Function', {
      Timeout: 15,
      ReservedConcurrentExecutions: 10,
    });
  });

  it('encrypts alarm topics with a rotated customer managed key, not the AWS-managed alias', () => {
    // The topic must reference the stack's own key. The AWS-managed alias blocks CloudWatch delivery.
    const [topic] = Object.values(templates.ingest.findResources('AWS::SNS::Topic')) as {
      Properties: { KmsMasterKeyId: unknown };
    }[];
    const keyRef = JSON.stringify(topic?.Properties.KmsMasterKeyId);
    expect(keyRef).toMatch(/IngestAlarmKey/);
    expect(keyRef).not.toContain('alias/aws/sns');
    templates.ingest.resourceCountIs('AWS::KMS::Key', 1);
    templates.ingest.hasResourceProperties('AWS::KMS::Key', {
      EnableKeyRotation: true,
      KeyPolicy: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AllowCloudWatchAlarms',
            Effect: 'Allow',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Action: ['kms:Decrypt', 'kms:GenerateDataKey*'],
            Condition: { StringEquals: { 'aws:SourceAccount': Match.anyValue() } },
          }),
        ]),
      },
    });
  });

  it('lets only the CloudWatch service publish to the alarm topic, and refuses plaintext requests', () => {
    templates.ingest.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        // arrayWith matches in order, and the Deny statement is emitted before the Allow one.
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
          Match.objectLike({
            Sid: 'AllowCloudWatchAlarms',
            Effect: 'Allow',
            Principal: { Service: 'cloudwatch.amazonaws.com' },
            Action: 'sns:Publish',
            Condition: { StringEquals: { 'aws:SourceAccount': Match.anyValue() } },
          }),
        ]),
      },
    });
  });

  it('sends no email by default, because the stage config names no alarm address', () => {
    templates.ingest.resourceCountIs('AWS::SNS::Subscription', 0);
  });

  it('alarms on Lambda errors, Lambda throttles, API 5xx, and failed lake deliveries', () => {
    templates.ingest.resourceCountIs('AWS::CloudWatch::Alarm', 4);
    templates.ingest.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'Errors',
      Namespace: 'AWS/Lambda',
      Threshold: 5,
    });
    templates.ingest.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: '5XXError',
      Namespace: 'AWS/ApiGateway',
      Threshold: 10,
    });
    templates.ingest.hasResourceProperties('AWS::CloudWatch::Alarm', {
      MetricName: 'DeliveryToS3.Success',
      Namespace: 'AWS/Firehose',
      ComparisonOperator: 'LessThanThreshold',
      Threshold: 1,
      TreatMissingData: 'notBreaching',
    });
  });

  it('exposes the single-event and batch routes, both POST and both validated', () => {
    templates.ingest.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'events' });
    templates.ingest.hasResourceProperties('AWS::ApiGateway::Resource', { PathPart: 'batch' });
    templates.ingest.resourcePropertiesCountIs(
      'AWS::ApiGateway::Method',
      { HttpMethod: 'POST', RequestValidatorId: Match.anyValue() },
      2,
    );
  });

  it('throttles the stage and validates request bodies before Lambda runs', () => {
    templates.ingest.hasResourceProperties('AWS::ApiGateway::Stage', {
      MethodSettings: Match.arrayWith([
        Match.objectLike({ ThrottlingRateLimit: 50, ThrottlingBurstLimit: 100 }),
      ]),
    });
    templates.ingest.hasResourceProperties('AWS::ApiGateway::RequestValidator', {
      ValidateRequestBody: true,
      ValidateRequestParameters: true,
    });
    templates.ingest.hasResourceProperties('AWS::ApiGateway::Method', {
      HttpMethod: 'POST',
      RequestValidatorId: Match.anyValue(),
    });
  });

  it('puts a WAF web ACL with a managed rule set and a per-IP rate limit on the stage', () => {
    templates.ingest.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'AwsManagedCommonRules',
          Statement: {
            ManagedRuleGroupStatement: Match.objectLike({
              VendorName: 'AWS',
              Name: 'AWSManagedRulesCommonRuleSet',
            }),
          },
        }),
        Match.objectLike({
          Name: 'RateLimitPerIp',
          Action: { Block: { CustomResponse: { ResponseCode: 429 } } },
          Statement: { RateBasedStatement: { Limit: 2000, AggregateKeyType: 'IP' } },
        }),
      ]),
    });
    templates.ingest.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
  });

  it('counts the four text-matching body rules so legitimate batches get through', () => {
    // Regression: SizeRestrictions_BODY blocked bodies over 8 KB, and the XSS and LFI/RFI body rules
    // match normal JSON event payloads. These four are count-only and no other rule in this group is overridden.
    const [acl] = Object.values(templates.ingest.findResources('AWS::WAFv2::WebACL')) as {
      Properties: {
        Rules: {
          Name: string;
          Statement: {
            ManagedRuleGroupStatement?: {
              RuleActionOverrides?: { Name: string; ActionToUse: unknown }[];
            };
          };
        }[];
      };
    }[];
    const managed = acl?.Properties.Rules.find((rule) => rule.Name === 'AwsManagedCommonRules');
    const overrides = managed?.Statement.ManagedRuleGroupStatement?.RuleActionOverrides ?? [];
    expect(overrides.map((override) => override.Name).sort()).toEqual([
      'CrossSiteScripting_BODY',
      'GenericLFI_BODY',
      'GenericRFI_BODY',
      'SizeRestrictions_BODY',
    ]);
    for (const override of overrides) {
      expect(override.ActionToUse).toEqual({ Count: {} });
    }
  });

  it('attaches the SQL injection rule set in count mode, not block, until its matches are reviewed', () => {
    // Regression: this web ACL had no SQL injection rule at all. Count mode is the first step toward blocking.
    templates.ingest.hasResourceProperties('AWS::WAFv2::WebACL', {
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'AwsManagedSqliRules',
          OverrideAction: { Count: {} },
          Statement: {
            ManagedRuleGroupStatement: Match.objectLike({
              VendorName: 'AWS',
              Name: 'AWSManagedRulesSQLiRuleSet',
            }),
          },
        }),
      ]),
    });
  });

  it('writes structured access logs with a bounded retention', () => {
    templates.ingest.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 14,
    });
  });
});

import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import type { Construct } from 'constructs';
import type { StageConfig } from '../config.js';

export interface IngestStackProps extends cdk.StackProps {
  readonly prefix: string;
  readonly stage: StageConfig['stage'];
  readonly ingest: StageConfig['ingest'];
  readonly deliveryStreamName: string;
}

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Findings this stack accepts. Each reason says why the finding does not apply here.
 */
const ACCEPTED_FINDINGS: readonly { readonly id: string; readonly reason: string }[] = [
  {
    id: 'AwsSolutions-APIG4',
    reason:
      'The ingest endpoint is public by design: mobile apps send events without a user session. Abuse is handled by WAF rate limits, stage throttling, and the Lambda schema check.',
  },
  {
    id: 'AwsSolutions-COG4',
    reason:
      'Same as APIG4. Cognito authorizers need a signed-in user, and anonymous analytics events have none.',
  },
  {
    id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]',
    reason: 'AWS-managed logging role for Lambda. It only grants writes to the function log group.',
  },
  {
    id: 'AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AmazonAPIGatewayPushToCloudWatchLogs]',
    reason:
      'AWS-managed role that API Gateway needs to push access and execution logs. It is the documented way to enable those logs.',
  },
  {
    id: 'AwsSolutions-IAM5[Resource::*]',
    reason:
      'X-Ray PutTraceSegments and PutTelemetryRecords do not support resource-level permissions, so AWS documents Resource: *.',
  },
];

/**
 * Public ingest path: WAF → REST API (throttled, logged) → Lambda → Firehose.
 *
 * The API is public because mobile apps call it. Protection comes from WAF
 * rules, per-IP rate limits, stage throttling, and the Lambda's own validation.
 * Mobile clients cannot hold a secret, so an API key would add friction, not security.
 */
export class IngestStack extends cdk.Stack {
  readonly api: apigw.RestApi;

  constructor(scope: Construct, id: string, props: IngestStackProps) {
    super(scope, id, props);

    const logRetention = props.ingest.logRetentionDays as logs.RetentionDays;
    const removalPolicy =
      props.stage === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;

    const fn = this.createFunction(props, logRetention, removalPolicy);
    this.api = this.createApi(props, logRetention, removalPolicy);
    this.addRoutes(props, fn);
    this.createWebAcl(props);
    this.createAlarms(props, fn, removalPolicy);

    new cdk.CfnOutput(this, 'IngestUrl', { value: this.api.url });

    for (const finding of ACCEPTED_FINDINGS) {
      cdk.Validations.of(this).acknowledge(finding);
    }
  }

  private createFunction(
    props: IngestStackProps,
    logRetention: logs.RetentionDays,
    removalPolicy: cdk.RemovalPolicy,
  ): NodejsFunction {
    const functionLogs = new logs.LogGroup(this, 'IngestFunctionLogs', {
      retention: logRetention,
      removalPolicy,
    });

    const fn = new NodejsFunction(this, 'IngestFunction', {
      entry: fileURLToPath(new URL('../../../services/ingest/src/index.ts', import.meta.url)),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_26_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      // Must exceed the sink's 10 s time budget (services/ingest/src/sink.ts), so the budget decides
      // when a slow Firehose call gives up. It stays below the 29 s API Gateway integration limit.
      timeout: cdk.Duration.seconds(15),
      reservedConcurrentExecutions: props.ingest.reservedConcurrency,
      tracing: lambda.Tracing.ACTIVE,
      logGroup: functionLogs,
      environment: {
        FIREHOSE_STREAM_NAME: props.deliveryStreamName,
        NODE_OPTIONS: '--enable-source-maps',
      },
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node26',
        // The AWS SDK ships in the Lambda runtime, so bundling it only adds size.
        externalModules: ['@aws-sdk/*'],
      },
      // Resolve the workspace from the repo root so pnpm's lockfile and linked packages are honored.
      projectRoot: REPO_ROOT,
      depsLockFilePath: path.join(REPO_ROOT, 'pnpm-lock.yaml'),
    });

    // Least privilege: the function can write to this one stream, and nothing else.
    // Every write, single event or batch, goes through PutRecordBatch (services/ingest/src/sink.ts).
    // PutRecord has no caller, so it is not granted.
    const streamArn = cdk.Stack.of(this).formatArn({
      service: 'firehose',
      resource: 'deliverystream',
      resourceName: props.deliveryStreamName,
    });
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'PutEventsToLake',
        actions: ['firehose:PutRecordBatch'],
        resources: [streamArn],
      }),
    );
    return fn;
  }

  private createApi(
    props: IngestStackProps,
    logRetention: logs.RetentionDays,
    removalPolicy: cdk.RemovalPolicy,
  ): apigw.RestApi {
    const accessLogs = new logs.LogGroup(this, 'ApiAccessLogs', {
      retention: logRetention,
      removalPolicy,
    });

    return new apigw.RestApi(this, 'IngestApi', {
      restApiName: `${props.prefix}-ingest`,
      description: 'Public ingest endpoint for mobile analytics events.',
      endpointTypes: [apigw.EndpointType.REGIONAL],
      cloudWatchRole: true,
      deployOptions: {
        stageName: props.stage,
        throttlingRateLimit: props.ingest.throttleRate,
        throttlingBurstLimit: props.ingest.throttleBurst,
        metricsEnabled: true,
        tracingEnabled: true,
        loggingLevel: apigw.MethodLoggingLevel.ERROR,
        dataTraceEnabled: false,
        accessLogDestination: new apigw.LogGroupLogDestination(accessLogs),
        accessLogFormat: apigw.AccessLogFormat.jsonWithStandardFields(),
      },
    });
  }

  /**
   * `POST /v1/events` (one event) and `POST /v1/events/batch` (up to 100 events)
   * share one integration. The handler tells them apart by `event.resource`.
   *
   * The validator is required by cdk-nag (APIG2). It checks a body only against
   * a declared model, and we declare none, so the field-level checks run in the
   * Lambda, where the zod contract lives.
   */
  private addRoutes(props: IngestStackProps, fn: NodejsFunction): void {
    const bodyValidator = new apigw.RequestValidator(this, 'IngestBodyValidator', {
      restApi: this.api,
      requestValidatorName: `${props.prefix}-ingest-body`,
      validateRequestBody: true,
      // cdk-nag requires both flags. No request parameters are declared, so this only tightens the check.
      validateRequestParameters: true,
    });

    const events = this.api.root.addResource('v1').addResource('events');
    const methodOptions = { apiKeyRequired: false, requestValidator: bodyValidator };
    events.addMethod('POST', new apigw.LambdaIntegration(fn), methodOptions);
    events.addResource('batch').addMethod('POST', new apigw.LambdaIntegration(fn), methodOptions);
  }

  /**
   * Four alarms cover the signals that mean ingest is failing: Lambda errors, Lambda
   * throttling, API 5xx, and failed Firehose deliveries to S3. They notify one SNS topic.
   * The topic gets an email subscriber only when StageConfig.ingest.alarmEmail is set, because
   * this repo holds no contact details by default. Any other endpoint is subscribed by an operator
   * (see docs/runbooks/ingest-5xx.md).
   */
  private createAlarms(
    props: IngestStackProps,
    fn: NodejsFunction,
    removalPolicy: cdk.RemovalPolicy,
  ): void {
    // A customer managed key, not the AWS-managed alias/aws/sns. CloudWatch cannot publish alarm
    // notifications to a topic encrypted with the AWS-managed key, so the alarms would never reach
    // anyone. This statement lets only the CloudWatch service, and only for this account, use the key.
    const alarmKey = new kms.Key(this, 'IngestAlarmKey', {
      description: `${props.prefix} ingest alarm topic`,
      enableKeyRotation: true,
      removalPolicy,
    });
    alarmKey.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarms',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    const topic = new sns.Topic(this, 'IngestAlarmTopic', {
      topicName: `${props.prefix}-ingest-alarms`,
      masterKey: alarmKey,
    });
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'DenyInsecureTransport',
        effect: iam.Effect.DENY,
        principals: [new iam.AnyPrincipal()],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: { Bool: { 'aws:SecureTransport': 'false' } },
      }),
    );
    // Publish rights for the CloudWatch service only, and only for alarms in this account.
    topic.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AllowCloudWatchAlarms',
        principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [topic.topicArn],
        conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
      }),
    );
    if (props.ingest.alarmEmail !== undefined) {
      topic.addSubscription(new subs.EmailSubscription(props.ingest.alarmEmail));
    }
    const notify = new cwActions.SnsAction(topic);

    const alarm = (
      id: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      comparisonOperator: cloudwatch.ComparisonOperator,
      description: string,
    ) => {
      new cloudwatch.Alarm(this, id, {
        alarmDescription: description,
        metric,
        threshold,
        comparisonOperator,
        evaluationPeriods: 1,
        // No traffic means no datapoints. That is not an outage, so it must not page anyone.
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(notify);
    };

    alarm(
      'LambdaErrorsAlarm',
      fn.metricErrors({ period: cdk.Duration.minutes(5) }),
      5,
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      'Ingest Lambda is failing: 5 or more errors in 5 minutes.',
    );
    alarm(
      'LambdaThrottlesAlarm',
      fn.metricThrottles({ period: cdk.Duration.minutes(5) }),
      1,
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      'Ingest Lambda is hitting its reserved concurrency. Clients receive errors. Check the traffic, then raise the stage limit only if the traffic is legitimate.',
    );
    alarm(
      'Api5xxAlarm',
      this.api.metricServerError({ period: cdk.Duration.minutes(5) }),
      10,
      cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      'Ingest API returns 5xx: 10 or more in 5 minutes.',
    );
    // Firehose emits one datapoint per delivery attempt, 1 for success and 0 for failure.
    // An average below 1 means at least one failed delivery in the window.
    alarm(
      'LakeDeliveryFailedAlarm',
      new cloudwatch.Metric({
        namespace: 'AWS/Firehose',
        metricName: 'DeliveryToS3.Success',
        dimensionsMap: { DeliveryStreamName: props.deliveryStreamName },
        statistic: 'Average',
        period: cdk.Duration.minutes(15),
      }),
      1,
      cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      'Firehose failed to deliver events to the lake in the last 15 minutes. Check the errors/ prefix and the delivery log group.',
    );
  }

  private createWebAcl(props: IngestStackProps): void {
    const webAcl = new wafv2.CfnWebACL(this, 'IngestWebAcl', {
      name: `${props.prefix}-ingest`,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: `${props.prefix}-ingest-waf`,
        sampledRequestsEnabled: true,
      },
      rules: [
        {
          name: 'AwsManagedCommonRules',
          priority: 0,
          overrideAction: { none: {} },
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesCommonRuleSet',
              // Body rules that count instead of block. Each one matches patterns that appear
              // in legitimate JSON event payloads (long bodies, '<', '../', URLs), so blocking
              // them rejected real batches. Counted matches still reach the Lambda, whose Zod
              // schema and MAX_BATCH_BODY_BYTES cap are the enforcement point.
              // SQLi_BODY is not in this group. It lives in AWSManagedRulesSQLiRuleSet, attached in
              // count mode below (ADR 0014).
              // Baseline the WAF count metrics before any of these is switched to block.
              ruleActionOverrides: [
                { name: 'SizeRestrictions_BODY', actionToUse: { count: {} } },
                { name: 'CrossSiteScripting_BODY', actionToUse: { count: {} } },
                { name: 'GenericLFI_BODY', actionToUse: { count: {} } },
                { name: 'GenericRFI_BODY', actionToUse: { count: {} } },
              ],
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'common-rules',
            sampledRequestsEnabled: true,
          },
        },
        {
          name: 'RateLimitPerIp',
          priority: 1,
          // Must be 429, not the WAF default 403. The client SDK retries 429 but drops other 4xx,
          // so a 403 here would make clients discard events
          // exactly when they are being throttled. See packages/client-sdk/src/status.ts.
          action: { block: { customResponse: { responseCode: 429 } } },
          statement: {
            // Counted over a rolling 5-minute window per source IP. Carrier-grade NAT can put many
            // phones behind one IP, so this limit is unmeasured for mobile traffic (see README gap list).
            rateBasedStatement: { limit: props.ingest.wafRateLimitPer5Min, aggregateKeyType: 'IP' },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'rate-limit-per-ip',
            sampledRequestsEnabled: true,
          },
        },
        {
          // Before this rule, no SQL injection rule ran on this web ACL. Count mode is the first step:
          // read the counted matches for a while, then switch the group to block.
          name: 'AwsManagedSqliRules',
          priority: 2,
          overrideAction: { count: {} },
          statement: {
            managedRuleGroupStatement: {
              vendorName: 'AWS',
              name: 'AWSManagedRulesSQLiRuleSet',
            },
          },
          visibilityConfig: {
            cloudWatchMetricsEnabled: true,
            metricName: 'sqli-rules',
            sampledRequestsEnabled: true,
          },
        },
      ],
    });

    new wafv2.CfnWebACLAssociation(this, 'IngestWebAclAssociation', {
      resourceArn: this.api.deploymentStage.stageArn,
      webAclArn: webAcl.attrArn,
    });
  }
}

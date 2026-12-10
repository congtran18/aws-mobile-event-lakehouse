import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { buildStacks } from '../lib/app-builder.js';
import { stageSettings } from '../lib/config.js';

/**
 * Prod settings are never deployed by the tests, because prod needs a real
 * GitOps repo URL. These tests synthesize the prod shape with the real settings
 * and check the properties that must differ from sandbox: three NAT gateways,
 * interface endpoints, and retained data on delete.
 */
describe('prod stage shape', () => {
  const app = new cdk.App();
  const stacks = buildStacks(app, 'prod', stageSettings('prod'));
  const network = Template.fromStack(stacks.network);
  const data = Template.fromStack(stacks.data);
  const ingest = Template.fromStack(stacks.ingest);
  const platform = Template.fromStack(stacks.platform);
  const pipeline = Template.fromStack(stacks.pipeline);

  it('runs one NAT gateway per availability zone', () => {
    network.resourceCountIs('AWS::EC2::NatGateway', 3);
  });

  it('adds interface endpoints so AWS API traffic skips NAT data charges', () => {
    network.hasResourceProperties('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Interface' });
  });

  it('adds the ECR, STS, and EKS Auth endpoints, the last one for Pod Identity', () => {
    // ECR API, ECR Docker, STS, and EKS Auth. The S3 gateway endpoint is not an interface endpoint.
    network.resourcePropertiesCountIs('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Interface' }, 4);
  });

  it('retains the lake and results buckets when the stack is deleted', () => {
    const buckets = data.findResources('AWS::S3::Bucket');
    const retained = Object.values(buckets).filter((b) => b.DeletionPolicy === 'Retain');
    // Lake and results are retained. The access-log bucket is not, but it holds only logs.
    expect(retained.length).toBeGreaterThanOrEqual(2);
  });

  it('retains the KMS keys that encrypt the lake and the EKS secrets', () => {
    data.hasResource('AWS::KMS::Key', { DeletionPolicy: 'Retain' });
    platform.hasResource('AWS::KMS::Key', { DeletionPolicy: 'Retain' });
  });

  it('keeps 90 days of ingest logs', () => {
    ingest.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 90 });
  });

  it('names the Athena workgroup and Glue database after the prod stage', () => {
    data.hasResourceProperties('AWS::Athena::WorkGroup', { Name: 'mel-prod-analytics' });
    data.hasResourceProperties('AWS::Glue::Database', {
      DatabaseInput: { Name: 'mel_prod_lake' },
    });
  });

  it('runs three system nodes at minimum on the EKS cluster', () => {
    platform.hasResourceProperties('AWS::EKS::Nodegroup', {
      ScalingConfig: Match.objectLike({ MinSize: 3 }),
    });
  });

  it('allocates five Glue workers and retains the pipeline KMS key in prod', () => {
    pipeline.hasResourceProperties('AWS::Glue::Job', {
      Name: 'mel-prod-silver-etl',
      NumberOfWorkers: 5,
    });
    pipeline.hasResource('AWS::KMS::Key', { DeletionPolicy: 'Retain' });
  });
});

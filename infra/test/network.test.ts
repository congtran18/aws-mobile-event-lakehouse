import { Match } from 'aws-cdk-lib/assertions';
import { describe, it } from 'vitest';
import { synthesize } from './helpers.js';

describe('network stack (sandbox)', () => {
  const { templates } = synthesize('sandbox');

  it('spans three availability zones with public and private subnets', () => {
    templates.network.resourceCountIs('AWS::EC2::Subnet', 6);
    templates.network.resourcePropertiesCountIs(
      'AWS::EC2::Subnet',
      { MapPublicIpOnLaunch: true },
      3,
    );
  });

  it('uses one NAT gateway in sandbox to keep cost low', () => {
    templates.network.resourceCountIs('AWS::EC2::NatGateway', 1);
  });

  it('records all VPC traffic in flow logs', () => {
    templates.network.resourceCountIs('AWS::EC2::FlowLog', 1);
    templates.network.hasResourceProperties('AWS::EC2::FlowLog', {
      TrafficType: 'ALL',
    });
  });

  it('sends flow logs to CloudWatch with the stage retention, not the two-year default', () => {
    templates.network.hasResourceProperties('AWS::EC2::FlowLog', {
      LogDestinationType: 'cloud-watch-logs',
    });
    templates.network.hasResourceProperties('AWS::Logs::LogGroup', {
      RetentionInDays: 14,
    });
  });

  it('routes S3 through a free gateway endpoint instead of NAT', () => {
    templates.network.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      VpcEndpointType: 'Gateway',
    });
  });
});

describe('network stack with interface endpoints (prod)', () => {
  const { templates } = synthesize('prod');

  it('opens endpoint HTTPS only to the literal VPC CIDR, never to a CIDR token', () => {
    // Regression: the default endpoint rule read vpc.vpcCidrBlock, a token that cdk-nag cannot check (EC23).
    templates.network.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: 'HTTPS from inside the VPC to interface endpoints',
      SecurityGroupIngress: [
        Match.objectLike({ CidrIp: '10.40.0.0/16', FromPort: 443, ToPort: 443 }),
      ],
    });
  });
});

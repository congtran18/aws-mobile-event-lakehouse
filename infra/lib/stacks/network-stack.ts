import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import type { StageConfig } from '../config.js';

export interface NetworkStackProps extends cdk.StackProps {
  readonly network: StageConfig['network'];
}

/**
 * Shared network for the platform. Nodes and pods live in private subnets. Only
 * load balancers get public subnets. Flow logs are on by default, because
 * "which traffic reached what" is the first question in any incident.
 */
export class NetworkStack extends cdk.Stack {
  readonly vpc: ec2.Vpc;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);

    // Flow logs are the first evidence in an incident, so they get an explicit
    // retention per stage. The group keeps its default removal policy (RETAIN), so
    // deleting a stack never deletes the traffic record.
    const flowLogGroup = new logs.LogGroup(this, 'FlowLogGroup', {
      retention: props.network.flowLogRetentionDays as logs.RetentionDays,
    });

    this.vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr(props.network.vpcCidr),
      // Explicit AZ names avoid a context lookup at synth time.
      availabilityZones: [...props.network.availabilityZones],
      natGateways: props.network.natGateways,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 20 },
        { name: 'private', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 18 },
      ],
      flowLogs: {
        main: {
          trafficType: ec2.FlowLogTrafficType.ALL,
          destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup),
        },
      },
    });

    // The S3 gateway endpoint is free and keeps lake reads off the NAT path.
    this.vpc.addGatewayEndpoint('S3Endpoint', {
      service: ec2.GatewayVpcEndpointAwsService.S3,
      subnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
    });

    if (props.network.interfaceEndpoints) {
      const privateSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
      // One explicit group for every endpoint. The default group opens 443 to vpc.vpcCidrBlock, which is
      // a CDK token at synth time, so cdk-nag cannot check it (AwsSolutions-EC23). The configured CIDR is a literal.
      const endpointSecurityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
        vpc: this.vpc,
        description: 'HTTPS from inside the VPC to interface endpoints',
      });
      endpointSecurityGroup.addIngressRule(
        ec2.Peer.ipv4(props.network.vpcCidr),
        ec2.Port.tcp(443),
        'HTTPS from the VPC',
      );
      const endpoints: [string, ec2.InterfaceVpcEndpointAwsService][] = [
        ['EcrApi', ec2.InterfaceVpcEndpointAwsService.ECR],
        ['EcrDocker', ec2.InterfaceVpcEndpointAwsService.ECR_DOCKER],
        ['Sts', ec2.InterfaceVpcEndpointAwsService.STS],
        // Pod Identity's agent calls EKS Auth to fetch credentials. On a private cluster that
        // call needs this endpoint, or it leaves through NAT.
        ['EksAuth', ec2.InterfaceVpcEndpointAwsService.EKS_AUTH],
      ];
      for (const [id, service] of endpoints) {
        this.vpc.addInterfaceEndpoint(id, {
          service,
          subnets: privateSubnets,
          privateDnsEnabled: true,
          securityGroups: [endpointSecurityGroup],
          // Turns off the automatic rule that uses the CIDR token. The explicit rule above replaces it.
          open: false,
        });
      }
    }

    new cdk.CfnOutput(this, 'VpcId', { value: this.vpc.vpcId });
  }
}

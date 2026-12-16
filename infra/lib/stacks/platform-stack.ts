import { KubectlV36Layer } from '@aws-cdk/lambda-layer-kubectl-v36';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as eks from 'aws-cdk-lib/aws-eks';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import type { Construct } from 'constructs';
import type { StageConfig } from '../config.js';
import { ANALYST_SERVICE_ACCOUNT, ANALYTICS_NAMESPACE, ARGOCD_NAMESPACE } from '../constants.js';
import {
  ARGOCD_CHART_REPO,
  CLUSTER_ADDONS_PROJECT,
  clusterAddonsProjectSpec,
  PLATFORM_PROJECT,
  platformProjectSpec,
  rootApplicationSpec,
} from '../gitops.js';
import { analystPolicyStatements } from '../iam/analyst-policy.js';
import type { DataStack } from './data-stack.js';

export interface PlatformStackProps extends cdk.StackProps {
  readonly prefix: string;
  readonly stage: StageConfig['stage'];
  readonly platform: StageConfig['platform'];
  readonly vpc: ec2.IVpc;
  readonly data: DataStack;
}

/**
 * Findings this stack accepts, each with the reason it does not apply. Kept as
 * data so the list reads as a document and every entry is checked the same way.
 */
const ACCEPTED_FINDINGS: readonly { readonly id: string; readonly reason: string }[] = [
  {
    id: 'AwsSolutions-IAM4',
    reason:
      'EKS cluster, node group, and CDK custom-resource roles attach AWS-managed policies that AWS documents for EKS (AmazonEKSClusterPolicy, AmazonEKSWorkerNodePolicy, AmazonEKS_CNI_Policy, AmazonEC2ContainerRegistryReadOnly) plus the Lambda logging role. The analyst-api role attaches none.',
  },
  {
    id: 'AwsSolutions-IAM5',
    reason:
      'Wildcards come from two places. aws-cdk-lib EKS constructs scope access to the cluster ARN and their own log paths. The analyst-api role reads only events/* in the lake, lists only the events/* prefix, and writes only results/*. The scope is intentional.',
  },
  {
    id: 'AwsSolutions-SF1',
    reason:
      'The state machine belongs to aws-cdk-lib EKS: it waits for cluster creation and manifest application. It is not application code, and its logging comes from the CDK version.',
  },
  {
    id: 'AwsSolutions-SF2',
    reason:
      'Same as SF1. X-Ray tracing for this internal waiter is controlled by aws-cdk-lib, not by this stack.',
  },
  {
    id: 'AwsSolutions-L1',
    reason:
      'The Lambda runtimes belong to aws-cdk-lib EKS custom-resource providers, not to application code. They move when aws-cdk-lib is upgraded.',
  },
];

/**
 * EKS cluster and the GitOps bootstrap.
 *
 * The constructor reads as the build order: key, cluster, nodes, Pod Identity,
 * namespace, Argo CD, then the GitOps objects. Each step is a method.
 *
 * After bootstrap, CDK manages only the cluster and Argo CD. Workloads change
 * through Git pull requests, not `cdk deploy`.
 */
export class PlatformStack extends cdk.Stack {
  readonly cluster: eks.Cluster;
  readonly analystRole: iam.Role;

  constructor(scope: Construct, id: string, props: PlatformStackProps) {
    super(scope, id, props);

    const secretsKey = this.createSecretsKey(props);
    this.cluster = this.createCluster(props, secretsKey);
    this.addSystemNodegroup(props);
    const podIdentityAgent = this.addPodIdentityAgent();
    this.analystRole = this.createAnalystRole(props);
    this.bindAnalystRole(podIdentityAgent);
    const namespace = this.createAnalyticsNamespace(props);
    const argocd = this.installArgoCd(props);
    this.bootstrapGitOps(props, argocd, namespace);

    new cdk.CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new cdk.CfnOutput(this, 'AnalystApiRoleArn', { value: this.analystRole.roleArn });

    for (const finding of ACCEPTED_FINDINGS) {
      cdk.Validations.of(this).acknowledge(finding);
    }
  }

  private createSecretsKey(props: PlatformStackProps): kms.Key {
    return new kms.Key(this, 'EksSecretsKey', {
      description: `${props.prefix} EKS secrets envelope encryption`,
      enableKeyRotation: true,
      removalPolicy: props.stage === 'prod' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });
  }

  private createCluster(props: PlatformStackProps, secretsKey: kms.Key): eks.Cluster {
    return new eks.Cluster(this, 'Cluster', {
      clusterName: `${props.prefix}-eks`,
      version: props.platform.kubernetesVersion,
      vpc: props.vpc,
      vpcSubnets: [{ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
      // Managed node groups below replace the default capacity; Karpenter can be layered on as an add-on.
      defaultCapacity: 0,
      endpointAccess: eks.EndpointAccess.PRIVATE,
      // The CDK handler that applies manifests must reach the private endpoint, so it runs inside the VPC.
      placeClusterHandlerInVpc: true,
      // Must match kubernetesVersion in config.ts. The layer bundles the kubectl binary for that minor version.
      kubectlLayer: new KubectlV36Layer(this, 'KubectlLayer'),
      authenticationMode: eks.AuthenticationMode.API,
      secretsEncryptionKey: secretsKey,
      clusterLogging: [
        eks.ClusterLoggingTypes.API,
        eks.ClusterLoggingTypes.AUDIT,
        eks.ClusterLoggingTypes.AUTHENTICATOR,
        eks.ClusterLoggingTypes.CONTROLLER_MANAGER,
        eks.ClusterLoggingTypes.SCHEDULER,
      ],
    });
  }

  private addSystemNodegroup(props: PlatformStackProps): void {
    this.cluster.addNodegroupCapacity('SystemNodes', {
      nodegroupName: `${props.prefix}-system`,
      instanceTypes: [new ec2.InstanceType(props.platform.systemNodeInstanceType)],
      amiType: eks.NodegroupAmiType.AL2023_X86_64_STANDARD,
      capacityType: eks.CapacityType.ON_DEMAND,
      minSize: props.platform.systemNodeMin,
      desiredSize: props.platform.systemNodeMin,
      maxSize: props.platform.systemNodeMax,
      subnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      labels: { 'mel.io/node-role': 'system' },
    });
  }

  /** Pod Identity needs this agent on every node. The cluster does not install it by default. */
  private addPodIdentityAgent(): eks.CfnAddon {
    return new eks.CfnAddon(this, 'PodIdentityAgent', {
      clusterName: this.cluster.clusterName,
      addonName: 'eks-pod-identity-agent',
    });
  }

  private bindAnalystRole(podIdentityAgent: eks.CfnAddon): void {
    const association = new eks.CfnPodIdentityAssociation(this, 'AnalystApiPodIdentity', {
      clusterName: this.cluster.clusterName,
      namespace: ANALYTICS_NAMESPACE,
      serviceAccount: ANALYST_SERVICE_ACCOUNT,
      roleArn: this.analystRole.roleArn,
    });
    association.node.addDependency(podIdentityAgent);
  }

  /** Pod Security `restricted` is enforced at namespace level. The version label is pinned to the cluster minor version. */
  private createAnalyticsNamespace(props: PlatformStackProps) {
    return this.cluster.addManifest('AnalyticsNamespace', {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: ANALYTICS_NAMESPACE,
        labels: {
          'pod-security.kubernetes.io/enforce': 'restricted',
          'pod-security.kubernetes.io/enforce-version': `v${props.platform.kubernetesVersion.version}`,
          'pod-security.kubernetes.io/audit': 'restricted',
          'pod-security.kubernetes.io/warn': 'restricted',
        },
      },
    });
  }

  private installArgoCd(props: PlatformStackProps): eks.HelmChart {
    return this.cluster.addHelmChart('ArgoCd', {
      chart: 'argo-cd',
      repository: ARGOCD_CHART_REPO,
      version: props.platform.argoCdChartVersion,
      namespace: ARGOCD_NAMESPACE,
      createNamespace: true,
      wait: true,
      timeout: cdk.Duration.minutes(10),
      values: {
        server: { replicas: 2 },
        repoServer: { replicas: 2 },
        applicationSet: { replicas: 2 },
      },
    });
  }

  /** AppProjects first, then the root Application that uses them. */
  private bootstrapGitOps(
    props: PlatformStackProps,
    argocd: eks.HelmChart,
    namespace: eks.KubernetesManifest,
  ): void {
    const repoUrl = props.platform.gitops.repoUrl;

    const platformProject = this.cluster.addManifest('PlatformAppProject', {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'AppProject',
      metadata: { name: PLATFORM_PROJECT, namespace: ARGOCD_NAMESPACE },
      spec: platformProjectSpec(repoUrl),
    });
    platformProject.node.addDependency(argocd);

    const addonsProject = this.cluster.addManifest('ClusterAddonsAppProject', {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'AppProject',
      metadata: { name: CLUSTER_ADDONS_PROJECT, namespace: ARGOCD_NAMESPACE },
      spec: clusterAddonsProjectSpec(repoUrl),
    });
    addonsProject.node.addDependency(argocd);

    const root = this.cluster.addManifest(
      'GitopsRootApplication',
      rootApplicationSpec({
        name: `${props.prefix}-root`,
        stage: props.stage,
        repoUrl,
        targetRevision: props.platform.gitops.targetRevision,
      }),
    );
    root.node.addDependency(platformProject);
    root.node.addDependency(addonsProject);
    root.node.addDependency(namespace);
  }

  /** IAM for the analyst API pod. Built from the pure statement list, then attached. */
  private createAnalystRole(props: PlatformStackProps): iam.Role {
    const stack = cdk.Stack.of(this);
    const { data } = props;
    const role = new iam.Role(this, 'AnalystApiRole', {
      roleName: `${props.prefix}-analyst-api`,
      assumedBy: new iam.ServicePrincipal('pods.eks.amazonaws.com'),
      description: 'Read-only analytics access for the analyst-api pod, via EKS Pod Identity.',
    });
    // Pod Identity also needs sts:TagSession in the trust policy.
    role.assumeRolePolicy?.addStatements(
      new iam.PolicyStatement({
        actions: ['sts:TagSession'],
        principals: [new iam.ServicePrincipal('pods.eks.amazonaws.com')],
      }),
    );

    const statements = analystPolicyStatements({
      workGroupArn: stack.formatArn({
        service: 'athena',
        resource: 'workgroup',
        resourceName: data.workGroupName,
      }),
      catalogArn: stack.formatArn({
        service: 'glue',
        resource: 'catalog',
        arnFormat: cdk.ArnFormat.NO_RESOURCE_NAME,
      }),
      databaseArn: stack.formatArn({
        service: 'glue',
        resource: 'database',
        resourceName: data.databaseName,
      }),
      tablesArn: stack.formatArn({
        service: 'glue',
        resource: 'table',
        resourceName: `${data.databaseName}/*`,
      }),
      curatedDatabaseArn: stack.formatArn({
        service: 'glue',
        resource: 'database',
        resourceName: data.curatedDatabaseName,
      }),
      curatedTablesArn: stack.formatArn({
        service: 'glue',
        resource: 'table',
        resourceName: `${data.curatedDatabaseName}/*`,
      }),
      lakeBucketArn: data.lakeBucket.bucketArn,
      curatedBucketArn: data.curatedBucket.bucketArn,
      resultsBucketArn: data.resultsBucket.bucketArn,
      lakeKeyArn: data.lakeKey.keyArn,
      resultsKeyArn: data.resultsKey.keyArn,
    });
    for (const statement of statements) {
      role.addToPolicy(statement);
    }
    return role;
  }
}

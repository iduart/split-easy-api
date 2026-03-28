import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

interface ComputeStackProps extends cdk.StackProps {
  envName: string;
  vpc: ec2.Vpc;
  receiptBucket: s3.Bucket;
  textractSnsTopic: sns.Topic;
  textractSnsRoleArn: string;
  sqsQueueUrl: string;
  sqsQueue: sqs.Queue;
  imageTag: string;
}

export class ComputeStack extends cdk.Stack {
  public readonly ecsService: ecs.FargateService;
  public readonly alb: elbv2.ApplicationLoadBalancer;

  constructor(scope: Construct, id: string, props: ComputeStackProps) {
    super(scope, id, props);

    // ECR Repository
    const repo = new ecr.Repository(this, 'ApiRepo', {
      repositoryName: `splitasy-api-${props.envName}`,
      removalPolicy:
        props.envName === 'prod'
          ? cdk.RemovalPolicy.RETAIN
          : cdk.RemovalPolicy.DESTROY,
      emptyOnDelete: props.envName !== 'prod',
    });

    // ECS Cluster
    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: `splitasy-${props.envName}`,
      vpc: props.vpc,
    });

    // Log Group
    const logGroup = new logs.LogGroup(this, 'ApiLogs', {
      logGroupName: `/ecs/splitasy-api-${props.envName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Task Definition
    const taskDef = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      memoryLimitMiB: 1024,
      cpu: 512,
    });

    // Grant permissions to task role
    props.receiptBucket.grantReadWrite(taskDef.taskRole);
    props.sqsQueue.grantConsumeMessages(taskDef.taskRole);

    taskDef.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: [
          'textract:StartExpenseAnalysis',
          'textract:GetExpenseAnalysis',
        ],
        resources: ['*'],
      }),
    );

    // Container
    const container = taskDef.addContainer('api', {
      image: ecs.ContainerImage.fromEcrRepository(repo, props.imageTag),
      logging: ecs.LogDrivers.awsLogs({
        logGroup,
        streamPrefix: 'api',
      }),
      environment: {
        NODE_ENV: props.envName === 'prod' ? 'production' : 'development',
        PORT: '3000',
        LOG_LEVEL: props.envName === 'prod' ? 'info' : 'debug',
        AWS_REGION: cdk.Stack.of(this).region,
        AWS_S3_BUCKET: props.receiptBucket.bucketName,
        AWS_TEXTRACT_SNS_TOPIC_ARN: props.textractSnsTopic.topicArn,
        AWS_TEXTRACT_SNS_ROLE_ARN: props.textractSnsRoleArn,
        AWS_SQS_QUEUE_URL: props.sqsQueueUrl,
      },
      // Secrets (DATABASE_URL, SUPABASE_*) should come from SSM Parameter Store:
      // secrets: {
      //   DATABASE_URL: ecs.Secret.fromSsmParameter(...),
      //   SUPABASE_URL: ecs.Secret.fromSsmParameter(...),
      //   SUPABASE_JWT_SECRET: ecs.Secret.fromSsmParameter(...),
      // },
      healthCheck: {
        command: ['CMD-SHELL', 'wget -qO- http://localhost:3000/health || exit 1'],
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        retries: 3,
        startPeriod: cdk.Duration.seconds(30),
      },
    });

    container.addPortMappings({ containerPort: 3000 });

    // ALB
    this.alb = new elbv2.ApplicationLoadBalancer(this, 'ALB', {
      loadBalancerName: `splitasy-${props.envName}`,
      vpc: props.vpc,
      internetFacing: true,
    });

    // ECS Fargate Service
    this.ecsService = new ecs.FargateService(this, 'Service', {
      serviceName: `splitasy-api-${props.envName}`,
      cluster,
      taskDefinition: taskDef,
      desiredCount: 1,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    });

    // Target Group with sticky sessions (required for SSE)
    const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
      vpc: props.vpc,
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      healthCheck: {
        path: '/health',
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
      stickinessCookieDuration: cdk.Duration.hours(1),
      deregistrationDelay: cdk.Duration.seconds(30),
    });

    targetGroup.addTarget(this.ecsService);

    // HTTP listener (redirect to HTTPS in prod, direct in dev)
    this.alb.addListener('HttpListener', {
      port: 80,
      defaultTargetGroups: [targetGroup],
    });

    // Configure ALB idle timeout for SSE (120 seconds)
    this.alb.setAttribute('idle_timeout.timeout_seconds', '120');

    // Auto-scaling
    const scaling = this.ecsService.autoScaleTaskCount({
      minCapacity: 1,
      maxCapacity: props.envName === 'prod' ? 4 : 2,
    });

    scaling.scaleOnCpuUtilization('CpuScaling', {
      targetUtilizationPercent: 70,
      scaleInCooldown: cdk.Duration.seconds(120),
      scaleOutCooldown: cdk.Duration.seconds(60),
    });

    // Outputs
    new cdk.CfnOutput(this, 'AlbDns', { value: this.alb.loadBalancerDnsName });
    new cdk.CfnOutput(this, 'EcrRepoUri', { value: repo.repositoryUri });
  }
}

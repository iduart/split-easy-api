import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { Construct } from 'constructs';

interface MonitoringStackProps extends cdk.StackProps {
  envName: string;
  ecsService: ecs.FargateService;
  dlq: sqs.Queue;
  alb: elbv2.ApplicationLoadBalancer;
}

export class MonitoringStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);

    // Alerting SNS topic
    const alertTopic = new sns.Topic(this, 'AlertTopic', {
      topicName: `splitasy-alerts-${props.envName}`,
    });

    // Alarm: DLQ has messages (Textract processing failures)
    const dlqAlarm = new cloudwatch.Alarm(this, 'DlqAlarm', {
      alarmName: `splitasy-${props.envName}-dlq-not-empty`,
      metric: props.dlq.metricApproximateNumberOfMessagesVisible(),
      threshold: 0,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'Dead letter queue has messages — Textract processing failures detected',
    });
    dlqAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic));

    // Alarm: ECS CPU high
    const cpuAlarm = new cloudwatch.Alarm(this, 'CpuAlarm', {
      alarmName: `splitasy-${props.envName}-ecs-cpu-high`,
      metric: props.ecsService.metricCpuUtilization(),
      threshold: 80,
      evaluationPeriods: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      alarmDescription: 'ECS CPU utilization above 80% for 15 minutes',
    });
    cpuAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic));

    // Alarm: ALB 5xx errors
    const http5xxAlarm = new cloudwatch.Alarm(this, 'Http5xxAlarm', {
      alarmName: `splitasy-${props.envName}-alb-5xx`,
      metric: props.alb.metrics.httpCodeTarget(
        elbv2.HttpCodeTarget.TARGET_5XX_COUNT,
        { period: cdk.Duration.minutes(5) },
      ),
      threshold: 10,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      alarmDescription: 'More than 10 5xx responses in 5 minutes',
    });
    http5xxAlarm.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic));

    // Dashboard
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: `splitasy-${props.envName}`,
      widgets: [
        [
          new cloudwatch.GraphWidget({
            title: 'ECS CPU & Memory',
            left: [props.ecsService.metricCpuUtilization()],
            right: [props.ecsService.metricMemoryUtilization()],
            width: 12,
          }),
          new cloudwatch.GraphWidget({
            title: 'ALB Request Count',
            left: [props.alb.metrics.requestCount()],
            width: 12,
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'ALB Response Times',
            left: [props.alb.metrics.targetResponseTime()],
            width: 12,
          }),
          new cloudwatch.GraphWidget({
            title: 'DLQ Messages',
            left: [props.dlq.metricApproximateNumberOfMessagesVisible()],
            width: 12,
          }),
        ],
      ],
    });

    new cdk.CfnOutput(this, 'AlertTopicArn', { value: alertTopic.topicArn });
  }
}

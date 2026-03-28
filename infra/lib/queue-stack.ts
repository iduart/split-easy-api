import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

interface QueueStackProps extends cdk.StackProps {
  envName: string;
  receiptBucket: s3.Bucket;
}

export class QueueStack extends cdk.Stack {
  public readonly textractSnsTopic: sns.Topic;
  public readonly textractQueue: sqs.Queue;
  public readonly deadLetterQueue: sqs.Queue;
  public readonly textractSnsRole: iam.Role;

  constructor(scope: Construct, id: string, props: QueueStackProps) {
    super(scope, id, props);

    // Dead Letter Queue
    this.deadLetterQueue = new sqs.Queue(this, 'TextractDLQ', {
      queueName: `splitasy-textract-dlq-${props.envName}`,
      retentionPeriod: cdk.Duration.days(14),
    });

    // Main SQS Queue
    this.textractQueue = new sqs.Queue(this, 'TextractQueue', {
      queueName: `splitasy-textract-results-${props.envName}`,
      visibilityTimeout: cdk.Duration.seconds(120),
      retentionPeriod: cdk.Duration.days(7),
      deadLetterQueue: {
        queue: this.deadLetterQueue,
        maxReceiveCount: 3,
      },
    });

    // SNS Topic for Textract notifications
    this.textractSnsTopic = new sns.Topic(this, 'TextractTopic', {
      topicName: `splitasy-textract-done-${props.envName}`,
    });

    // Subscribe SQS to SNS
    this.textractSnsTopic.addSubscription(
      new snsSubscriptions.SqsSubscription(this.textractQueue),
    );

    // IAM Role for Textract to publish to SNS
    this.textractSnsRole = new iam.Role(this, 'TextractSnsRole', {
      roleName: `splitasy-textract-sns-${props.envName}`,
      assumedBy: new iam.ServicePrincipal('textract.amazonaws.com'),
    });

    this.textractSnsTopic.grantPublish(this.textractSnsRole);

    // Outputs
    new cdk.CfnOutput(this, 'QueueUrl', { value: this.textractQueue.queueUrl });
    new cdk.CfnOutput(this, 'TopicArn', { value: this.textractSnsTopic.topicArn });
    new cdk.CfnOutput(this, 'TextractSnsRoleArn', { value: this.textractSnsRole.roleArn });
    new cdk.CfnOutput(this, 'DlqUrl', { value: this.deadLetterQueue.queueUrl });
  }
}

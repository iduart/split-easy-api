#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { NetworkStack } from '../lib/network-stack';
import { StorageStack } from '../lib/storage-stack';
import { QueueStack } from '../lib/queue-stack';
import { ComputeStack } from '../lib/compute-stack';
import { MonitoringStack } from '../lib/monitoring-stack';

const app = new cdk.App();
const env = app.node.tryGetContext('env') ?? 'dev';
const imageTag = app.node.tryGetContext('imageTag') ?? 'latest';

const awsEnv: cdk.Environment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? 'us-east-1',
};

const prefix = `splitasy-${env}`;

const network = new NetworkStack(app, `${prefix}-network`, {
  env: awsEnv,
  envName: env,
});

const storage = new StorageStack(app, `${prefix}-storage`, {
  env: awsEnv,
  envName: env,
});

const queue = new QueueStack(app, `${prefix}-queue`, {
  env: awsEnv,
  envName: env,
  receiptBucket: storage.receiptBucket,
});

const compute = new ComputeStack(app, `${prefix}-compute`, {
  env: awsEnv,
  envName: env,
  vpc: network.vpc,
  receiptBucket: storage.receiptBucket,
  textractSnsTopic: queue.textractSnsTopic,
  textractSnsRoleArn: queue.textractSnsRole.roleArn,
  sqsQueueUrl: queue.textractQueue.queueUrl,
  sqsQueue: queue.textractQueue,
  imageTag,
});

new MonitoringStack(app, `${prefix}-monitoring`, {
  env: awsEnv,
  envName: env,
  ecsService: compute.ecsService,
  dlq: queue.deadLetterQueue,
  alb: compute.alb,
});

app.synth();

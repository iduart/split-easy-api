#!/bin/bash
# Initialize LocalStack resources for local development

echo "Creating S3 bucket..."
awslocal s3 mb s3://splitasy-receipts-dev

echo "Creating SNS topic..."
awslocal sns create-topic --name textract-done

echo "Creating SQS queues..."
awslocal sqs create-queue --queue-name textract-dlq
awslocal sqs create-queue --queue-name textract-results \
  --attributes '{
    "RedrivePolicy": "{\"deadLetterTargetArn\":\"arn:aws:sqs:us-east-1:000000000000:textract-dlq\",\"maxReceiveCount\":\"3\"}"
  }'

echo "Subscribing SQS to SNS..."
awslocal sns subscribe \
  --topic-arn arn:aws:sns:us-east-1:000000000000:textract-done \
  --protocol sqs \
  --notification-endpoint arn:aws:sqs:us-east-1:000000000000:textract-results

echo "LocalStack initialization complete!"

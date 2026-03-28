import {
  TextractClient,
  StartExpenseAnalysisCommand,
  GetExpenseAnalysisCommand,
  type ExpenseDocument,
  type ExpenseField,
  type LineItemFields,
  type LineItemGroup,
} from '@aws-sdk/client-textract';
import { getConfig } from '../config.js';

let _client: TextractClient | null = null;

function getClient(): TextractClient {
  if (_client) return _client;
  const config = getConfig();
  _client = new TextractClient({ region: config.AWS_REGION });
  return _client;
}

export async function startExpenseAnalysis(s3Key: string): Promise<string> {
  const config = getConfig();

  const response = await getClient().send(
    new StartExpenseAnalysisCommand({
      DocumentLocation: {
        S3Object: {
          Bucket: config.AWS_S3_BUCKET,
          Name: s3Key,
        },
      },
      NotificationChannel: {
        SNSTopicArn: config.AWS_TEXTRACT_SNS_TOPIC_ARN,
        RoleArn: config.AWS_TEXTRACT_SNS_ROLE_ARN,
      },
    }),
  );

  if (!response.JobId) {
    throw new Error('Textract did not return a JobId');
  }

  return response.JobId;
}

export interface TextractResult {
  jobId: string;
  status: string;
  expenseDocuments: ExpenseDocument[];
}

export async function getExpenseAnalysisResult(jobId: string): Promise<TextractResult> {
  const response = await getClient().send(
    new GetExpenseAnalysisCommand({ JobId: jobId }),
  );

  return {
    jobId,
    status: response.JobStatus ?? 'UNKNOWN',
    expenseDocuments: response.ExpenseDocuments ?? [],
  };
}

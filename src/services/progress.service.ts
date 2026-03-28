import { FastifyReply } from 'fastify';

export interface ProgressEvent {
  stage: 'created' | 'uploading' | 'processing' | 'normalizing' | 'completed' | 'failed';
  progress: number;
  message?: string;
  receiptId?: string;
}

interface Connection {
  reply: FastifyReply;
  interval?: NodeJS.Timeout;
}

class ProgressManager {
  private connections = new Map<string, Connection>();

  subscribe(scanId: string, reply: FastifyReply, initialState: ProgressEvent): void {
    // Clean up any existing connection for this scan
    this.cleanup(scanId);

    this.connections.set(scanId, { reply });

    // Send current state immediately
    this.emit(scanId, initialState);

    // If in processing stage, start interpolation
    if (initialState.stage === 'processing') {
      this.startInterpolation(scanId, initialState.progress);
    }

    // Handle client disconnect
    reply.raw.on('close', () => {
      this.cleanup(scanId);
    });
  }

  private startInterpolation(scanId: string, startProgress: number): void {
    let progress = startProgress;

    const interval = setInterval(() => {
      const conn = this.connections.get(scanId);
      if (!conn) {
        clearInterval(interval);
        return;
      }

      // Asymptotic approach: fast at first, slows toward 70%
      const remaining = 70 - progress;
      progress += remaining * 0.08;

      if (progress >= 69) {
        progress = 69;
        clearInterval(interval);
        return;
      }

      this.emit(scanId, {
        stage: 'processing',
        progress: Math.round(progress),
        message: 'Extracting line items...',
      });
    }, 1000);

    const conn = this.connections.get(scanId);
    if (conn) {
      conn.interval = interval;
    }
  }

  onUploadComplete(scanId: string): void {
    this.emit(scanId, {
      stage: 'uploading',
      progress: 20,
      message: 'Receipt uploaded',
    });
  }

  onProcessingStarted(scanId: string): void {
    this.clearInterval(scanId);
    this.emit(scanId, {
      stage: 'processing',
      progress: 25,
      message: 'Extracting line items...',
    });
    this.startInterpolation(scanId, 25);
  }

  onTextractComplete(scanId: string): void {
    this.clearInterval(scanId);
    this.emit(scanId, {
      stage: 'normalizing',
      progress: 80,
      message: 'Calculating totals...',
    });
  }

  onNormalizationComplete(scanId: string, receiptId: string): void {
    this.clearInterval(scanId);
    this.emit(scanId, {
      stage: 'completed',
      progress: 100,
      receiptId,
    });

    // Keep connection alive briefly so client gets the final event
    setTimeout(() => this.cleanup(scanId), 2000);
  }

  onFailure(scanId: string, message: string): void {
    this.clearInterval(scanId);
    this.emit(scanId, {
      stage: 'failed',
      progress: -1,
      message,
    });

    setTimeout(() => this.cleanup(scanId), 2000);
  }

  private emit(scanId: string, data: ProgressEvent): void {
    const conn = this.connections.get(scanId);
    if (!conn) return;

    try {
      conn.reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Client disconnected
      this.cleanup(scanId);
    }
  }

  private clearInterval(scanId: string): void {
    const conn = this.connections.get(scanId);
    if (conn?.interval) {
      clearInterval(conn.interval);
      conn.interval = undefined;
    }
  }

  private cleanup(scanId: string): void {
    this.clearInterval(scanId);
    const conn = this.connections.get(scanId);
    if (conn) {
      try {
        conn.reply.raw.end();
      } catch {
        // Already closed
      }
    }
    this.connections.delete(scanId);
  }

  hasConnection(scanId: string): boolean {
    return this.connections.has(scanId);
  }
}

// Singleton
export const progressManager = new ProgressManager();

// Map DB status to initial progress event
export function statusToProgressEvent(status: string, receiptId?: string): ProgressEvent {
  switch (status) {
    case 'pending_upload':
      return { stage: 'created', progress: 5, message: 'Preparing receipt...' };
    case 'uploaded':
      return { stage: 'uploading', progress: 20, message: 'Receipt uploaded' };
    case 'processing':
      return { stage: 'processing', progress: 25, message: 'Extracting line items...' };
    case 'normalizing':
      return { stage: 'normalizing', progress: 80, message: 'Calculating totals...' };
    case 'completed':
      return { stage: 'completed', progress: 100, receiptId };
    case 'failed':
    case 'timed_out':
      return { stage: 'failed', progress: -1, message: 'Processing failed' };
    default:
      return { stage: 'created', progress: 0, message: 'Unknown status' };
  }
}

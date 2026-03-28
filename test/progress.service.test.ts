import { describe, it, expect } from 'vitest';
import { statusToProgressEvent } from '../src/services/progress.service.js';

describe('statusToProgressEvent', () => {
  it('should map pending_upload to created stage', () => {
    const event = statusToProgressEvent('pending_upload');
    expect(event.stage).toBe('created');
    expect(event.progress).toBe(5);
  });

  it('should map uploaded to uploading stage', () => {
    const event = statusToProgressEvent('uploaded');
    expect(event.stage).toBe('uploading');
    expect(event.progress).toBe(20);
  });

  it('should map processing to processing stage', () => {
    const event = statusToProgressEvent('processing');
    expect(event.stage).toBe('processing');
    expect(event.progress).toBe(25);
  });

  it('should map normalizing to normalizing stage', () => {
    const event = statusToProgressEvent('normalizing');
    expect(event.stage).toBe('normalizing');
    expect(event.progress).toBe(80);
  });

  it('should map completed with receiptId', () => {
    const event = statusToProgressEvent('completed', 'rcpt_123');
    expect(event.stage).toBe('completed');
    expect(event.progress).toBe(100);
    expect(event.receiptId).toBe('rcpt_123');
  });

  it('should map failed to failed stage', () => {
    const event = statusToProgressEvent('failed');
    expect(event.stage).toBe('failed');
    expect(event.progress).toBe(-1);
  });

  it('should map timed_out to failed stage', () => {
    const event = statusToProgressEvent('timed_out');
    expect(event.stage).toBe('failed');
    expect(event.progress).toBe(-1);
  });
});

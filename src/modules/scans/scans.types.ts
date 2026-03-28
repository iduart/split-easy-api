export interface CreateScanBody {
  sourceType: 'camera' | 'gallery';
  fileName: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/heic';
  fileSize: number;
}

export interface ScanIdParams {
  scanId: string;
}

export interface CreateScanResponse {
  scanId: string;
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
  expiresIn: number;
}

export interface ProcessScanResponse {
  scanId: string;
  status: string;
  message: string;
}

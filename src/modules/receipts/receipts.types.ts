export interface ReceiptIdParams {
  receiptId: string;
}

export interface ListReceiptsQuery {
  page?: number;
  limit?: number;
}

export interface ReceiptResponse {
  id: string;
  scanId: string;
  merchantName: string | null;
  merchantAddress: string | null;
  transactionDate: string | null;
  currency: string;
  subtotal: number | null;
  taxTotal: number | null;
  tipAmount: number | null;
  totalAmount: number | null;
  confidence: number;
  status: string;
  warnings: string[];
  lineItems: LineItemResponse[];
  imageUrl: string;
  createdAt: string;
}

export interface LineItemResponse {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  confidence: number;
}

export interface ReceiptListItemResponse {
  id: string;
  merchantName: string | null;
  totalAmount: number | null;
  currency: string;
  transactionDate: string | null;
  status: string;
  itemCount: number;
  createdAt: string;
}

export interface PaginatedReceiptsResponse {
  data: ReceiptListItemResponse[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

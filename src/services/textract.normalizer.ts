import type { ExpenseDocument, ExpenseField, LineItemGroup } from '@aws-sdk/client-textract';
import { ulid } from 'ulid';

// --- Public Types ---

export interface NormalizedReceipt {
  merchantName: string | null;
  merchantAddress: string | null;
  transactionDate: string | null; // ISO date string
  currency: string;
  subtotal: number | null;        // cents
  taxTotal: number | null;        // cents
  tipAmount: number | null;       // cents
  totalAmount: number | null;     // cents
  confidence: number;             // 0.0 - 1.0
  lineItems: NormalizedLineItem[];
  rawResponse: unknown;
  warnings: string[];
}

export interface NormalizedLineItem {
  id: string;
  description: string;
  quantity: number;
  unitPrice: number;  // cents
  totalPrice: number; // cents
  confidence: number; // 0.0 - 1.0
  sortOrder: number;
}

// --- Field Extraction Helpers ---

interface ExtractedField {
  value: string;
  confidence: number;
}

function findSummaryField(fields: ExpenseField[], typeName: string): ExtractedField | null {
  for (const field of fields) {
    if (field.Type?.Text === typeName && field.ValueDetection?.Text) {
      return {
        value: field.ValueDetection.Text,
        confidence: field.ValueDetection.Confidence ?? 0,
      };
    }
  }
  return null;
}

function parseMoneyToCents(raw: string): number | null {
  // Remove currency symbols, commas, whitespace
  const cleaned = raw.replace(/[^0-9.\-]/g, '');
  const parsed = parseFloat(cleaned);
  if (isNaN(parsed)) return null;
  return Math.round(parsed * 100);
}

function parseQuantity(raw: string): number {
  const parsed = parseInt(raw, 10);
  return isNaN(parsed) || parsed < 1 ? 1 : parsed;
}

function parseReceiptDate(raw: string): string | null {
  // Try common date formats
  const date = new Date(raw);
  if (!isNaN(date.getTime())) {
    return date.toISOString().split('T')[0];
  }

  // Try MM/DD/YYYY
  const mdyMatch = raw.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
  if (mdyMatch) {
    const [, m, d, y] = mdyMatch;
    const year = y.length === 2 ? `20${y}` : y;
    const attempt = new Date(`${year}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`);
    if (!isNaN(attempt.getTime())) {
      return attempt.toISOString().split('T')[0];
    }
  }

  return null;
}

function detectCurrency(fields: ExpenseField[]): string {
  // Look for currency indicators in the raw text
  for (const field of fields) {
    const text = field.ValueDetection?.Text ?? '';
    if (text.includes('$') || text.includes('USD')) return 'USD';
    if (text.includes('COP') || text.includes('Col$')) return 'COP';
    if (text.includes('€') || text.includes('EUR')) return 'EUR';
  }
  return 'USD';
}

// --- Line Item Normalization ---

function normalizeLineItem(
  lineItemFields: { Type?: { Text?: string }; ValueDetection?: { Text?: string; Confidence?: number } }[],
  index: number,
  warnings: string[],
): NormalizedLineItem | null {
  let description = '';
  let quantity = 1;
  let unitPrice = 0;
  let totalPrice = 0;
  let confidenceSum = 0;
  let confidenceCount = 0;

  for (const field of lineItemFields) {
    const type = field.Type?.Text;
    const value = field.ValueDetection?.Text ?? '';
    const conf = field.ValueDetection?.Confidence ?? 0;

    confidenceSum += conf;
    confidenceCount++;

    switch (type) {
      case 'ITEM':
        description = value;
        break;
      case 'QUANTITY':
        quantity = parseQuantity(value);
        break;
      case 'PRICE':
        totalPrice = parseMoneyToCents(value) ?? 0;
        break;
      case 'UNIT_PRICE':
        unitPrice = parseMoneyToCents(value) ?? 0;
        break;
    }
  }

  if (!description && totalPrice === 0) {
    return null; // Skip empty line items
  }

  // Derive missing values
  if (unitPrice === 0 && totalPrice > 0 && quantity > 0) {
    unitPrice = Math.round(totalPrice / quantity);
  }
  if (totalPrice === 0 && unitPrice > 0) {
    totalPrice = unitPrice * quantity;
  }

  const avgConfidence = confidenceCount > 0 ? confidenceSum / confidenceCount / 100 : 0;

  if (avgConfidence < 0.6) {
    warnings.push(`Low confidence (${(avgConfidence * 100).toFixed(0)}%) on line item: "${description || 'unknown'}"`);
  }

  return {
    id: ulid(),
    description: description || 'Unknown item',
    quantity,
    unitPrice,
    totalPrice,
    confidence: Math.round(avgConfidence * 100) / 100,
    sortOrder: index,
  };
}

// --- Main Normalizer ---

export function normalizeExpenseResult(
  expenseDocuments: ExpenseDocument[],
  rawResponse: unknown,
): NormalizedReceipt {
  const warnings: string[] = [];
  const doc = expenseDocuments[0];

  if (!doc) {
    warnings.push('No expense document found in Textract response');
    return {
      merchantName: null,
      merchantAddress: null,
      transactionDate: null,
      currency: 'USD',
      subtotal: null,
      taxTotal: null,
      tipAmount: null,
      totalAmount: null,
      confidence: 0,
      lineItems: [],
      rawResponse,
      warnings,
    };
  }

  const summaryFields = doc.SummaryFields ?? [];
  const lineItemGroups: LineItemGroup[] = doc.LineItemGroups ?? [];

  // Extract summary fields
  const merchantField = findSummaryField(summaryFields, 'VENDOR_NAME');
  const addressField = findSummaryField(summaryFields, 'VENDOR_ADDRESS');
  const dateField = findSummaryField(summaryFields, 'INVOICE_RECEIPT_DATE');
  const subtotalField = findSummaryField(summaryFields, 'SUBTOTAL');
  const taxField = findSummaryField(summaryFields, 'TAX');
  const tipField = findSummaryField(summaryFields, 'GRATUITY');
  const totalField = findSummaryField(summaryFields, 'TOTAL');

  // Flag low-confidence summary fields
  const importantFields = [
    { name: 'VENDOR_NAME', field: merchantField },
    { name: 'TOTAL', field: totalField },
    { name: 'TAX', field: taxField },
  ];
  for (const { name, field } of importantFields) {
    if (field && field.confidence < 80) {
      warnings.push(`Low confidence (${field.confidence.toFixed(0)}%) on ${name}`);
    }
  }

  // Normalize line items
  const lineItems: NormalizedLineItem[] = [];
  let itemIndex = 0;
  for (const group of lineItemGroups) {
    for (const lineItem of group.LineItems ?? []) {
      const fields = lineItem.LineItemExpenseFields ?? [];
      const normalized = normalizeLineItem(fields, itemIndex, warnings);
      if (normalized) {
        lineItems.push(normalized);
        itemIndex++;
      }
    }
  }

  if (lineItems.length === 0) {
    warnings.push('No line items detected in receipt');
  }

  // Detect currency
  const currency = detectCurrency(summaryFields);

  // Parse monetary values
  const subtotal = subtotalField ? parseMoneyToCents(subtotalField.value) : null;
  const taxTotal = taxField ? parseMoneyToCents(taxField.value) : null;
  const tipAmount = tipField ? parseMoneyToCents(tipField.value) : null;
  let totalAmount = totalField ? parseMoneyToCents(totalField.value) : null;

  // If no total but we have line items, derive it
  if (totalAmount === null && lineItems.length > 0) {
    const itemsTotal = lineItems.reduce((sum, li) => sum + li.totalPrice, 0);
    totalAmount = itemsTotal + (taxTotal ?? 0) + (tipAmount ?? 0);
    warnings.push('Total derived from line items sum (not detected by Textract)');
  }

  // Parse date
  const transactionDate = dateField ? parseReceiptDate(dateField.value) : null;

  // Calculate overall confidence
  const allConfidences: number[] = [];
  for (const f of summaryFields) {
    if (f.ValueDetection?.Confidence) {
      allConfidences.push(f.ValueDetection.Confidence);
    }
  }
  for (const li of lineItems) {
    allConfidences.push(li.confidence * 100);
  }
  const avgConfidence = allConfidences.length > 0
    ? allConfidences.reduce((a, b) => a + b, 0) / allConfidences.length / 100
    : 0;

  return {
    merchantName: merchantField?.value ?? null,
    merchantAddress: addressField?.value ?? null,
    transactionDate,
    currency,
    subtotal,
    taxTotal,
    tipAmount,
    totalAmount,
    confidence: Math.round(avgConfidence * 100) / 100,
    lineItems,
    rawResponse,
    warnings,
  };
}

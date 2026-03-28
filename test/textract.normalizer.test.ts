import { describe, it, expect } from 'vitest';
import { normalizeExpenseResult } from '../src/services/textract.normalizer.js';
import type { ExpenseDocument } from '@aws-sdk/client-textract';

function makeField(type: string, value: string, confidence = 95) {
  return {
    Type: { Text: type },
    ValueDetection: { Text: value, Confidence: confidence },
  };
}

function makeLineItem(fields: { type: string; value: string; confidence?: number }[]) {
  return {
    LineItemExpenseFields: fields.map((f) =>
      makeField(f.type, f.value, f.confidence ?? 92),
    ),
  };
}

const fullReceiptDoc: ExpenseDocument = {
  SummaryFields: [
    makeField('VENDOR_NAME', 'Crepes & Waffles'),
    makeField('VENDOR_ADDRESS', 'Calle 85 #15-21, Bogotá'),
    makeField('INVOICE_RECEIPT_DATE', '03/28/2026'),
    makeField('SUBTOTAL', '$256,000'),
    makeField('TAX', '$25,600'),
    makeField('GRATUITY', '$0'),
    makeField('TOTAL', '$281,600'),
  ],
  LineItemGroups: [
    {
      LineItems: [
        makeLineItem([
          { type: 'ITEM', value: 'Crepe de Pollo' },
          { type: 'QUANTITY', value: '2' },
          { type: 'UNIT_PRICE', value: '$42,000' },
          { type: 'PRICE', value: '$84,000' },
        ]),
        makeLineItem([
          { type: 'ITEM', value: 'Limonada Natural' },
          { type: 'QUANTITY', value: '3' },
          { type: 'UNIT_PRICE', value: '$12,000' },
          { type: 'PRICE', value: '$36,000' },
        ]),
        makeLineItem([
          { type: 'ITEM', value: 'Ensalada Caesar' },
          { type: 'QUANTITY', value: '1' },
          { type: 'PRICE', value: '$38,000' },
        ]),
      ],
    },
  ],
};

describe('normalizeExpenseResult', () => {
  it('should normalize a complete receipt with all fields', () => {
    const result = normalizeExpenseResult([fullReceiptDoc], { raw: true });

    expect(result.merchantName).toBe('Crepes & Waffles');
    expect(result.merchantAddress).toBe('Calle 85 #15-21, Bogotá');
    expect(result.transactionDate).toBe('2026-03-28');
    expect(result.subtotal).toBe(25600000); // 256,000 * 100
    expect(result.taxTotal).toBe(2560000);
    expect(result.totalAmount).toBe(28160000);
    expect(result.tipAmount).toBe(0);
    expect(result.lineItems).toHaveLength(3);
    expect(result.warnings).toHaveLength(0);
    expect(result.confidence).toBeGreaterThan(0);
  });

  it('should extract line item details correctly', () => {
    const result = normalizeExpenseResult([fullReceiptDoc], {});

    const crepe = result.lineItems[0];
    expect(crepe.description).toBe('Crepe de Pollo');
    expect(crepe.quantity).toBe(2);
    expect(crepe.unitPrice).toBe(4200000);
    expect(crepe.totalPrice).toBe(8400000);
    expect(crepe.sortOrder).toBe(0);

    const limonada = result.lineItems[1];
    expect(limonada.description).toBe('Limonada Natural');
    expect(limonada.quantity).toBe(3);
  });

  it('should derive unit price from total when missing', () => {
    const result = normalizeExpenseResult([fullReceiptDoc], {});

    // Ensalada has no UNIT_PRICE, only PRICE
    const ensalada = result.lineItems[2];
    expect(ensalada.description).toBe('Ensalada Caesar');
    expect(ensalada.quantity).toBe(1);
    expect(ensalada.totalPrice).toBe(3800000);
    expect(ensalada.unitPrice).toBe(3800000); // Derived: totalPrice / quantity
  });

  it('should handle empty expense documents', () => {
    const result = normalizeExpenseResult([], {});

    expect(result.merchantName).toBeNull();
    expect(result.totalAmount).toBeNull();
    expect(result.lineItems).toHaveLength(0);
    expect(result.confidence).toBe(0);
    expect(result.warnings).toContain('No expense document found in Textract response');
  });

  it('should handle receipt with no line items', () => {
    const doc: ExpenseDocument = {
      SummaryFields: [
        makeField('VENDOR_NAME', 'Test Restaurant'),
        makeField('TOTAL', '$50.00'),
      ],
      LineItemGroups: [],
    };

    const result = normalizeExpenseResult([doc], {});

    expect(result.merchantName).toBe('Test Restaurant');
    expect(result.totalAmount).toBe(5000);
    expect(result.lineItems).toHaveLength(0);
    expect(result.warnings).toContain('No line items detected in receipt');
  });

  it('should flag low-confidence fields', () => {
    const doc: ExpenseDocument = {
      SummaryFields: [
        makeField('VENDOR_NAME', 'Blurry Restaurant', 45),
        makeField('TOTAL', '$100.00', 50),
      ],
      LineItemGroups: [
        {
          LineItems: [
            makeLineItem([
              { type: 'ITEM', value: '???', confidence: 30 },
              { type: 'PRICE', value: '$50.00', confidence: 40 },
            ]),
          ],
        },
      ],
    };

    const result = normalizeExpenseResult([doc], {});

    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w) => w.includes('VENDOR_NAME'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('TOTAL'))).toBe(true);
    // Overall confidence should be low
    expect(result.confidence).toBeLessThan(0.7);
  });

  it('should derive total from line items when total is missing', () => {
    const doc: ExpenseDocument = {
      SummaryFields: [
        makeField('VENDOR_NAME', 'No Total Place'),
        makeField('TAX', '$5.00'),
      ],
      LineItemGroups: [
        {
          LineItems: [
            makeLineItem([
              { type: 'ITEM', value: 'Item A' },
              { type: 'PRICE', value: '$20.00' },
            ]),
            makeLineItem([
              { type: 'ITEM', value: 'Item B' },
              { type: 'PRICE', value: '$30.00' },
            ]),
          ],
        },
      ],
    };

    const result = normalizeExpenseResult([doc], {});

    // Total = sum of items + tax = 5000 + 500 = 5500
    expect(result.totalAmount).toBe(5500);
    expect(result.warnings).toContain(
      'Total derived from line items sum (not detected by Textract)',
    );
  });

  it('should default currency to USD when not detected', () => {
    const doc: ExpenseDocument = {
      SummaryFields: [makeField('TOTAL', '100.00')],
      LineItemGroups: [],
    };

    const result = normalizeExpenseResult([doc], {});
    expect(result.currency).toBe('USD');
  });

  it('should detect COP currency from field text', () => {
    const doc: ExpenseDocument = {
      SummaryFields: [makeField('TOTAL', 'COP 50,000')],
      LineItemGroups: [],
    };

    const result = normalizeExpenseResult([doc], {});
    expect(result.currency).toBe('COP');
  });

  it('should skip empty line items (no description, no price)', () => {
    const doc: ExpenseDocument = {
      SummaryFields: [],
      LineItemGroups: [
        {
          LineItems: [
            makeLineItem([
              { type: 'ITEM', value: 'Real Item' },
              { type: 'PRICE', value: '$10.00' },
            ]),
            // This empty line item should be skipped
            makeLineItem([
              { type: 'ITEM', value: '' },
              { type: 'PRICE', value: '$0.00' },
            ]),
          ],
        },
      ],
    };

    const result = normalizeExpenseResult([doc], {});
    expect(result.lineItems).toHaveLength(1);
    expect(result.lineItems[0].description).toBe('Real Item');
  });

  it('should parse various date formats', () => {
    const testCases = [
      { input: '03/28/2026', expected: '2026-03-28' },
      { input: '2026-03-28', expected: '2026-03-28' },
      { input: '3/28/26', expected: '2026-03-28' },
    ];

    for (const { input, expected } of testCases) {
      const doc: ExpenseDocument = {
        SummaryFields: [makeField('INVOICE_RECEIPT_DATE', input)],
        LineItemGroups: [],
      };

      const result = normalizeExpenseResult([doc], {});
      expect(result.transactionDate).toBe(expected);
    }
  });
});

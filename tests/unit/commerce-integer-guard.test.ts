// The founder's doctrine item 3 (2026-11-27 22:11Z): "The Sess service shows and checks what the
// agent states; it never works out a number, a total or an answer of its own. The SDK may add and
// multiply the whole amounts an agent gives it, inside the agent's own program, and nothing more:
// no rounding, no tax, no discounts, no conversion."
//
// Two guards on the Commerce helpers (src/commerce/):
//   1. At run time: items(), invoice() and the line amount (quantity × price) take whole numbers
//      only, refuse a fraction, NaN or Infinity in an amount, a quantity or a price, and return
//      only safe integers.
//   2. In the source: a scan of every file in src/commerce/ with the TypeScript parser. Adding
//      (+, -) is allowed; every other arithmetic operator (*, /, %, **, and their assignments) is
//      refused unless its exact expression is on ALLOWED_ARITHMETIC below; so is a number literal
//      with a fraction or an exponent, a rounding or float call (Math.round, floor, ceil, trunc,
//      fround, toFixed, toPrecision, parseFloat, Intl.NumberFormat), and an identifier that names
//      a rate, a percentage, a tax or discount computation or a conversion. A new helper that needs
//      one is added to the allow-list in review, never quietly.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { invoice, items, money, type ItemRowInput } from '../../src/index.js';
import { refusal } from '../fixtures/commerce.js';

const COMMERCE = path.join(import.meta.dirname, '../../src/commerce');

/**
 * The only arithmetic beyond adding, by file, as the expression's exact text: the line amount, a
 * whole quantity times a whole price, in BigInt (items.ts).
 */
const ALLOWED_ARITHMETIC: Readonly<Record<string, readonly string[]>> = {
  'items.ts': ['BigInt(quantity.value) * BigInt(price)'],
};

const ARITHMETIC = new Set([
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
]);
const FLOAT_CALLS = new Set([
  'round',
  'floor',
  'ceil',
  'trunc',
  'fround',
  'toFixed',
  'toPrecision',
  'parseFloat',
  'NumberFormat',
]);
const COMPUTE_NAMES = /rate|percent|convert|exchange|vat|taxOf|computeTax|applyTax|applyDiscount|discountOf/i;

/** What a source file of src/commerce/ does beyond adding whole numbers, as `file:line what`. */
export function scanCommerce(file: string, text: string): string[] {
  const found: string[] = [];
  const allowed = ALLOWED_ARITHMETIC[file] ?? [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const at = (n: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1}`;
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && ARITHMETIC.has(n.operatorToken.kind)) {
      const expr = n.getText(source);
      if (!allowed.includes(expr)) found.push(`${at(n)} arithmetic: ${expr}`);
    } else if (ts.isNumericLiteral(n) && /[.eE]/.test(n.getText(source))) {
      found.push(`${at(n)} a number with a fraction or exponent: ${n.getText(source)}`);
    } else if (ts.isIdentifier(n)) {
      const name = n.text;
      if (FLOAT_CALLS.has(name)) found.push(`${at(n)} a rounding or float call: ${name}`);
      else if (COMPUTE_NAMES.test(name)) found.push(`${at(n)} a rate or computation: ${name}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return found;
}

const files = readdirSync(COMMERCE).filter((f) => f.endsWith('.ts'));

describe('doctrine item 3: the Commerce helpers add and multiply whole amounts, nothing more', () => {
  it('every file in src/commerce/ passes the source scan: no float arithmetic, rounding, rate or conversion; the one product is the line amount', () => {
    expect(files).toEqual(expect.arrayContaining(['items.ts', 'builders.ts', 'currency.ts', 'lint.ts']));
    const found = files.flatMap((f) => scanCommerce(f, readFileSync(path.join(COMMERCE, f), 'utf8')));
    expect(found).toEqual([]);
    // Every allow-listed expression is still in its file (a stale entry cannot hide a new one).
    for (const [f, exprs] of Object.entries(ALLOWED_ARITHMETIC))
      for (const e of exprs) expect(readFileSync(path.join(COMMERCE, f), 'utf8')).toContain(e);
  });

  it('teeth: a planted Math.round, a * 1.2, a division, a toFixed or a rate in a helper fails the scan', () => {
    const items = readFileSync(path.join(COMMERCE, 'items.ts'), 'utf8');
    const plant = (code: string) =>
      scanCommerce('items.ts', `${items}\nexport function planted(amount: number) {\n${code}\n}\n`);
    expect(plant('  return Math.round(amount);').join()).toMatch(/rounding or float call: round/);
    expect(plant('  return amount * 1.2;').join()).toMatch(/arithmetic: amount \* 1\.2/);
    expect(plant('  return amount * 1.2;').join()).toMatch(/fraction or exponent: 1\.2/);
    expect(plant('  return amount / 100;').join()).toMatch(/arithmetic: amount \/ 100/);
    expect(plant('  return Number(amount.toFixed(2));').join()).toMatch(/toFixed/);
    expect(plant('  const taxRate = 5; return amount + taxRate;').join()).toMatch(/taxRate/);
    expect(plant('  return amount * 2;').join()).toMatch(/arithmetic: amount \* 2/);
    // The allow-list is by file: the line amount's product elsewhere is refused.
    expect(scanCommerce('builders.ts', 'const x = BigInt(quantity.value) * BigInt(price);')).toHaveLength(1);
    expect(plant('  return amount + 1 - 2;')).toEqual([]);
  });

  it('items(), invoice() and the line amount take whole numbers only: a fraction, NaN or Infinity in an amount, a quantity or a price is refused, and every number returned is a safe integer', () => {
    const row = (r: Partial<ItemRowInput>) => ({ name: 'A', ...r }) as ItemRowInput;
    const build = (r: Partial<ItemRowInput>) => () =>
      items({ currency: 'USD', editable: false, rows: [row(r)] });
    for (const bad of [12.5, 0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(refusal(build({ amount: bad })).field, `amount ${bad}`).toBe('/rows/0/amount');
      expect(refusal(build({ quantity: { value: bad }, price: 100 })).field, `quantity ${bad}`).toBe(
        '/rows/0/quantity/value',
      );
      expect(refusal(build({ quantity: { value: 2 }, price: bad })).field, `price ${bad}`).toBe(
        '/rows/0/price',
      );
      expect(
        refusal(() => invoice({ currency: 'USD', rows: [row({ amount: bad })] })).field,
        `invoice amount ${bad}`,
      ).toBe('/interaction/source/components/0/rows/0/amount');
      expect(refusal(() => money(bad, 'USD')).code).toBe('INVALID_SCHEMA');
    }
    const built = invoice({
      currency: 'USD',
      rows: [
        row({ quantity: { value: 3 }, price: 333 }),
        row({ quantity: { value: 7 }, price: money(1_429, 'USD') }),
        row({ amount: 1 }),
      ],
      lines: [
        { label: 'Tax', amount: 101, role: 'tax' },
        { label: 'Off', amount: -50, role: 'discount' },
      ],
      payments: [{ label: 'Paid', amount: -1 }],
    });
    const numbers: number[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'number') numbers.push(v);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(built);
    expect(numbers.length).toBeGreaterThan(5);
    for (const n of numbers) expect(Number.isSafeInteger(n), String(n)).toBe(true);
    // The line amounts are the products, exactly; the totals are sums; the tax and the discount
    // are the agent's own lines, added as given, never worked out.
    const c = built.source.components.find((x) => x.type === 'items') as {
      rows: { amount: number }[];
      totals: { role: string; amount: number }[];
    };
    expect(c.rows.map((r) => r.amount)).toEqual([999, 10_003, 1]);
    expect(c.totals.map((t) => [t.role, t.amount])).toEqual([
      ['subtotal', 11_003],
      ['tax', 101],
      ['discount', -50],
      ['total', 11_054],
      ['paid', -1],
      ['due', 11_053],
    ]);
  });
});

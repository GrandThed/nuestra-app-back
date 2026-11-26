const { test } = require('node:test');
const assert = require('node:assert/strict');
const { predictFixedExpenses, normalizeDescription, lookbackRange } = require('../src/services/expensePredictions');

const d = (year, month, day) => new Date(Date.UTC(year, month - 1, day)).toISOString();
const servicios = { id: 'cat-serv', name: 'Servicios', icon: '💡' };
const super_ = { id: 'cat-super', name: 'Supermercado', icon: '🛒' };

test('normalizes month names, numbers and accents away', () => {
  assert.equal(normalizeDescription('Luz Edenor - Octubre 2026'), 'luz edenor');
  assert.equal(normalizeDescription('luz edenor noviembre'), 'luz edenor');
  assert.equal(normalizeDescription('Teléfono #1234'), 'telefono');
  assert.equal(normalizeDescription('Heladera (cuota 3/12)'), 'heladera');
});

test('suggested description drops the month and numbers but keeps the casing', () => {
  const expenses = [
    { description: 'Luz Edenor - Septiembre 2026', amount: 30000, date: d(2026, 9, 12) },
    { description: 'Luz Edenor - Octubre 2026', amount: 31000, date: d(2026, 10, 12) }
  ];
  const [s] = predictFixedExpenses(expenses, 2026, 11);
  assert.equal(s.description, 'Luz Edenor');
});

test('suggests a monthly service paid in recent months, with the latest amount', () => {
  const expenses = [
    { description: 'Internet Fibertel Agosto', amount: '20000', date: d(2026, 8, 10), categoryId: 'cat-serv', category: servicios, paidById: 'u1' },
    { description: 'Internet Fibertel Septiembre', amount: '21000', date: d(2026, 9, 9), categoryId: 'cat-serv', category: servicios, paidById: 'u1' },
    { description: 'Internet Fibertel Octubre', amount: '22500', date: d(2026, 10, 11), categoryId: 'cat-serv', category: servicios, paidById: 'u1' }
  ];
  const [s, ...rest] = predictFixedExpenses(expenses, 2026, 11);
  assert.equal(rest.length, 0);
  assert.equal(s.key, 'internet fibertel');
  assert.equal(s.description, 'Internet Fibertel');
  assert.equal(s.lastDescription, 'Internet Fibertel Octubre');
  assert.equal(s.suggestedAmount, 22500);
  assert.equal(s.monthsSeen, 3);
  assert.equal(s.dayOfMonth, 10);
  assert.equal(s.suggestedDate, d(2026, 11, 10));
  assert.equal(s.isFixedService, true);
  assert.ok(s.confidence >= 0.6, `confidence ${s.confidence}`);
});

test('skips what is already loaded for the target month', () => {
  const expenses = [
    { description: 'Alquiler', amount: 500000, date: d(2026, 9, 1) },
    { description: 'Alquiler', amount: 500000, date: d(2026, 10, 1) },
    { description: 'alquiler', amount: 550000, date: d(2026, 11, 2) }
  ];
  assert.deepEqual(predictFixedExpenses(expenses, 2026, 11), []);
});

test('ignores frequent variable spending like groceries', () => {
  const expenses = [];
  for (const month of [8, 9, 10]) {
    for (const day of [3, 10, 17, 24]) {
      expenses.push({ description: 'Supermercado', amount: 30000 + day, date: d(2026, month, day), categoryId: 'cat-super', category: super_ });
    }
  }
  assert.deepEqual(predictFixedExpenses(expenses, 2026, 11), []);
});

test('ignores one-offs, stale services, installments and recurring templates', () => {
  const expenses = [
    { description: 'Zapatillas', amount: 90000, date: d(2026, 10, 5) },
    // cancelled: last paid 4 months before the target
    { description: 'Netflix', amount: 9000, date: d(2026, 6, 5) },
    { description: 'Netflix', amount: 9000, date: d(2026, 7, 5) },
    { description: 'Heladera (cuota 1/3)', amount: 100000, date: d(2026, 9, 5), installmentGroupId: 'g1' },
    { description: 'Heladera (cuota 2/3)', amount: 100000, date: d(2026, 10, 5), installmentGroupId: 'g1' },
    { description: 'Gimnasio', amount: 30000, date: d(2026, 9, 5), recurringExpenseId: 'r1' },
    { description: 'Gimnasio', amount: 30000, date: d(2026, 10, 5), recurringExpenseId: 'r1' }
  ];
  assert.deepEqual(predictFixedExpenses(expenses, 2026, 11), []);
});

test('clamps the suggested day to the end of a short month', () => {
  const expenses = [
    { description: 'Expensas', amount: 80000, date: d(2026, 12, 31) },
    { description: 'Expensas', amount: 80000, date: d(2027, 1, 31) }
  ];
  const [s] = predictFixedExpenses(expenses, 2027, 2);
  assert.equal(s.suggestedDate, d(2027, 2, 28));
});

test('lookback range covers the previous months and the target month', () => {
  const { start, end } = lookbackRange(2027, 1, 6);
  assert.equal(start.toISOString(), d(2026, 7, 1));
  assert.equal(end.toISOString(), d(2027, 2, 1));
});

/**
 * Fixed-expense prediction engine.
 *
 * Looks at the household's expenses from the previous months and finds the
 * ones that repeat month after month (rent, electricity, internet,
 * subscriptions...), so the app can suggest pre-filling them for a new month.
 *
 * Pure functions only (no database access) so the rules are easy to test.
 *
 * Dates: the app sends calendar dates without a timezone and the server runs
 * in UTC, so the UTC fields of a stored date are the user's calendar date.
 * Every month/day computation here therefore uses UTC getters.
 */

/** Words that strongly suggest a fixed monthly service (Spanish, AR usage). */
const FIXED_SERVICE_KEYWORDS = [
  'alquiler', 'expensas', 'luz', 'edenor', 'edesur', 'electricidad', 'gas',
  'metrogas', 'naturgy', 'agua', 'aysa', 'internet', 'wifi', 'fibertel',
  'telecentro', 'personal', 'movistar', 'claro', 'telefono', 'celular',
  'cable', 'directv', 'flow', 'netflix', 'spotify', 'disney', 'hbo', 'max',
  'prime', 'youtube', 'icloud', 'google one', 'chatgpt', 'seguro', 'prepaga',
  'osde', 'swiss medical', 'galeno', 'obra social', 'gimnasio', 'gym',
  'colegio', 'cuota', 'abl', 'patente', 'monotributo', 'municipal',
  'impuesto', 'servicio', 'suscripcion', 'membresia'
];

const SPANISH_MONTHS = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
  'septiembre', 'setiembre', 'octubre', 'noviembre', 'diciembre',
  'ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'sept',
  'oct', 'nov', 'dic'
];
const MONTH_WORDS = new RegExp(`\\b(${SPANISH_MONTHS.join('|')})\\b`, 'g');

const DEFAULTS = {
  lookbackMonths: 6,
  // Must appear in at least this many distinct months of the lookback...
  minMonthsSeen: 2,
  // ...and have been paid in one of the last N months before the target
  // (a service cancelled long ago should not be suggested).
  maxMonthsSinceLastSeen: 2,
  // Something paid many times a month (groceries, taxis) is not a fixed bill.
  maxAveragePerMonth: 1.5,
  // Suggestions below this confidence are dropped.
  minConfidence: 0.45
};

/**
 * Normalize a description so the same bill matches across months:
 * "Luz Edenor - Octubre" / "luz edenor noviembre 2026" -> "luz edenor".
 */
const normalizeDescription = (description) => {
  return String(description || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // strip accents
    .replace(/\(cuota \d+\/\d+\)/g, '') // installment suffix
    .replace(MONTH_WORDS, ' ')
    .replace(/\d+/g, ' ') // dates, years, invoice numbers
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
};

const MONTH_WORDS_ANY_CASE = new RegExp(`\\b(${SPANISH_MONTHS.join('|')})\\b`, 'gi');

/**
 * Readable description for the new month: last month's text without the
 * month name or numbers ("Luz Edenor - Octubre 2026" -> "Luz Edenor").
 * Falls back to the original when nothing would be left.
 */
const cleanDescription = (description) => {
  const cleaned = String(description || '')
    .replace(/\(cuota \d+\/\d+\)/gi, '')
    .replace(MONTH_WORDS_ANY_CASE, ' ')
    .replace(/\b\d+([/.-]\d+)*\b/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–/.,:]+|[\s\-–/.,:]+$/g, '')
    .trim();
  return cleaned || String(description || '').trim();
};

/** Months between two {year, month} pairs (b - a). month is 1-12. */
const monthDiff = (a, b) => (b.year - a.year) * 12 + (b.month - a.month);

const monthKey = (year, month) => `${year}-${String(month).padStart(2, '0')}`;

const median = (values) => {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const round2 = (n) => Math.round(n * 100) / 100;

const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

const looksLikeFixedService = (key, categoryName) => {
  if (categoryName && normalizeDescription(categoryName).includes('servicio')) {
    return true;
  }
  return FIXED_SERVICE_KEYWORDS.some(word => {
    const pattern = new RegExp(`\\b${word}\\b`);
    return pattern.test(key);
  });
};

/**
 * First day (UTC) of the lookback window for a target month.
 * Pass to the database query as `date >= start AND date < end`.
 */
const lookbackRange = (targetYear, targetMonth, lookbackMonths = DEFAULTS.lookbackMonths) => ({
  start: new Date(Date.UTC(targetYear, targetMonth - 1 - lookbackMonths, 1)),
  end: new Date(Date.UTC(targetYear, targetMonth, 1)) // end of the target month
});

/**
 * Detect fixed expenses and suggest them for the target month.
 *
 * @param {Array} expenses - expenses from the lookback window AND the target
 *   month: { description, amount, date, categoryId, category?, paidById,
 *   installmentGroupId?, recurringExpenseId? }
 * @param {number} targetYear
 * @param {number} targetMonth - 1-12
 * @returns {Array} suggestions, most confident first
 */
const predictFixedExpenses = (expenses, targetYear, targetMonth, options = {}) => {
  const opts = { ...DEFAULTS, ...options };
  const target = { year: targetYear, month: targetMonth };

  const groups = new Map();
  const alreadyInTarget = new Set();

  for (const exp of expenses) {
    // Installments are created ahead of time, and recurring templates
    // already generate their own expenses: neither needs a suggestion.
    if (exp.installmentGroupId || exp.recurringExpenseId) continue;

    const key = normalizeDescription(exp.description);
    if (!key) continue;

    const d = new Date(exp.date);
    const when = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
    const diff = monthDiff(when, target);

    if (diff === 0) {
      alreadyInTarget.add(key);
      continue;
    }
    if (diff < 1 || diff > opts.lookbackMonths) continue;

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...exp, when, diff, day: d.getUTCDate(), amount: parseFloat(exp.amount) });
  }

  const suggestions = [];

  for (const [key, items] of groups) {
    if (alreadyInTarget.has(key)) continue;

    // Total per month (a bill paid in two parts counts once for the month)
    const byMonth = new Map();
    for (const item of items) {
      const mk = monthKey(item.when.year, item.when.month);
      const entry = byMonth.get(mk) || { total: 0, count: 0, diff: item.diff };
      entry.total += item.amount;
      entry.count += 1;
      byMonth.set(mk, entry);
    }

    const monthsSeen = byMonth.size;
    if (monthsSeen < opts.minMonthsSeen) continue;

    const averagePerMonth = items.length / monthsSeen;
    if (averagePerMonth > opts.maxAveragePerMonth) continue;

    const monthsSinceLastSeen = Math.min(...items.map(i => i.diff));
    if (monthsSinceLastSeen > opts.maxMonthsSinceLastSeen) continue;

    const monthlyTotals = [...byMonth.values()].sort((a, b) => a.diff - b.diff);
    const amounts = monthlyTotals.map(m => m.total);
    const mean = amounts.reduce((s, a) => s + a, 0) / amounts.length;
    const variance = amounts.reduce((s, a) => s + (a - mean) ** 2, 0) / amounts.length;
    const variation = mean > 0 ? Math.sqrt(variance) / mean : 1;

    // The latest charge is the best estimate: with inflation, prices
    // mostly go up, so the average would under-estimate.
    const lastAmount = monthlyTotals[0].total;
    const latest = items.reduce((a, b) => (b.diff < a.diff || (b.diff === a.diff && b.day > a.day) ? b : a));

    const categoryName = latest.category?.name || null;
    const isService = looksLikeFixedService(key, categoryName);

    // Confidence: how regularly it shows up (consecutive recent months
    // weigh most), how stable the amount is, plus a boost for known services.
    const recentWindow = Math.min(opts.lookbackMonths, 3);
    const recentHits = monthlyTotals.filter(m => m.diff <= recentWindow).length;
    const regularity = 0.5 * (monthsSeen / opts.lookbackMonths) + 0.5 * (recentHits / recentWindow);
    const stability = Math.max(0, 1 - variation);
    let confidence = 0.6 * regularity + 0.25 * stability + (isService ? 0.15 : 0);
    confidence = Math.min(1, round2(confidence));
    if (confidence < opts.minConfidence) continue;

    const dayOfMonth = Math.round(median(items.map(i => i.day)));
    const day = Math.min(dayOfMonth, daysInMonth(targetYear, targetMonth));

    suggestions.push({
      key,
      description: cleanDescription(latest.description),
      lastDescription: latest.description,
      categoryId: latest.categoryId || null,
      category: latest.category || null,
      paidById: latest.paidById || null,
      suggestedAmount: round2(lastAmount),
      averageAmount: round2(mean),
      lastAmount: round2(lastAmount),
      suggestedDate: new Date(Date.UTC(targetYear, targetMonth - 1, day)).toISOString(),
      dayOfMonth,
      monthsSeen,
      lookbackMonths: opts.lookbackMonths,
      isFixedService: isService,
      confidence
    });
  }

  return suggestions.sort((a, b) =>
    b.confidence - a.confidence || b.suggestedAmount - a.suggestedAmount
  );
};

module.exports = {
  predictFixedExpenses,
  normalizeDescription,
  lookbackRange,
  DEFAULTS
};

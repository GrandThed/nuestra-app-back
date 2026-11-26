/**
 * Weekly menu logic, free of database access so it is easy to test.
 *
 * The on-device model chooses the meals, but only from candidates built
 * here, and every pick is validated here too: household preferences, time
 * limits and "no repetir" ratings are enforced in code, never left to the
 * model's memory.
 */
const { applyPreferences, scaleQuantity, formatQuantity, normalizeText } = require('./recipes');

const MEALS = ['desayuno', 'almuerzo', 'merienda', 'cena'];
const PANTRY = new Set(['sal', 'aceite', 'aceite_de_oliva', 'agua', 'pimienta', 'azucar']);
const PROTEIN_CATEGORIES = ['carne', 'pescado', 'huevo', 'legumbre'];

// ---------- Dates (UTC calendar days) ----------

/** "2026-11-26" or a Date -> Date at 00:00 UTC of that calendar day. */
const toDay = (value) => {
  if (value instanceof Date) {
    return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return isNaN(d) ? null : d;
};

/** Monday of the week containing `day`. */
const weekStartOf = (day) => {
  const d = toDay(day);
  const offset = (d.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(d.getTime() - offset * 86400000);
};

const addDays = (day, n) => new Date(toDay(day).getTime() + n * 86400000);
const isoDay = (day) => toDay(day).toISOString().slice(0, 10);
const isWeekend = (day) => [0, 6].includes(toDay(day).getUTCDay());

// ---------- Recipe facts ----------

/** Main protein category of a recipe (for variety), or null. */
const mainProtein = (recipe, ingredientsById) => {
  for (const line of recipe.ingredients || []) {
    if (line.optional) continue;
    const ing = ingredientsById.get(line.ingredientId);
    if (ing && PROTEIN_CATEGORIES.includes(ing.category)) return ing.category;
  }
  return null;
};

/** How many required ingredients are in season in `month` (1-12). */
const seasonalCount = (recipe, ingredientsById, month) => {
  let count = 0;
  for (const line of recipe.ingredients || []) {
    const ing = ingredientsById.get(line.ingredientId);
    if (!line.optional && ing && (ing.seasonMonthsSouth || []).includes(month)) count++;
  }
  return count;
};

const totalMinutes = (r) => (r.prepMinutes || 0) + (r.cookMinutes || 0);

/** Time limit for a day from the household's food profile (null = none). */
const timeLimitFor = (day, profile) =>
  (isWeekend(day) ? profile?.weekendMaxMinutes : profile?.weekdayMaxMinutes) ?? null;

/**
 * Can `recipe` go on `day`/`meal`? Returns { ok, reasons }.
 * Hard rules only: preferences (dislikes, allergies, diets) and "no repetir".
 * The time limit is a soft rule: it is reported, not enforced, because a
 * person may pick a long recipe on purpose.
 */
const checkPick = ({ recipe, prefs, ingredientsById, ratings }) => {
  const verdict = applyPreferences(recipe, prefs, ingredientsById);
  const reasons = [...verdict.reasons];
  if (ratings?.get(recipe.id) === 1) reasons.push('la marcaron como "no repetir"');
  return { ok: reasons.length === 0, reasons, omit: verdict.omit };
};

/**
 * Recipes the model may choose for one slot, best first, with the reasons
 * that make each a good fit. Recipes already planned this week, excluded by
 * preferences, over the time limit or not meant for that meal are left out.
 *
 * @param recipes  [{ id, slug, title, mealTypes, prepMinutes, cookMinutes, country, dietTags, status, ingredients: [{ ingredientId, optional }] }]
 * @param context  { day, meal, prefs, ingredientsById, profile, weekRecipeIds:Set, recentRecipeIds:Set, ratings:Map, neighbourProteins:[] }
 */
const rankCandidates = (recipes, context) => {
  const { day, meal, prefs, ingredientsById, profile } = context;
  const month = toDay(day).getUTCMonth() + 1;
  const limit = timeLimitFor(day, profile);
  const liked = new Set((profile?.cuisines || []));
  const out = [];

  for (const recipe of recipes) {
    if (meal && !(recipe.mealTypes || []).includes(meal)) continue;
    if (context.weekRecipeIds?.has(recipe.id)) continue;
    if (limit && totalMinutes(recipe) > limit) continue;
    const check = checkPick({ recipe, prefs, ingredientsById, ratings: context.ratings });
    if (!check.ok) continue;

    const why = [];
    let score = 0;
    const verdict = applyPreferences(recipe, prefs, ingredientsById);
    if (verdict.liked.length) {
      score += 2 * verdict.liked.length;
      why.push(`tiene ${verdict.liked.join(', ')}, que les gusta`);
    }
    if (context.ratings?.get(recipe.id) === 3) {
      score += 2;
      why.push('la marcaron para repetir');
    }
    const seasonal = seasonalCount(recipe, ingredientsById, month);
    if (seasonal) {
      score += Math.min(seasonal, 3) * 0.7;
      why.push('ingredientes de estación');
    }
    if (liked.has(recipe.country)) {
      score += 1;
      why.push('cocina que les gusta');
    }
    const protein = mainProtein(recipe, ingredientsById);
    if (protein && (context.neighbourProteins || []).includes(protein)) {
      score -= 1.5; // same protein as the day before or after
    }
    if (context.recentRecipeIds?.has(recipe.id)) score -= 1;
    if (recipe.status === 'reviewed') score += 0.3;
    if (limit && totalMinutes(recipe) <= limit * 0.6) why.push('rápida');

    out.push({ recipe, score, why, omit: check.omit, minutes: totalMinutes(recipe) });
  }
  return out.sort((a, b) => b.score - a.score || a.recipe.title.localeCompare(b.recipe.title));
};

// ---------- Shopping list ----------

/**
 * Add up the ingredients of the week's planned recipes.
 *
 * @param entries [{ servings, status, recipe: { servings, ingredients: [{ ingredientId, name, quantity, unit, optional }] } }]
 * @returns { groups: [{ category, items: [{ key, name, display, quantities, pantry, optional, checked }] }] }
 */
const buildShoppingList = (entries, ingredientsById, checkedKeys = []) => {
  const checked = new Set(checkedKeys);
  const items = new Map();

  for (const entry of entries) {
    if (!entry.recipe || entry.status === 'skipped' || entry.leftoverOfId) continue;
    const factor = (entry.servings || entry.recipe.servings) / entry.recipe.servings;
    for (const line of entry.recipe.ingredients) {
      const ing = line.ingredientId ? ingredientsById.get(line.ingredientId) : null;
      const name = ing?.name || line.name || line.ingredientId;
      const key = ing ? ing.id : `x:${normalizeText(name).replace(/ /g, '_')}`;
      if (!items.has(key)) {
        items.set(key, {
          key,
          name,
          category: ing?.category || 'otros',
          pantry: PANTRY.has(ing?.id),
          optional: true,
          byUnit: new Map()
        });
      }
      const item = items.get(key);
      item.optional = item.optional && !!line.optional;
      const qty = line.quantity == null ? null : line.quantity * factor;
      const prev = item.byUnit.get(line.unit);
      item.byUnit.set(line.unit, prev == null || qty == null ? (prev ?? qty) : prev + qty);
    }
  }

  const order = ['verdura', 'fruta', 'hierba', 'carne', 'pescado', 'huevo', 'lacteo', 'legumbre', 'cereal', 'conserva', 'condimento', 'especia', 'almacen', 'liquido', 'otros'];
  const groups = new Map();
  for (const item of items.values()) {
    const quantities = [...item.byUnit.entries()].map(([unit, q]) => {
      const rounded = scaleQuantity(q, unit, 1);
      return { unit, quantity: rounded, display: formatQuantity(rounded, unit) };
    });
    const display = quantities.map(q => q.display).filter(d => d !== 'a gusto').join(' + ') || 'a gusto';
    const category = item.pantry ? 'tenes_en_casa' : item.category;
    if (!groups.has(category)) groups.set(category, []);
    groups.get(category).push({
      key: item.key,
      name: item.name,
      display,
      quantities,
      pantry: item.pantry,
      optional: item.optional,
      checked: checked.has(item.key)
    });
  }

  const rank = (c) => (c === 'tenes_en_casa' ? 99 : order.indexOf(c) === -1 ? 98 : order.indexOf(c));
  return {
    groups: [...groups.entries()]
      .sort((a, b) => rank(a[0]) - rank(b[0]))
      .map(([category, list]) => ({
        category,
        items: list.sort((a, b) => a.name.localeCompare(b.name, 'es'))
      }))
  };
};

// ---------- Free-form recipes (photo / manual) ----------

const UNIT_WORDS = [
  [/^(g|gr|grs|gramo|gramos)$/, 'g', 1],
  [/^(kg|kgs|kilo|kilos|kilogramo|kilogramos)$/, 'g', 1000],
  [/^(ml|cc|mililitro|mililitros)$/, 'ml', 1],
  [/^(l|lt|lts|litro|litros)$/, 'ml', 1000],
  [/^(cda|cdas|cucharada|cucharadas)$/, 'cda', 1],
  [/^(cdita|cditas|cucharadita|cucharaditas|cdta)$/, 'cdita', 1],
  [/^(taza|tazas)$/, 'taza', 1],
  [/^(diente|dientes)$/, 'diente', 1],
  [/^(pizca|pizcas)$/, 'pizca', 1],
  [/^(a gusto|c n|cantidad necesaria)$/, 'a_gusto', 1], // 'c/n' normalizes to 'c n'
  [/^(u|un|una|unidad|unidades|uds?)?$/, 'unidad', 1]
];

/** Turn a free unit ("gramos", "kg", "cucharadas") into ours, scaling the quantity. */
const normalizeUnit = (unit, quantity) => {
  const word = normalizeText(unit || '');
  for (const [pattern, canonical, factor] of UNIT_WORDS) {
    if (pattern.test(word)) {
      if (canonical === 'a_gusto') return { unit: 'a_gusto', quantity: null };
      return { unit: canonical, quantity: quantity == null ? null : quantity * factor };
    }
  }
  return null;
};

module.exports = {
  MEALS,
  toDay,
  weekStartOf,
  addDays,
  isoDay,
  isWeekend,
  mainProtein,
  seasonalCount,
  timeLimitFor,
  checkPick,
  rankCandidates,
  buildShoppingList,
  normalizeUnit
};

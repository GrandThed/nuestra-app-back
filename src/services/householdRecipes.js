/**
 * Recipes a household adds itself: typed in a form or read from a photo by
 * the on-device model. Input is loose (quantities as text, free unit words,
 * ingredient names as written); this turns it into catalog-shaped rows.
 */
const crypto = require('crypto');
const { normalizeText, findIngredient, buildSearchText } = require('./recipes');
const { normalizeUnit, MEALS } = require('./menus');

const FRACTION_CHARS = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3 };

/** "2", "1,5", "1/2", "1 1/2", "½", "1½", 3 -> number; "" / "a gusto" -> null. */
const parseLooseQuantity = (raw) => {
  if (typeof raw === 'number') return raw > 0 ? raw : null;
  let text = String(raw ?? '').trim().replace(',', '.');
  if (!text) return null;
  let extra = 0;
  for (const [ch, value] of Object.entries(FRACTION_CHARS)) {
    if (text.includes(ch)) {
      extra += value;
      text = text.replace(ch, ' ').trim();
    }
  }
  let m;
  if ((m = /^(\d+)\s+(\d+)\/(\d+)$/.exec(text))) return +m[1] + +m[2] / +m[3] + extra;
  if ((m = /^(\d+)\/(\d+)$/.exec(text))) return +m[1] / +m[2] + extra;
  if ((m = /^(\d+(?:\.\d+)?)$/.exec(text))) return +m[1] + extra;
  if (!text && extra) return extra;
  return null;
};

/**
 * Find the catalog ingredient inside a free name: "cebollas moradas grandes"
 * -> cebolla_morada, "dientes de ajo" -> ajo. Tries the longest phrases first.
 */
const resolveIngredient = (name, ingredients) => {
  const direct = findIngredient(name, ingredients);
  if (direct) return direct;
  const words = normalizeText(name).split(' ').filter(Boolean);
  for (let len = Math.min(words.length, 4); len >= 1; len--) {
    for (let start = 0; start + len <= words.length; start++) {
      const phrase = words.slice(start, start + len).join(' ');
      if (len === 1 && phrase.length < 3) continue;
      const found = findIngredient(phrase, ingredients);
      if (found) return found;
    }
  }
  return null;
};

const slugify = (title) => normalizeText(title).replace(/ /g, '-').slice(0, 60).replace(/-+$/, '') || 'receta';

/**
 * Validate and convert a loose recipe. Returns { errors } or { recipe, lines, steps, unmatched }.
 * @param input { title, summary?, servings, prepMinutes?, cookMinutes?, mealTypes?, country?,
 *                ingredients: [{ name, quantity?, unit?, preparation?, optional? }], steps: [string], origin? }
 */
const buildHouseholdRecipe = (input, ingredients, { householdId, userId }) => {
  const errors = [];
  const title = String(input.title || '').trim();
  if (title.length < 2 || title.length > 100) errors.push('title must be 2-100 characters');
  const servings = Number(input.servings ?? 2);
  if (!Number.isInteger(servings) || servings < 1 || servings > 50) errors.push('servings must be 1-50');
  const minutes = (v) => (v === undefined || v === null || v === '' ? 0 : Number(v));
  const prepMinutes = minutes(input.prepMinutes);
  const cookMinutes = minutes(input.cookMinutes);
  if (![prepMinutes, cookMinutes].every(m => Number.isInteger(m) && m >= 0 && m <= 2880)) {
    errors.push('prepMinutes/cookMinutes must be whole minutes');
  }
  const mealTypes = (input.mealTypes?.length ? input.mealTypes : ['almuerzo', 'cena']);
  if (!mealTypes.every(m => MEALS.includes(m) || ['postre', 'entrada', 'acompanamiento', 'snack'].includes(m))) {
    errors.push('unknown meal type');
  }
  const country = input.country ? String(input.country).toUpperCase() : 'AR';
  if (!/^[A-Z]{2}$/.test(country)) errors.push('country must be an ISO code like AR');
  if (!Array.isArray(input.ingredients) || input.ingredients.length < 1 || input.ingredients.length > 60) {
    errors.push('1-60 ingredients are required');
  }
  const steps = (Array.isArray(input.steps) ? input.steps : [])
    .map(s => String(typeof s === 'object' && s ? s.text : s).trim())
    .filter(Boolean);
  if (steps.length < 1 || steps.length > 40 || steps.some(s => s.length > 800)) {
    errors.push('1-40 steps of up to 800 characters are required');
  }
  if (errors.length) return { errors };

  const unmatched = [];
  const lines = input.ingredients.map((raw, i) => {
    const name = String(raw.name || '').trim().slice(0, 80);
    const quantity = parseLooseQuantity(raw.quantity);
    const unit = normalizeUnit(raw.unit, quantity) ||
      { unit: quantity == null ? 'a_gusto' : 'unidad', quantity };
    const ing = resolveIngredient(name, ingredients);
    if (!ing) unmatched.push(name);
    const originalText = [raw.quantity, raw.unit, name].filter(v => v !== undefined && v !== null && v !== '').join(' ');
    return {
      position: i + 1,
      group: raw.group ? String(raw.group).slice(0, 60) : null,
      ingredientId: ing?.id ?? null,
      name: ing ? null : name,
      quantity: unit.unit === 'a_gusto' ? null : unit.quantity,
      unit: unit.quantity == null && unit.unit !== 'a_gusto' && unit.unit !== 'pizca' ? 'a_gusto' : unit.unit,
      originalText: originalText.slice(0, 120) || null,
      preparation: raw.preparation ? String(raw.preparation).slice(0, 80) : null,
      optional: !!raw.optional
    };
  });
  if (lines.some(l => !l.ingredientId && !l.name)) return { errors: ['every ingredient needs a name'] };

  // Diet tags only when every ingredient is known (otherwise we can't vouch)
  const byId = new Map(ingredients.map(i => [i.id, i]));
  const dietTags = [];
  if (!unmatched.length) {
    const required = lines.filter(l => !l.optional).map(l => byId.get(l.ingredientId));
    const has = (test) => required.some(test);
    if (!has(i => (i.allergens || []).includes('gluten'))) dietTags.push('sin_tacc');
    if (!has(i => (i.allergens || []).includes('leche'))) dietTags.push('sin_lactosa');
    if (!has(i => (i.allergens || []).includes('huevo'))) dietTags.push('sin_huevo');
    if (!has(i => ['carne', 'pescado'].includes(i.category))) dietTags.push('vegetariana');
    if (!has(i => ['carne', 'pescado', 'huevo', 'lacteo'].includes(i.category))) dietTags.push('vegana');
  }
  // Processed meats can carry TACC: never claim sin_tacc with them
  if (lines.some(l => ['chorizo_colorado', 'panceta'].includes(l.ingredientId))) {
    const i = dietTags.indexOf('sin_tacc');
    if (i >= 0) dietTags.splice(i, 1);
  }

  const summary = String(input.summary || '').trim().slice(0, 200) ||
    `Receta de la casa con ${lines.slice(0, 3).map(l => byId.get(l.ingredientId)?.name || l.name).join(', ')}.`;
  const recipe = {
    slug: `${slugify(title)}-${crypto.randomBytes(3).toString('hex')}`,
    householdId,
    createdById: userId,
    origin: input.origin === 'photo' ? 'photo' : 'manual',
    title,
    summary,
    country,
    region: null,
    cuisine: null,
    mealTypes,
    servings,
    prepMinutes,
    cookMinutes,
    difficulty: 2,
    costLevel: null,
    dietTags,
    tips: [],
    source: null,
    license: 'own',
    attribution: null,
    status: 'draft'
  };
  // Index names too, so uncatalogued ingredients are searchable
  recipe.searchText = normalizeText([
    buildSearchText({ ...recipe, ingredients: lines.filter(l => l.ingredientId).map(l => ({ ingredient: l.ingredientId })) }, byId),
    ...lines.filter(l => l.name).map(l => l.name)
  ].join(' '));

  return {
    recipe,
    lines,
    steps: steps.map((text, i) => ({ position: i + 1, text, timerSeconds: null })),
    unmatched
  };
};

module.exports = { parseLooseQuantity, resolveIngredient, buildHouseholdRecipe, slugify };

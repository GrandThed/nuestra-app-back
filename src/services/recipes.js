/**
 * Recipe catalog logic, kept free of database access so it is easy to test.
 *
 * The model never does arithmetic: quantities are scaled, filtered by the
 * household's food preferences and formatted here.
 */

const UNITS = ['g', 'ml', 'unidad', 'diente', 'cda', 'cdita', 'taza', 'pizca', 'a_gusto'];
const PREFERENCE_KINDS = ['dislike', 'allergy', 'like', 'diet'];
const DIET_TAGS = ['vegetariana', 'vegana', 'sin_tacc', 'sin_lactosa', 'sin_huevo'];

/** ISO code -> Spanish name, plus words people use to ask ("peruana"). */
const COUNTRIES = {
  AR: ['argentina', 'argentino', 'criolla', 'criollo'],
  UY: ['uruguay', 'uruguaya', 'uruguayo'],
  CL: ['chile', 'chilena', 'chileno'],
  PE: ['peru', 'peruana', 'peruano'],
  BO: ['bolivia', 'boliviana', 'boliviano'],
  PY: ['paraguay', 'paraguaya', 'paraguayo'],
  BR: ['brasil', 'brasilera', 'brasileña', 'brasileno', 'brasilero'],
  VE: ['venezuela', 'venezolana', 'venezolano'],
  CO: ['colombia', 'colombiana', 'colombiano'],
  MX: ['mexico', 'mexicana', 'mexicano'],
  CU: ['cuba', 'cubana', 'cubano'],
  US: ['estados unidos', 'americana', 'estadounidense'],
  ES: ['espana', 'española', 'espanola', 'español', 'espanol'],
  IT: ['italia', 'italiana', 'italiano'],
  FR: ['francia', 'francesa', 'frances'],
  DE: ['alemania', 'alemana', 'aleman'],
  GR: ['grecia', 'griega', 'griego'],
  PT: ['portugal', 'portuguesa', 'portugues'],
  GB: ['inglaterra', 'reino unido', 'inglesa', 'britanica'],
  MA: ['marruecos', 'marroqui'],
  LB: ['libano', 'libanesa', 'libanes'],
  TR: ['turquia', 'turca', 'turco'],
  IN: ['india', 'hindu', 'indio'],
  CN: ['china', 'chino'],
  JP: ['japon', 'japonesa', 'japones'],
  KR: ['corea', 'coreana', 'coreano'],
  TH: ['tailandia', 'tailandesa', 'tailandes'],
  VN: ['vietnam', 'vietnamita']
};

const STOPWORDS = new Set([
  'a', 'al', 'algo', 'con', 'de', 'del', 'el', 'en', 'la', 'las', 'lo', 'los',
  'para', 'por', 'que', 'sin', 'un', 'una', 'unos', 'unas', 'y', 'o', 'receta',
  'recetas', 'comida', 'plato', 'platos', 'quiero', 'hacer', 'algun', 'alguna',
  'rico', 'rica', 'facil', 'hoy'
]);

/** Lowercase, no accents, only letters/digits/spaces. */
const normalizeText = (text) => String(text || '')
  .toLowerCase()
  .normalize('NFD')
  .replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9ñ]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * Spanish singular for matching: "-es" only after a consonant (limones ->
 * limon, nueces -> nuez), plain "-s" after a vowel (dientes -> diente,
 * papas -> papa, tomates -> tomate).
 */
const singular = (word) => {
  if (word.length > 4 && word.endsWith('ces')) return `${word.slice(0, -3)}z`;
  if (word.length > 4 && /[lrndjys]es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
};

/** Words of a search query worth matching. */
const searchTokens = (query) => normalizeText(query)
  .split(' ')
  .filter(w => w.length > 1 && !STOPWORDS.has(w))
  .map(singular);

/** Country code from a code or a word ("PE", "peruana", "Perú"). */
const resolveCountry = (input) => {
  if (!input) return null;
  const raw = String(input).trim();
  if (/^[A-Za-z]{2}$/.test(raw) && COUNTRIES[raw.toUpperCase()]) return raw.toUpperCase();
  const word = normalizeText(raw);
  for (const [code, words] of Object.entries(COUNTRIES)) {
    if (words.some(w => normalizeText(w) === word)) return code;
  }
  return null;
};

const countryName = (code) => (COUNTRIES[code] || [])[0] || code;

/** Text indexed for search: title, summary, cuisine, country, tags, ingredients. */
const buildSearchText = (recipe, ingredientsById) => {
  const parts = [
    recipe.title,
    recipe.summary,
    recipe.cuisine,
    recipe.region,
    ...(COUNTRIES[recipe.country] || []),
    ...(recipe.mealTypes || []),
    ...(recipe.dietTags || [])
  ];
  for (const line of recipe.ingredients || []) {
    const ing = ingredientsById.get(line.ingredient);
    if (ing) parts.push(ing.name, ...(ing.aliases || []));
  }
  return normalizeText(parts.filter(Boolean).join(' '));
};

/**
 * Checks beyond the JSON Schema: ingredients exist, quantities make sense,
 * declared diet tags agree with the ingredients. Returns a list of errors.
 */
const validateRecipe = (recipe, ingredientsById) => {
  const errors = [];
  const where = (i) => `ingredients[${i}]`;
  const used = [];

  (recipe.ingredients || []).forEach((line, i) => {
    const ing = ingredientsById.get(line.ingredient);
    if (!ing) {
      errors.push(`${where(i)}: unknown ingredient "${line.ingredient}" (add it to data/ingredients.json)`);
      return;
    }
    used.push({ ing, optional: !!line.optional });
    if (!UNITS.includes(line.unit)) errors.push(`${where(i)}: unknown unit "${line.unit}"`);
    const isFree = line.unit === 'a_gusto';
    if (isFree && line.quantity != null) errors.push(`${where(i)}: "a_gusto" takes no quantity`);
    if (!isFree && line.unit !== 'pizca' && !(line.quantity > 0)) {
      errors.push(`${where(i)}: quantity is required for unit "${line.unit}"`);
    }
    if (line.unit === 'diente' && line.ingredient !== 'ajo') {
      errors.push(`${where(i)}: "diente" is only for ajo`);
    }
  });

  // Declared diets must hold for the non-optional ingredients
  const required = used.filter(u => !u.optional).map(u => u.ing);
  const tags = new Set(recipe.dietTags || []);
  const conflict = (tag, test, what) => {
    const bad = required.filter(test).map(i => i.name);
    if (tags.has(tag) && bad.length) errors.push(`dietTags: "${tag}" but contains ${what}: ${bad.join(', ')}`);
  };
  conflict('sin_tacc', i => (i.allergens || []).includes('gluten'), 'gluten');
  conflict('sin_lactosa', i => (i.allergens || []).includes('leche'), 'leche');
  conflict('sin_huevo', i => (i.allergens || []).includes('huevo'), 'huevo');
  conflict('vegetariana', i => ['carne', 'pescado'].includes(i.category), 'carne o pescado');
  conflict('vegana', i => ['carne', 'pescado', 'huevo', 'lacteo'].includes(i.category), 'productos animales');

  if (recipe.license && ['cc-by', 'cc-by-sa'].includes(recipe.license) && !recipe.attribution) {
    errors.push('attribution is required for this license');
  }
  return errors;
};

/** Checks on the ingredient catalog: unique ids and aliases. */
const validateCatalog = (ingredients) => {
  const errors = [];
  const ids = new Set();
  const names = new Map();
  for (const ing of ingredients) {
    if (ids.has(ing.id)) errors.push(`duplicate ingredient id "${ing.id}"`);
    ids.add(ing.id);
    for (const n of [ing.name, ...(ing.aliases || [])].map(normalizeText)) {
      if (names.has(n) && names.get(n) !== ing.id) {
        errors.push(`name "${n}" used by both "${names.get(n)}" and "${ing.id}"`);
      }
      names.set(n, ing.id);
    }
  }
  return errors;
};

/** Find a catalog ingredient by id, name or alias ("betarraga" -> remolacha). */
const findIngredient = (text, ingredients) => {
  const wanted = normalizeText(text);
  if (!wanted) return null;
  const exact = ingredients.find(i => i.id === wanted.replace(/ /g, '_') ||
    [i.name, ...(i.aliases || [])].some(n => normalizeText(n) === wanted));
  if (exact) return exact;
  // Plurals on every word: "cebollas moradas" -> "cebolla morada"
  const singularWords = (t) => t.split(' ').map(singular).join(' ');
  const one = singularWords(wanted);
  return ingredients.find(i =>
    [i.name, ...(i.aliases || [])].some(n => singularWords(normalizeText(n)) === one)) || null;
};

// ---------- Scaling ----------

const STEP_BY_UNIT = { unidad: 0.5, diente: 1, cda: 0.5, cdita: 0.25, taza: 0.25 };

/** Scale a quantity and round it to something you can measure. */
const scaleQuantity = (quantity, unit, factor) => {
  if (quantity == null || unit === 'a_gusto' || unit === 'pizca') return quantity ?? null;
  const raw = quantity * factor;
  if (unit === 'g' || unit === 'ml') {
    if (raw >= 100) return Math.round(raw / 10) * 10;
    if (raw >= 20) return Math.round(raw / 5) * 5;
    return Math.max(1, Math.round(raw));
  }
  const step = STEP_BY_UNIT[unit] || 0.5;
  return Math.max(step, Math.round(raw / step) * step);
};

const FRACTIONS = { 0.25: '¼', 0.5: '½', 0.75: '¾' };
const UNIT_LABELS = {
  g: ['g', 'g'], ml: ['ml', 'ml'], unidad: ['', ''], diente: ['diente', 'dientes'],
  cda: ['cda', 'cdas'], cdita: ['cdita', 'cditas'], taza: ['taza', 'tazas'], pizca: ['pizca', 'pizcas']
};

/** "1½ cdas", "500 g", "2 dientes", "a gusto". */
const formatQuantity = (quantity, unit) => {
  if (unit === 'a_gusto' || quantity == null) return unit === 'pizca' ? '1 pizca' : 'a gusto';
  if (unit === 'g' && quantity >= 1000) return `${(quantity / 1000).toLocaleString('es-AR')} kg`;
  if (unit === 'ml' && quantity >= 1000) return `${(quantity / 1000).toLocaleString('es-AR')} l`;
  const whole = Math.floor(quantity);
  const rest = Math.round((quantity - whole) * 100) / 100;
  const number = FRACTIONS[rest]
    ? `${whole || ''}${FRACTIONS[rest]}`
    : quantity.toLocaleString('es-AR');
  const [one, many] = UNIT_LABELS[unit] || [unit, unit];
  const label = quantity > 1 ? many : one;
  return label ? `${number} ${label}` : number;
};

// ---------- Household preferences ----------

/** Does an ingredient match a preference target? */
const matchesTarget = (pref, ing) =>
  (pref.ingredientId && pref.ingredientId === ing.id) ||
  (pref.category && pref.category === ing.category) ||
  (pref.allergen && (ing.allergens || []).includes(pref.allergen));

const preferenceLabel = (pref, ingredientsById) => {
  if (pref.ingredientId) return ingredientsById.get(pref.ingredientId)?.name || pref.ingredientId;
  return pref.category || pref.allergen || pref.dietTag;
};

/**
 * Apply the household's preferences to one recipe.
 * - dislike/allergy on a required ingredient: the recipe is excluded;
 *   on an optional ingredient: kept, with that ingredient listed to omit.
 * - diet: the recipe must carry that diet tag.
 * - like: counts towards ranking.
 * @param recipe { dietTags, ingredients: [{ ingredientId, optional }] }
 */
const applyPreferences = (recipe, prefs, ingredientsById) => {
  const result = { excluded: false, reasons: [], omit: [], liked: [] };
  for (const pref of prefs) {
    if (pref.kind === 'diet') {
      if (!(recipe.dietTags || []).includes(pref.dietTag)) {
        result.excluded = true;
        result.reasons.push(`no es ${pref.dietTag}`);
      }
      continue;
    }
    for (const line of recipe.ingredients) {
      const ing = ingredientsById.get(line.ingredientId);
      if (!ing || !matchesTarget(pref, ing)) continue;
      if (pref.kind === 'like') {
        result.liked.push(ing.name);
      } else if (line.optional) {
        result.omit.push(ing.name);
      } else {
        result.excluded = true;
        const why = pref.kind === 'allergy' ? 'alergia' : 'no les gusta';
        result.reasons.push(`${why}: ${preferenceLabel(pref, ingredientsById)} (${ing.name})`);
      }
    }
  }
  result.omit = [...new Set(result.omit)];
  result.liked = [...new Set(result.liked)];
  return result;
};

/**
 * Validate a preference from the API. Returns { error } or { value } with
 * the target resolved against the catalog (names and aliases accepted).
 */
const parsePreference = (body, ingredients) => {
  const kind = body.kind;
  if (!PREFERENCE_KINDS.includes(kind)) {
    return { error: `kind must be one of ${PREFERENCE_KINDS.join(', ')}` };
  }
  const value = { kind, note: body.note ? String(body.note).slice(0, 200) : null };
  if (kind === 'diet') {
    if (!DIET_TAGS.includes(body.dietTag)) return { error: `dietTag must be one of ${DIET_TAGS.join(', ')}` };
    return { value: { ...value, dietTag: body.dietTag } };
  }
  if (body.ingredient) {
    const ing = findIngredient(body.ingredient, ingredients);
    if (!ing) return { error: `Unknown ingredient "${body.ingredient}"` };
    return { value: { ...value, ingredientId: ing.id }, ingredient: ing };
  }
  if (body.category) return { value: { ...value, category: String(body.category) } };
  if (body.allergen) return { value: { ...value, allergen: String(body.allergen) } };
  return { error: 'Give an ingredient, a category or an allergen' };
};

// ---------- Ranking ----------

/** Score a recipe for a query: title hits count most; likes and reviews help. */
const scoreRecipe = (recipe, tokens, liked = 0) => {
  const title = normalizeText(recipe.title);
  let score = 0;
  for (const t of tokens) {
    if (title.includes(t)) score += 3;
    else if (recipe.searchText.includes(t)) score += 1;
  }
  if (recipe.status === 'reviewed') score += 0.5;
  return score + liked;
};

module.exports = {
  UNITS,
  DIET_TAGS,
  PREFERENCE_KINDS,
  COUNTRIES,
  normalizeText,
  singular,
  searchTokens,
  resolveCountry,
  countryName,
  buildSearchText,
  validateRecipe,
  validateCatalog,
  findIngredient,
  scaleQuantity,
  formatQuantity,
  applyPreferences,
  parsePreference,
  scoreRecipe
};

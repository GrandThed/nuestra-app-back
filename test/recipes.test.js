const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  searchTokens,
  resolveCountry,
  findIngredient,
  scaleQuantity,
  formatQuantity,
  applyPreferences,
  parsePreference,
  validateRecipe,
  validateCatalog
} = require('../src/services/recipes');
const { loadCatalog, toRows } = require('../scripts/import-recipes');

const DATA = path.join(__dirname, '..', 'data');
const catalog = loadCatalog(DATA);
const byId = catalog.ingredientsById;

test('the real catalog validates', () => {
  assert.ok(catalog.ingredients.length >= 100);
  assert.ok(catalog.recipes.length >= 12);
});

test('search tokens drop filler words and plurals', () => {
  assert.deepEqual(searchTokens('Quiero una receta con papas y huevos'), ['papa', 'huevo']);
  assert.deepEqual(searchTokens('Guiso de LENTEJAS'), ['guiso', 'lenteja']);
  assert.deepEqual(searchTokens(''), []);
});

test('countries resolve from codes and words', () => {
  assert.equal(resolveCountry('pe'), 'PE');
  assert.equal(resolveCountry('peruana'), 'PE');
  assert.equal(resolveCountry('Perú'), 'PE');
  assert.equal(resolveCountry('mexicana'), 'MX');
  assert.equal(resolveCountry('narnia'), null);
});

test('ingredients are found by name, alias and plural', () => {
  assert.equal(findIngredient('betarraga', catalog.ingredients).id, 'remolacha');
  assert.equal(findIngredient('Remolachas', catalog.ingredients).id, 'remolacha');
  assert.equal(findIngredient('aguacate', catalog.ingredients).id, 'palta');
  assert.equal(findIngredient('calabacín', catalog.ingredients).id, 'zucchini');
  assert.equal(findIngredient('kryptonita', catalog.ingredients), null);
});

test('scaling rounds to measurable amounts', () => {
  assert.equal(scaleQuantity(500, 'g', 1.5), 750);
  assert.equal(scaleQuantity(250, 'g', 6 / 4), 380); // 375 -> nearest 10
  assert.equal(scaleQuantity(6, 'unidad', 1 / 4), 1.5);
  assert.equal(scaleQuantity(1, 'unidad', 1 / 4), 0.5); // never zero
  assert.equal(scaleQuantity(1, 'cdita', 1 / 3), 0.25);
  assert.equal(scaleQuantity(1, 'diente', 1 / 2), 1);
  assert.equal(scaleQuantity(null, 'a_gusto', 3), null);
});

test('quantities read naturally in Spanish', () => {
  assert.equal(formatQuantity(1.5, 'cda'), '1½ cdas');
  assert.equal(formatQuantity(0.5, 'unidad'), '½');
  assert.equal(formatQuantity(1000, 'g'), '1 kg');
  assert.equal(formatQuantity(2, 'diente'), '2 dientes');
  assert.equal(formatQuantity(null, 'a_gusto'), 'a gusto');
});

// Recipes as the database returns them (ingredientId + optional)
const asDb = (slug) => {
  const recipe = catalog.recipes.find(r => r.slug === slug);
  const rows = toRows(recipe, byId);
  return { ...rows.recipe, ingredients: rows.ingredients };
};

test('a disliked required ingredient excludes the recipe', () => {
  const prefs = [{ kind: 'dislike', ingredientId: 'remolacha' }];
  const verdict = applyPreferences(asDb('ensalada-de-remolacha'), prefs, byId);
  assert.equal(verdict.excluded, true);
  assert.match(verdict.reasons[0], /remolacha/);
  assert.equal(applyPreferences(asDb('locro'), prefs, byId).excluded, false);
});

test('a disliked optional ingredient keeps the recipe and says to omit it', () => {
  const prefs = [{ kind: 'dislike', ingredientId: 'cebolla' }];
  const tortilla = applyPreferences(asDb('tortilla-de-papas'), prefs, byId);
  assert.equal(tortilla.excluded, false);
  assert.deepEqual(tortilla.omit, ['cebolla']);
  assert.equal(applyPreferences(asDb('locro'), prefs, byId).excluded, true);
});

test('allergens, categories, diets and likes', () => {
  assert.equal(applyPreferences(asDb('milanesas-de-carne'), [{ kind: 'allergy', allergen: 'gluten' }], byId).excluded, true);
  assert.equal(applyPreferences(asDb('ceviche-de-pescado'), [{ kind: 'dislike', category: 'pescado' }], byId).excluded, true);
  assert.equal(applyPreferences(asDb('locro'), [{ kind: 'diet', dietTag: 'vegetariana' }], byId).excluded, true);
  assert.equal(applyPreferences(asDb('ratatouille'), [{ kind: 'diet', dietTag: 'vegetariana' }], byId).excluded, false);
  assert.deepEqual(applyPreferences(asDb('ratatouille'), [{ kind: 'like', ingredientId: 'berenjena' }], byId).liked, ['berenjena']);
});

test('preferences resolve aliases and reject bad input', () => {
  const ok = parsePreference({ kind: 'dislike', ingredient: 'beterraga' }, catalog.ingredients);
  assert.equal(ok.value.ingredientId, 'remolacha');
  assert.ok(parsePreference({ kind: 'hate', ingredient: 'ajo' }, catalog.ingredients).error);
  assert.ok(parsePreference({ kind: 'dislike', ingredient: 'kryptonita' }, catalog.ingredients).error);
  assert.ok(parsePreference({ kind: 'diet', dietTag: 'carnivora' }, catalog.ingredients).error);
  assert.equal(parsePreference({ kind: 'diet', dietTag: 'vegana' }, catalog.ingredients).value.dietTag, 'vegana');
});

test('declared diet tags must agree with the ingredients', () => {
  const recipe = {
    dietTags: ['vegana', 'sin_tacc'],
    ingredients: [
      { ingredient: 'huevo', quantity: 2, unit: 'unidad' },
      { ingredient: 'spaghetti', quantity: 400, unit: 'g' },
      { ingredient: 'queso_parmesano', quantity: 40, unit: 'g', optional: true }
    ]
  };
  const errors = validateRecipe(recipe, byId);
  assert.ok(errors.some(e => e.includes('"vegana"')), errors.join('; '));
  assert.ok(errors.some(e => e.includes('"sin_tacc"')), errors.join('; '));
});

test('quantity and unit rules are enforced', () => {
  const errors = validateRecipe({
    dietTags: [],
    ingredients: [
      { ingredient: 'sal', quantity: 5, unit: 'a_gusto' },
      { ingredient: 'papa', quantity: null, unit: 'g' },
      { ingredient: 'cebolla', quantity: 1, unit: 'diente' },
      { ingredient: 'unicornio', quantity: 1, unit: 'unidad' }
    ]
  }, byId);
  assert.equal(errors.length, 4, errors.join('; '));
});

test('duplicate names across ingredients are caught', () => {
  const errors = validateCatalog([
    { id: 'papa', name: 'papa', category: 'verdura' },
    { id: 'patata', name: 'patata', aliases: ['papa'], category: 'verdura' }
  ]);
  assert.equal(errors.length, 1);
});

test('the loader rejects a recipe file that breaks the schema', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recipes-'));
  fs.cpSync(DATA, dir, { recursive: true });
  const file = path.join(dir, 'recipes', 'locro.json');
  const broken = JSON.parse(fs.readFileSync(file, 'utf8'));
  broken.servings = 0;
  broken.country = 'Argentina';
  fs.writeFileSync(file, JSON.stringify(broken));
  assert.throws(() => loadCatalog(dir), /servings|country/);
  fs.rmSync(dir, { recursive: true, force: true });
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { loadCatalog, toRows } = require('../scripts/import-recipes');
const {
  weekStartOf, addDays, isoDay, timeLimitFor, checkPick, rankCandidates, buildShoppingList, normalizeUnit
} = require('../src/services/menus');
const { parseLooseQuantity, resolveIngredient, buildHouseholdRecipe } = require('../src/services/householdRecipes');

const catalog = loadCatalog(path.join(__dirname, '..', 'data'));
const byId = catalog.ingredientsById;
// Recipes as the database returns them
const recipes = catalog.recipes.map((r, i) => {
  const rows = toRows(r, byId);
  return { id: `r${i}`, ...rows.recipe, ingredients: rows.ingredients };
});
const bySlug = (slug) => recipes.find(r => r.slug === slug);

test('weeks start on Monday (UTC calendar days)', () => {
  assert.equal(isoDay(weekStartOf('2026-11-26')), '2026-11-23'); // Thursday -> Monday
  assert.equal(isoDay(weekStartOf('2026-11-23')), '2026-11-23');
  assert.equal(isoDay(weekStartOf('2026-11-29')), '2026-11-23'); // Sunday
  assert.equal(isoDay(addDays('2026-11-23', 7)), '2026-11-30');
});

test('time limits depend on weekday or weekend', () => {
  const profile = { weekdayMaxMinutes: 40, weekendMaxMinutes: 180 };
  assert.equal(timeLimitFor('2026-11-26', profile), 40);
  assert.equal(timeLimitFor('2026-11-28', profile), 180);
  assert.equal(timeLimitFor('2026-11-26', null), null);
});

test('a pick that breaks a rule is refused with the reason', () => {
  const prefs = [{ kind: 'allergy', allergen: 'gluten' }];
  const res = checkPick({ recipe: bySlug('milanesas-de-carne'), prefs, ingredientsById: byId, ratings: new Map() });
  assert.equal(res.ok, false);
  assert.match(res.reasons[0], /alergia/);
  const noRepeat = checkPick({ recipe: bySlug('locro'), prefs: [], ingredientsById: byId, ratings: new Map([[bySlug('locro').id, 1]]) });
  assert.equal(noRepeat.ok, false);
  assert.match(noRepeat.reasons[0], /no repetir/);
});

test('candidates respect meal, time limit, preferences and the rest of the week', () => {
  const ranked = rankCandidates(recipes, {
    day: '2026-11-26', meal: 'cena',
    prefs: [{ kind: 'dislike', ingredientId: 'remolacha' }],
    ingredientsById: byId,
    profile: { weekdayMaxMinutes: 60 },
    weekRecipeIds: new Set([bySlug('tortilla-de-papas').id]),
    ratings: new Map()
  });
  const slugs = ranked.map(c => c.recipe.slug);
  assert.ok(!slugs.includes('locro'), 'locro takes 210 min');
  assert.ok(!slugs.includes('tortilla-de-papas'), 'already this week');
  assert.ok(!slugs.includes('guacamole'), 'not a cena recipe');
  assert.ok(slugs.includes('spaghetti-al-pomodoro'));
  assert.ok(ranked.every(c => c.minutes <= 60));
});

test('likes, repeat ratings and season rank first; same protein two days in a row ranks lower', () => {
  const ctx = { day: '2026-01-15', meal: 'cena', prefs: [], ingredientsById: byId, profile: null, ratings: new Map() };
  const base = rankCandidates(recipes, ctx).map(c => c.recipe.slug);
  const liked = rankCandidates(recipes, { ...ctx, prefs: [{ kind: 'like', ingredientId: 'lentejas_rojas' }] });
  assert.equal(liked[0].recipe.slug, 'dal-de-lentejas-rojas');
  assert.match(liked[0].why.join(' '), /les gusta/);
  const repeat = rankCandidates(recipes, { ...ctx, ratings: new Map([[bySlug('arroz-frito-con-huevo').id, 3]]) });
  assert.equal(repeat[0].recipe.slug, 'arroz-frito-con-huevo');
  const meatNeighbour = rankCandidates(recipes, { ...ctx, neighbourProteins: ['carne'] }).map(c => c.recipe.slug);
  assert.ok(meatNeighbour.indexOf('milanesas-de-carne') > base.indexOf('milanesas-de-carne'));
});

test('shopping list adds up scaled quantities, groups them and skips leftovers', () => {
  const entries = [
    { servings: 4, status: 'planned', recipe: bySlug('tortilla-de-papas') },          // 6 huevos, 1000 g papa
    { servings: 2, status: 'planned', recipe: bySlug('milanesas-de-carne') },         // 1 huevo (2 * 2/4)
    { servings: 4, status: 'planned', leftoverOfId: 'x', recipe: bySlug('locro') },    // leftovers: nothing to buy
    { servings: 4, status: 'skipped', recipe: bySlug('guacamole') }                    // skipped
  ];
  const { groups } = buildShoppingList(entries, byId, ['papa']);
  const items = groups.flatMap(g => g.items);
  const item = (key) => items.find(i => i.key === key);
  assert.equal(item('huevo').quantities[0].quantity, 7);
  assert.equal(item('papa').display, '1 kg');
  assert.equal(item('papa').checked, true);
  assert.equal(item('maiz_blanco_partido'), undefined);
  assert.equal(item('palta'), undefined);
  assert.equal(groups[groups.length - 1].category, 'tenes_en_casa');
  assert.ok(groups[groups.length - 1].items.some(i => i.key === 'sal'));
});

test('free units and quantities from photos are normalized', () => {
  assert.deepEqual(normalizeUnit('Kilos', 1.5), { unit: 'g', quantity: 1500 });
  assert.deepEqual(normalizeUnit('cucharadas', 2), { unit: 'cda', quantity: 2 });
  assert.deepEqual(normalizeUnit('c/n', null), { unit: 'a_gusto', quantity: null });
  assert.deepEqual(normalizeUnit('', 3), { unit: 'unidad', quantity: 3 });
  assert.equal(normalizeUnit('puñado', 1), null);
  assert.equal(parseLooseQuantity('1/2'), 0.5);
  assert.equal(parseLooseQuantity('1 1/2'), 1.5);
  assert.equal(parseLooseQuantity('1½'), 1.5);
  assert.equal(parseLooseQuantity('1,5'), 1.5);
  assert.equal(parseLooseQuantity('a gusto'), null);
});

test('ingredient names as written resolve to the catalog', () => {
  assert.equal(resolveIngredient('cebollas moradas grandes', catalog.ingredients).id, 'cebolla_morada');
  assert.equal(resolveIngredient('dientes de ajo', catalog.ingredients).id, 'ajo');
  assert.equal(resolveIngredient('Aguacates maduros', catalog.ingredients).id, 'palta');
  assert.equal(resolveIngredient('polvo de hornear', catalog.ingredients), null);
});

test('a photo recipe becomes catalog rows; unknown names are kept as text', () => {
  const built = buildHouseholdRecipe({
    title: 'Bizcochuelo de la abuela',
    servings: 8,
    origin: 'photo',
    ingredients: [
      { name: 'huevos', quantity: '4', unit: '' },
      { name: 'azúcar', quantity: '200', unit: 'gramos' },
      { name: 'harina leudante', quantity: '1 1/2', unit: 'tazas' },
      { name: 'esencia de vainilla', quantity: '1', unit: 'cdita' }
    ],
    steps: ['Batir los huevos con el azúcar.', 'Agregar la harina.', 'Hornear 40 minutos.']
  }, catalog.ingredients, { householdId: 'h1', userId: 'u1' });
  assert.equal(built.errors, undefined);
  assert.equal(built.recipe.origin, 'photo');
  assert.equal(built.recipe.status, 'draft');
  assert.match(built.recipe.slug, /^bizcochuelo-de-la-abuela-[0-9a-f]{6}$/);
  const lines = built.lines;
  assert.deepEqual([lines[0].ingredientId, lines[0].unit, lines[0].quantity], ['huevo', 'unidad', 4]);
  assert.deepEqual([lines[1].ingredientId, lines[1].unit, lines[1].quantity], ['azucar', 'g', 200]);
  assert.deepEqual([lines[2].ingredientId, lines[2].unit, lines[2].quantity], ['harina_leudante', 'taza', 1.5]);
  assert.equal(lines[3].ingredientId, null);
  assert.equal(lines[3].name, 'esencia de vainilla');
  assert.deepEqual(built.unmatched, ['esencia de vainilla']);
  assert.deepEqual(built.recipe.dietTags, [], 'no diet claims with unknown ingredients');
  assert.match(built.recipe.searchText, /vainilla/);
});

test('bad recipe input is rejected', () => {
  const built = buildHouseholdRecipe({ title: 'x', servings: 0, ingredients: [], steps: [] }, catalog.ingredients, { householdId: 'h1' });
  assert.ok(built.errors.length >= 3, built.errors.join('; '));
});

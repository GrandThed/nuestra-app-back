/**
 * Recipe catalog and the household's food preferences.
 *
 * Search applies the preferences itself: a recipe that needs something the
 * household dislikes (or is allergic to) never comes back, whatever the
 * assistant remembers. Responses are compact on purpose: the on-device model
 * has a small context, so search returns short summaries and the full recipe
 * comes from GET /:slug.
 */
const express = require('express');
const router = express.Router();
const prisma = require('../lib/prisma');
const { authenticate } = require('../middleware/auth');
const { success, created, error, forbidden, notFound, serverError, noContent } = require('../lib/response');
const {
  searchTokens,
  resolveCountry,
  countryName,
  findIngredient,
  scaleQuantity,
  formatQuantity,
  applyPreferences,
  parsePreference,
  scoreRecipe
} = require('../services/recipes');
const { buildHouseholdRecipe } = require('../services/householdRecipes');

router.use(authenticate);

const isMember = (user, householdId) =>
  user.householdMembers.some(m => m.householdId === householdId);

// Basic pantry items left out of the "main ingredients" of a summary
const PANTRY = new Set(['sal', 'aceite', 'aceite_de_oliva', 'agua', 'pimienta']);
const MEAL_TYPES = new Set(['desayuno', 'almuerzo', 'cena', 'merienda', 'postre', 'entrada', 'acompanamiento', 'snack']);

// The catalog is small and changes only on import: cache it briefly
let ingredientCache = null;
const loadIngredients = async () => {
  if (!ingredientCache || Date.now() - ingredientCache.at > 5 * 60 * 1000) {
    const list = await prisma.ingredient.findMany();
    ingredientCache = { at: Date.now(), list, byId: new Map(list.map(i => [i.id, i])) };
  }
  return ingredientCache;
};

const describePreference = (p, byId) => ({
  id: p.id,
  kind: p.kind,
  ingredient: p.ingredientId ? { id: p.ingredientId, name: byId.get(p.ingredientId)?.name ?? p.ingredientId } : null,
  category: p.category,
  allergen: p.allergen,
  dietTag: p.dietTag,
  member: p.member ? { id: p.member.id, name: p.member.name } : null,
  note: p.note,
  createdAt: p.createdAt
});

const memberInclude = { member: { select: { id: true, name: true } } };

/** Household guard shared by every route. */
const householdFrom = (req, res) => {
  const householdId = req.query.householdId || req.body?.householdId;
  if (!householdId) {
    error(res, 'householdId is required');
    return null;
  }
  if (!isMember(req.user, householdId)) {
    forbidden(res, 'You are not a member of this household');
    return null;
  }
  return householdId;
};

// ==================== PREFERENCES ====================

/** GET /api/recipes/preferences?householdId */
router.get('/preferences', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const [{ byId }, prefs] = await Promise.all([
      loadIngredients(),
      prisma.foodPreference.findMany({ where: { householdId }, orderBy: { createdAt: 'asc' }, include: memberInclude })
    ]);
    return success(res, { preferences: prefs.map(p => describePreference(p, byId)) });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * POST /api/recipes/preferences
 * { householdId, kind: dislike|allergy|like|diet, ingredient | category | allergen | dietTag, note? }
 * `ingredient` accepts names and regional aliases ("betarraga" -> remolacha).
 */
router.post('/preferences', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const { list, byId } = await loadIngredients();
    const parsed = parsePreference(req.body, list);
    if (parsed.error) return error(res, parsed.error);

    // Optional: who it is about ("Beto es celíaco"). Still applies to everyone.
    const memberUserId = req.body.memberUserId || null;
    if (memberUserId) {
      const member = await prisma.householdMember.findFirst({ where: { householdId, userId: memberUserId } });
      if (!member) return error(res, 'memberUserId is not a member of this household');
    }

    // Same target (and person) again: update instead of duplicating
    const target = {
      ingredientId: parsed.value.ingredientId ?? null,
      category: parsed.value.category ?? null,
      allergen: parsed.value.allergen ?? null,
      dietTag: parsed.value.dietTag ?? null,
      memberUserId
    };
    const existing = await prisma.foodPreference.findFirst({ where: { householdId, ...target } });
    const pref = existing
      ? await prisma.foodPreference.update({
          where: { id: existing.id },
          data: { kind: parsed.value.kind, note: parsed.value.note },
          include: memberInclude
        })
      : await prisma.foodPreference.create({
          data: { householdId, createdById: req.user.id, ...parsed.value, memberUserId },
          include: memberInclude
        });

    return created(res, { preference: describePreference(pref, byId) });
  } catch (err) {
    return serverError(res, err);
  }
});

/** DELETE /api/recipes/preferences/:id */
router.delete('/preferences/:id', async (req, res) => {
  try {
    const pref = await prisma.foodPreference.findUnique({ where: { id: req.params.id } });
    if (!pref || !isMember(req.user, pref.householdId)) return notFound(res, 'Preference not found');
    await prisma.foodPreference.delete({ where: { id: pref.id } });
    return noContent(res);
  } catch (err) {
    return serverError(res, err);
  }
});

// ==================== INGREDIENTS IN SEASON ====================

/**
 * GET /api/recipes/ingredients/season?householdId&month
 * Vegetables, fruits and herbs in season in Argentina for a month (default:
 * this month). Year-round produce is left out: the point is what's special now.
 */
router.get('/ingredients/season', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const month = parseInt(req.query.month) || new Date().getUTCMonth() + 1;
    if (month < 1 || month > 12) return error(res, 'month must be 1-12');
    const { list } = await loadIngredients();
    const ingredients = list
      .filter(i => ['verdura', 'fruta', 'hierba'].includes(i.category))
      .filter(i => (i.seasonMonthsSouth || []).includes(month))
      .map(i => ({ id: i.id, name: i.name, category: i.category }))
      .sort((a, b) => a.name.localeCompare(b.name, 'es'));
    return success(res, { month, ingredients });
  } catch (err) {
    return serverError(res, err);
  }
});

// ==================== SEARCH ====================

/**
 * GET /api/recipes/search?householdId&q&country&ingredient&mealType&maxMinutes&limit
 * Up to `limit` (default 5, max 10) compact summaries, with the household's
 * preferences applied.
 */
router.get('/search', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const { q, ingredient, mealType } = req.query;
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 5, 1), 10);
    const maxMinutes = parseInt(req.query.maxMinutes) || null;

    const [{ list, byId }, prefs] = await Promise.all([
      loadIngredients(),
      prisma.foodPreference.findMany({ where: { householdId } })
    ]);

    const filters = [{ OR: [{ householdId: null }, { householdId }] }];
    if (req.query.country) {
      const code = resolveCountry(req.query.country);
      if (!code) return error(res, `Unknown country "${req.query.country}"`);
      filters.push({ country: code });
    }
    if (ingredient) {
      const ing = findIngredient(ingredient, list);
      if (!ing) return success(res, { recipes: [], excluded: 0, note: `No conozco el ingrediente "${ingredient}"` });
      filters.push({ ingredients: { some: { ingredientId: ing.id } } });
    }
    if (mealType) {
      if (!MEAL_TYPES.has(mealType)) return error(res, `mealType must be one of ${[...MEAL_TYPES].join(', ')}`);
      filters.push({ mealTypes: { has: mealType } });
    }

    const tokens = searchTokens(q);
    const include = { ingredients: { select: { ingredientId: true, name: true, optional: true }, orderBy: { position: 'asc' } } };
    const find = (tokenMode) => prisma.recipe.findMany({
      where: {
        AND: [
          ...filters,
          ...(tokens.length
            ? [{ [tokenMode]: tokens.map(t => ({ searchText: { contains: t } })) }]
            : [])
        ]
      },
      include,
      take: 200
    });

    // Every word first; if nothing matches, any word
    let candidates = await find('AND');
    if (!candidates.length && tokens.length > 1) candidates = await find('OR');
    if (maxMinutes) candidates = candidates.filter(r => r.prepMinutes + r.cookMinutes <= maxMinutes);

    let excluded = 0;
    const ranked = [];
    for (const r of candidates) {
      const verdict = applyPreferences(r, prefs, byId);
      if (verdict.excluded) {
        excluded++;
        continue;
      }
      ranked.push({ r, verdict, score: scoreRecipe(r, tokens, verdict.liked.length) });
    }
    ranked.sort((a, b) => b.score - a.score || a.r.title.localeCompare(b.r.title));

    return success(res, {
      recipes: ranked.slice(0, limit).map(({ r, verdict }) => ({
        slug: r.slug,
        title: r.title,
        summary: r.summary,
        country: r.country,
        countryName: countryName(r.country),
        mealTypes: r.mealTypes,
        servings: r.servings,
        totalMinutes: r.prepMinutes + r.cookMinutes,
        difficulty: r.difficulty,
        dietTags: r.dietTags,
        mainIngredients: r.ingredients
          .filter(l => !l.optional && !PANTRY.has(l.ingredientId))
          .slice(0, 5)
          .map(l => byId.get(l.ingredientId)?.name ?? l.name ?? l.ingredientId),
        omit: verdict.omit,
        liked: verdict.liked,
        reviewed: r.status === 'reviewed',
        householdRecipe: !!r.householdId
      })),
      total: ranked.length,
      excluded
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// ==================== ONE RECIPE ====================

/**
 * GET /api/recipes/:slug?householdId&servings
 * Full recipe, scaled to `servings` (quantities rounded to measurable
 * amounts), with warnings when it clashes with the household's preferences.
 */
router.get('/:slug', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;

    const recipe = await prisma.recipe.findUnique({
      where: { slug: req.params.slug },
      include: {
        ingredients: { orderBy: { position: 'asc' } },
        steps: { orderBy: { position: 'asc' } }
      }
    });
    if (!recipe || (recipe.householdId && recipe.householdId !== householdId)) {
      return notFound(res, 'Recipe not found');
    }

    const servings = Math.min(Math.max(parseInt(req.query.servings) || recipe.servings, 1), 50);
    const factor = servings / recipe.servings;
    const [{ byId }, prefs] = await Promise.all([
      loadIngredients(),
      prisma.foodPreference.findMany({ where: { householdId } })
    ]);
    const verdict = applyPreferences(recipe, prefs, byId);
    const omit = new Set(verdict.omit);

    const allergens = new Set();
    const ingredients = recipe.ingredients.map((line) => {
      const ing = byId.get(line.ingredientId);
      if (!line.optional) for (const a of ing?.allergens ?? []) allergens.add(a);
      const quantity = scaleQuantity(line.quantity, line.unit, factor);
      return {
        ingredient: { id: line.ingredientId, name: ing?.name ?? line.name ?? line.ingredientId },
        group: line.group,
        quantity,
        unit: line.unit,
        display: formatQuantity(quantity, line.unit),
        preparation: line.preparation,
        optional: line.optional,
        omit: omit.has(ing?.name)
      };
    });

    return success(res, {
      recipe: {
        slug: recipe.slug,
        title: recipe.title,
        summary: recipe.summary,
        country: recipe.country,
        countryName: countryName(recipe.country),
        region: recipe.region,
        cuisine: recipe.cuisine,
        mealTypes: recipe.mealTypes,
        servings,
        baseServings: recipe.servings,
        prepMinutes: recipe.prepMinutes,
        cookMinutes: recipe.cookMinutes,
        difficulty: recipe.difficulty,
        dietTags: recipe.dietTags,
        allergens: [...allergens],
        ingredients,
        steps: recipe.steps.map(s => ({ position: s.position, text: s.text, timerSeconds: s.timerSeconds })),
        tips: recipe.tips,
        license: recipe.license,
        attribution: recipe.attribution,
        source: recipe.source,
        reviewed: recipe.status === 'reviewed',
        householdRecipe: !!recipe.householdId,
        origin: recipe.origin,
        warnings: verdict.reasons
      }
    });
  } catch (err) {
    return serverError(res, err);
  }
});

// ==================== HOUSEHOLD RECIPES ====================

/**
 * POST /api/recipes
 * Add a household recipe (typed in a form, or read from a photo by the
 * on-device model and reviewed by the user). Loose input is accepted:
 * quantities as text ("1/2"), free unit words ("gramos"), ingredient names
 * as written. Names found in the catalog are linked (so preferences apply);
 * the rest are kept as text and listed in `unmatched`.
 * { householdId, title, summary?, servings?, prepMinutes?, cookMinutes?, mealTypes?, country?,
 *   ingredients: [{ name, quantity?, unit?, preparation?, optional?, group? }], steps: [string], origin? }
 */
router.post('/', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const { list } = await loadIngredients();
    const built = buildHouseholdRecipe(req.body, list, { householdId, userId: req.user.id });
    if (built.errors) return error(res, built.errors.join('; '));

    const recipe = await prisma.$transaction(async (tx) => {
      const saved = await tx.recipe.create({ data: built.recipe });
      await tx.recipeIngredient.createMany({ data: built.lines.map(l => ({ ...l, recipeId: saved.id })) });
      await tx.recipeStep.createMany({ data: built.steps.map(s => ({ ...s, recipeId: saved.id })) });
      return saved;
    });
    return created(res, {
      recipe: { slug: recipe.slug, title: recipe.title, dietTags: recipe.dietTags, origin: recipe.origin },
      unmatched: built.unmatched
    });
  } catch (err) {
    return serverError(res, err);
  }
});

/** DELETE /api/recipes/:slug: only a household's own recipes */
router.delete('/:slug', async (req, res) => {
  try {
    const recipe = await prisma.recipe.findUnique({ where: { slug: req.params.slug } });
    if (!recipe || !recipe.householdId || !isMember(req.user, recipe.householdId)) {
      return notFound(res, 'Recipe not found');
    }
    await prisma.recipe.delete({ where: { id: recipe.id } });
    return noContent(res);
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;

/**
 * Weekly menu, food profile and shopping list.
 *
 * The on-device assistant plans the week by asking for candidates per slot
 * (GET /candidates) and setting entries (PUT /entry). Picks that break a
 * household rule (dislike, allergy, diet, "no repetir") are refused with the
 * reason, so the model can choose again.
 */
const express = require('express');
const router = express.Router();
const prisma = require('../lib/prisma');
const { authenticate } = require('../middleware/auth');
const { success, error, forbidden, notFound, serverError, noContent } = require('../lib/response');
const { countryName } = require('../services/recipes');
const {
  MEALS,
  toDay,
  weekStartOf,
  addDays,
  isoDay,
  checkPick,
  rankCandidates,
  buildShoppingList,
  mainProtein
} = require('../services/menus');

router.use(authenticate);

const isMember = (user, householdId) =>
  user.householdMembers.some(m => m.householdId === householdId);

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

const dayFrom = (value) => toDay(value || new Date());

let ingredientCache = null;
const ingredientsById = async () => {
  if (!ingredientCache || Date.now() - ingredientCache.at > 5 * 60 * 1000) {
    const list = await prisma.ingredient.findMany();
    ingredientCache = { at: Date.now(), byId: new Map(list.map(i => [i.id, i])) };
  }
  return ingredientCache.byId;
};

const recipeInclude = {
  ingredients: { orderBy: { position: 'asc' } }
};

const loadProfile = (householdId) =>
  prisma.foodProfile.findUnique({ where: { householdId } });

/** Ratings given after cooking: recipeId -> last rating (1 no repetir, 3 repetir). */
const loadRatings = async (householdId) => {
  const rated = await prisma.menuEntry.findMany({
    where: { menuWeek: { householdId }, rating: { not: null }, recipeId: { not: null } },
    orderBy: { updatedAt: 'asc' },
    select: { recipeId: true, rating: true }
  });
  return new Map(rated.map(r => [r.recipeId, r.rating]));
};

const summarizeRecipe = (r) => r && ({
  slug: r.slug,
  title: r.title,
  country: r.country,
  countryName: countryName(r.country),
  servings: r.servings,
  totalMinutes: r.prepMinutes + r.cookMinutes,
  difficulty: r.difficulty,
  dietTags: r.dietTags,
  householdRecipe: !!r.householdId
});

const serializeEntry = (e) => ({
  id: e.id,
  date: isoDay(e.date),
  meal: e.meal,
  recipe: summarizeRecipe(e.recipe),
  servings: e.servings,
  freeText: e.freeText,
  leftoverOfId: e.leftoverOfId,
  status: e.status,
  rating: e.rating,
  note: e.note
});

const findWeek = (householdId, weekStart) =>
  prisma.menuWeek.findUnique({
    where: { householdId_weekStart: { householdId, weekStart } },
    include: { entries: { include: { recipe: true }, orderBy: [{ date: 'asc' }, { meal: 'asc' }] } }
  });

const ensureWeek = (householdId, weekStart) =>
  prisma.menuWeek.upsert({
    where: { householdId_weekStart: { householdId, weekStart } },
    create: { householdId, weekStart },
    update: {}
  });

// ==================== FOOD PROFILE ====================

const PROFILE_FIELDS = {
  servings: (v) => Number.isInteger(v) && v >= 1 && v <= 20,
  weekdayMaxMinutes: (v) => v === null || (Number.isInteger(v) && v >= 5 && v <= 600),
  weekendMaxMinutes: (v) => v === null || (Number.isInteger(v) && v >= 5 && v <= 600),
  skill: (v) => [1, 2, 3].includes(v),
  budget: (v) => [1, 2, 3].includes(v),
  cuisines: (v) => Array.isArray(v) && v.length <= 30 && v.every(c => /^[A-Z]{2}$/.test(c)),
  meals: (v) => Array.isArray(v) && v.length >= 1 && v.every(m => MEALS.includes(m))
};

const serializeProfile = (p, householdId) => ({
  householdId,
  servings: p?.servings ?? 2,
  weekdayMaxMinutes: p?.weekdayMaxMinutes ?? null,
  weekendMaxMinutes: p?.weekendMaxMinutes ?? null,
  skill: p?.skill ?? 2,
  budget: p?.budget ?? 2,
  cuisines: p?.cuisines ?? [],
  meals: p?.meals ?? ['almuerzo', 'cena'],
  onboarded: !!p?.onboardedAt
});

/** GET /api/menus/profile?householdId */
router.get('/profile', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    return success(res, { profile: serializeProfile(await loadProfile(householdId), householdId) });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * PUT /api/menus/profile { householdId, servings?, weekdayMaxMinutes?, ..., onboarded? }
 * Only the given fields change. `onboarded: true` marks the first-time
 * questions as answered.
 */
router.put('/profile', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const data = {};
    for (const [field, valid] of Object.entries(PROFILE_FIELDS)) {
      if (req.body[field] === undefined) continue;
      if (!valid(req.body[field])) return error(res, `Invalid value for ${field}`);
      data[field] = req.body[field];
    }
    if (req.body.onboarded === true) data.onboardedAt = new Date();
    const profile = await prisma.foodProfile.upsert({
      where: { householdId },
      create: { householdId, ...data },
      update: data
    });
    return success(res, { profile: serializeProfile(profile, householdId) });
  } catch (err) {
    return serverError(res, err);
  }
});

// ==================== WEEK ====================

/** GET /api/menus/week?householdId&date (any day of the week; default today) */
router.get('/week', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.query.date);
    if (!day) return error(res, 'date must be YYYY-MM-DD');
    const weekStart = weekStartOf(day);
    const week = await findWeek(householdId, weekStart);
    return success(res, {
      weekStart: isoDay(weekStart),
      days: Array.from({ length: 7 }, (_, i) => isoDay(addDays(weekStart, i))),
      entries: (week?.entries || []).map(serializeEntry)
    });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * GET /api/menus/candidates?householdId&date&meal&limit
 * Recipes the assistant (or a person) may pick for one slot, best first,
 * each with the reasons it fits. Preferences, time limits, ratings and the
 * rest of the week are already applied.
 */
router.get('/candidates', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.query.date);
    const meal = req.query.meal;
    if (!day) return error(res, 'date must be YYYY-MM-DD');
    if (meal && !MEALS.includes(meal)) return error(res, `meal must be one of ${MEALS.join(', ')}`);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 5, 1), 10);

    const weekStart = weekStartOf(day);
    const [byId, prefs, profile, ratings, recipes, week, previous] = await Promise.all([
      ingredientsById(),
      prisma.foodPreference.findMany({ where: { householdId } }),
      loadProfile(householdId),
      loadRatings(householdId),
      prisma.recipe.findMany({ where: { OR: [{ householdId: null }, { householdId }] }, include: recipeInclude }),
      findWeek(householdId, weekStart),
      findWeek(householdId, addDays(weekStart, -7))
    ]);

    const weekEntries = week?.entries || [];
    const recipeById = new Map(recipes.map(r => [r.id, r]));
    const neighbourProteins = weekEntries
      .filter(e => e.recipeId && Math.abs(toDay(e.date) - day) <= 86400000 && isoDay(e.date) !== isoDay(day))
      .map(e => mainProtein(recipeById.get(e.recipeId) || { ingredients: [] }, byId))
      .filter(Boolean);

    const ranked = rankCandidates(recipes, {
      day,
      meal,
      prefs,
      ingredientsById: byId,
      profile,
      ratings,
      weekRecipeIds: new Set(weekEntries.map(e => e.recipeId).filter(Boolean)),
      recentRecipeIds: new Set((previous?.entries || []).map(e => e.recipeId).filter(Boolean)),
      neighbourProteins
    });

    return success(res, {
      date: isoDay(day),
      meal: meal || null,
      candidates: ranked.slice(0, limit).map(c => ({
        ...summarizeRecipe(c.recipe),
        why: c.why,
        omit: c.omit
      })),
      total: ranked.length
    });
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * PUT /api/menus/entry
 * { householdId, date, meal, recipe? (slug) | freeText? | leftoverOf? (entry id), servings?, force? }
 * Creates or replaces the meal in that slot. A recipe that breaks a household
 * rule is refused (409) with the reasons, unless `force` is true (a person
 * choosing it on purpose).
 */
router.put('/entry', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.body.date);
    const { meal, recipe: slug, freeText, leftoverOf, servings, force } = req.body;
    if (!day || !req.body.date) return error(res, 'date (YYYY-MM-DD) is required');
    if (!MEALS.includes(meal)) return error(res, `meal must be one of ${MEALS.join(', ')}`);
    const given = [slug, freeText, leftoverOf].filter(v => v !== undefined && v !== null && v !== '');
    if (given.length !== 1) return error(res, 'Give exactly one of recipe, freeText or leftoverOf');
    if (servings !== undefined && servings !== null && !(Number.isInteger(servings) && servings >= 1 && servings <= 50)) {
      return error(res, 'servings must be 1-50');
    }

    const data = { recipeId: null, freeText: null, leftoverOfId: null, servings: servings ?? null };
    let warnings = [];
    if (slug) {
      const recipe = await prisma.recipe.findUnique({ where: { slug }, include: recipeInclude });
      if (!recipe || (recipe.householdId && recipe.householdId !== householdId)) {
        return notFound(res, `No recipe "${slug}"`);
      }
      const [byId, prefs, ratings] = await Promise.all([
        ingredientsById(),
        prisma.foodPreference.findMany({ where: { householdId } }),
        loadRatings(householdId)
      ]);
      const check = checkPick({ recipe, prefs, ingredientsById: byId, ratings });
      if (!check.ok && !force) {
        // The reasons also go in `error` so clients that only read the message get them
        return res.status(409).json({ success: false, error: `No va: ${check.reasons.join('; ')}`, reasons: check.reasons });
      }
      warnings = check.reasons;
      data.recipeId = recipe.id;
    } else if (freeText) {
      data.freeText = String(freeText).slice(0, 120);
    } else {
      const source = await prisma.menuEntry.findUnique({ where: { id: leftoverOf }, include: { menuWeek: true } });
      if (!source || source.menuWeek.householdId !== householdId) return notFound(res, 'Leftover source not found');
      if (toDay(source.date) >= day) return error(res, 'Leftovers must come from an earlier meal');
      data.leftoverOfId = source.id;
      data.recipeId = source.recipeId;
    }

    const week = await ensureWeek(householdId, weekStartOf(day));
    const entry = await prisma.menuEntry.upsert({
      where: { menuWeekId_date_meal: { menuWeekId: week.id, date: day, meal } },
      create: { menuWeekId: week.id, date: day, meal, createdById: req.user.id, ...data },
      update: { ...data, status: 'planned', rating: null },
      include: { recipe: true }
    });
    return success(res, { entry: serializeEntry(entry), warnings });
  } catch (err) {
    return serverError(res, err);
  }
});

/** PATCH /api/menus/entry/:id { status?, rating?, note?, servings? } */
router.patch('/entry/:id', async (req, res) => {
  try {
    const entry = await prisma.menuEntry.findUnique({ where: { id: req.params.id }, include: { menuWeek: true } });
    if (!entry || !isMember(req.user, entry.menuWeek.householdId)) return notFound(res, 'Entry not found');
    const data = {};
    const { status, rating, note, servings } = req.body;
    if (status !== undefined) {
      if (!['planned', 'cooked', 'skipped'].includes(status)) return error(res, 'status must be planned, cooked or skipped');
      data.status = status;
    }
    if (rating !== undefined) {
      if (rating !== null && ![1, 2, 3].includes(rating)) return error(res, 'rating must be 1, 2 or 3');
      data.rating = rating;
      if (rating !== null) data.status = 'cooked';
    }
    if (note !== undefined) data.note = note ? String(note).slice(0, 300) : null;
    if (servings !== undefined) {
      if (servings !== null && !(Number.isInteger(servings) && servings >= 1 && servings <= 50)) return error(res, 'servings must be 1-50');
      data.servings = servings;
    }
    const updated = await prisma.menuEntry.update({ where: { id: entry.id }, data, include: { recipe: true } });
    return success(res, { entry: serializeEntry(updated) });
  } catch (err) {
    return serverError(res, err);
  }
});

/** DELETE /api/menus/entry/:id */
router.delete('/entry/:id', async (req, res) => {
  try {
    const entry = await prisma.menuEntry.findUnique({ where: { id: req.params.id }, include: { menuWeek: true } });
    if (!entry || !isMember(req.user, entry.menuWeek.householdId)) return notFound(res, 'Entry not found');
    await prisma.menuEntry.delete({ where: { id: entry.id } });
    return noContent(res);
  } catch (err) {
    return serverError(res, err);
  }
});

/** DELETE /api/menus/week?householdId&date: clear the whole week */
router.delete('/week', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.query.date);
    if (!day) return error(res, 'date must be YYYY-MM-DD');
    const week = await findWeek(householdId, weekStartOf(day));
    if (week) await prisma.menuEntry.deleteMany({ where: { menuWeekId: week.id } });
    return noContent(res);
  } catch (err) {
    return serverError(res, err);
  }
});

/**
 * POST /api/menus/copy-previous { householdId, date }
 * Repeat last week: copies its recipe and free-text entries 7 days later
 * into the (empty) slots of this week.
 */
router.post('/copy-previous', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.body.date);
    if (!day) return error(res, 'date must be YYYY-MM-DD');
    const weekStart = weekStartOf(day);
    const previous = await findWeek(householdId, addDays(weekStart, -7));
    if (!previous?.entries.length) return success(res, { copied: 0 });

    const week = await ensureWeek(householdId, weekStart);
    const taken = new Set((await prisma.menuEntry.findMany({ where: { menuWeekId: week.id } }))
      .map(e => `${isoDay(e.date)}|${e.meal}`));
    const rows = previous.entries
      .filter(e => !e.leftoverOfId && (e.recipeId || e.freeText))
      .map(e => ({ date: addDays(e.date, 7), meal: e.meal, recipeId: e.recipeId, freeText: e.freeText, servings: e.servings }))
      .filter(r => !taken.has(`${isoDay(r.date)}|${r.meal}`))
      .map(r => ({ ...r, menuWeekId: week.id, createdById: req.user.id }));
    if (rows.length) await prisma.menuEntry.createMany({ data: rows });
    return success(res, { copied: rows.length });
  } catch (err) {
    return serverError(res, err);
  }
});

// ==================== SHOPPING LIST ====================

/** GET /api/menus/shopping?householdId&date */
router.get('/shopping', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.query.date);
    if (!day) return error(res, 'date must be YYYY-MM-DD');
    const week = await prisma.menuWeek.findUnique({
      where: { householdId_weekStart: { householdId, weekStart: weekStartOf(day) } },
      include: { entries: { include: { recipe: { include: recipeInclude } } } }
    });
    const byId = await ingredientsById();
    const list = buildShoppingList(week?.entries || [], byId, week?.checkedItems || []);
    return success(res, { weekStart: isoDay(weekStartOf(day)), ...list });
  } catch (err) {
    return serverError(res, err);
  }
});

/** PUT /api/menus/shopping/check { householdId, date, key, checked } */
router.put('/shopping/check', async (req, res) => {
  try {
    const householdId = householdFrom(req, res);
    if (!householdId) return;
    const day = dayFrom(req.body.date);
    const { key, checked } = req.body;
    if (!day || typeof key !== 'string' || !key || typeof checked !== 'boolean') {
      return error(res, 'date, key and checked are required');
    }
    const week = await ensureWeek(householdId, weekStartOf(day));
    const items = new Set(week.checkedItems);
    if (checked) items.add(key);
    else items.delete(key);
    await prisma.menuWeek.update({ where: { id: week.id }, data: { checkedItems: [...items] } });
    return success(res, { key, checked });
  } catch (err) {
    return serverError(res, err);
  }
});

module.exports = router;

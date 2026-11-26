/**
 * Validate and load the recipe catalog (data/) into the database.
 *
 *   npm run recipes:check    # validate only, no database needed
 *   npm run recipes:import   # validate, then upsert ingredients and recipes
 *
 * Idempotent: recipes are matched by slug and their ingredients and steps
 * replaced, so running it again after editing a file updates that recipe.
 * Recipes removed from data/recipes are NOT deleted from the database.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const Ajv2020 = require('ajv/dist/2020');
const {
  validateRecipe,
  validateCatalog,
  buildSearchText
} = require('../src/services/recipes');

const DATA_DIR = path.join(__dirname, '..', 'data');
const CHECK_ONLY = process.argv.includes('--check');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** Load and validate everything under data/. Throws with all problems found. */
const loadCatalog = (dataDir = DATA_DIR) => {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  const validateIngredientsSchema = ajv.compile(readJson(path.join(dataDir, 'schema', 'ingredient.schema.json')));
  const validateRecipeSchema = ajv.compile(readJson(path.join(dataDir, 'schema', 'recipe.schema.json')));
  const problems = [];

  const ingredients = readJson(path.join(dataDir, 'ingredients.json'));
  if (!validateIngredientsSchema(ingredients)) {
    for (const e of validateIngredientsSchema.errors) problems.push(`ingredients.json${e.instancePath}: ${e.message}`);
  }
  for (const e of validateCatalog(ingredients)) problems.push(`ingredients.json: ${e}`);
  const ingredientsById = new Map(ingredients.map(i => [i.id, i]));

  const recipeDir = path.join(dataDir, 'recipes');
  const recipes = [];
  for (const file of fs.readdirSync(recipeDir).filter(f => f.endsWith('.json')).sort()) {
    let recipe;
    try {
      recipe = readJson(path.join(recipeDir, file));
    } catch (err) {
      problems.push(`recipes/${file}: invalid JSON (${err.message})`);
      continue;
    }
    if (!validateRecipeSchema(recipe)) {
      for (const e of validateRecipeSchema.errors) problems.push(`recipes/${file}${e.instancePath}: ${e.message}`);
      continue;
    }
    if (`${recipe.slug}.json` !== file) problems.push(`recipes/${file}: slug "${recipe.slug}" must match the file name`);
    for (const e of validateRecipe(recipe, ingredientsById)) problems.push(`recipes/${file}: ${e}`);
    recipes.push(recipe);
  }

  if (problems.length) {
    const err = new Error(`Catalog has ${problems.length} problem(s):\n  - ${problems.join('\n  - ')}`);
    err.problems = problems;
    throw err;
  }
  return { ingredients, ingredientsById, recipes };
};

/** Recipe file -> rows for the database. */
const toRows = (recipe, ingredientsById) => ({
  recipe: {
    slug: recipe.slug,
    householdId: null,
    title: recipe.title,
    summary: recipe.summary,
    country: recipe.country,
    region: recipe.region ?? null,
    cuisine: recipe.cuisine ?? null,
    mealTypes: recipe.mealTypes,
    servings: recipe.servings,
    prepMinutes: recipe.prepMinutes,
    cookMinutes: recipe.cookMinutes,
    difficulty: recipe.difficulty,
    costLevel: recipe.costLevel ?? null,
    dietTags: recipe.dietTags,
    tips: recipe.tips ?? [],
    source: recipe.source ?? null,
    license: recipe.license,
    attribution: recipe.attribution ?? null,
    status: recipe.status,
    searchText: buildSearchText(recipe, ingredientsById)
  },
  ingredients: recipe.ingredients.map((line, i) => ({
    position: i + 1,
    group: line.group ?? null,
    ingredientId: line.ingredient,
    quantity: line.quantity ?? null,
    unit: line.unit,
    originalText: line.originalText ?? null,
    preparation: line.preparation ?? null,
    optional: !!line.optional
  })),
  steps: recipe.steps.map((step, i) => {
    const s = typeof step === 'string' ? { text: step } : step;
    return {
      position: i + 1,
      text: s.text,
      timerSeconds: s.timerMinutes ? Math.round(s.timerMinutes * 60) : null
    };
  })
});

const importCatalog = async (prisma, catalog) => {
  for (const ing of catalog.ingredients) {
    const data = {
      name: ing.name,
      aliases: ing.aliases ?? [],
      category: ing.category,
      seasonMonthsSouth: ing.seasonMonthsSouth ?? [],
      allergens: ing.allergens ?? [],
      gramsPerUnit: ing.gramsPerUnit ?? null,
      densityGPerMl: ing.densityGPerMl ?? null
    };
    await prisma.ingredient.upsert({ where: { id: ing.id }, create: { id: ing.id, ...data }, update: data });
  }

  for (const recipe of catalog.recipes) {
    const rows = toRows(recipe, catalog.ingredientsById);
    await prisma.$transaction(async (tx) => {
      const saved = await tx.recipe.upsert({
        where: { slug: recipe.slug },
        create: rows.recipe,
        update: rows.recipe
      });
      await tx.recipeIngredient.deleteMany({ where: { recipeId: saved.id } });
      await tx.recipeStep.deleteMany({ where: { recipeId: saved.id } });
      await tx.recipeIngredient.createMany({ data: rows.ingredients.map(r => ({ ...r, recipeId: saved.id })) });
      await tx.recipeStep.createMany({ data: rows.steps.map(r => ({ ...r, recipeId: saved.id })) });
    });
  }
  return { ingredients: catalog.ingredients.length, recipes: catalog.recipes.length };
};

const main = async () => {
  const catalog = loadCatalog();
  console.log(`OK: ${catalog.ingredients.length} ingredients, ${catalog.recipes.length} recipes valid.`);
  if (CHECK_ONLY) return;

  const prisma = require('../src/lib/prisma');
  try {
    const counts = await importCatalog(prisma, catalog);
    console.log(`Imported ${counts.ingredients} ingredients and ${counts.recipes} recipes.`);
  } finally {
    await prisma.$disconnect();
  }
};

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}

module.exports = { loadCatalog, toRows, importCatalog };

# Recipe catalog

The recipe database is authored here as JSON files and loaded into Postgres
with an import script. The files are the source of truth (reviewable in git,
with license and attribution); the database is the search index the app and
the assistant query.

```
data/
  ingredients.json          ingredient catalog (names, aliases, season, allergens)
  recipes/<slug>.json       one recipe per file
  schema/recipe.schema.json      JSON Schema for a recipe file
  schema/ingredient.schema.json  JSON Schema for the catalog
```

## Workflow

```bash
npm run recipes:check    # validate everything, no database needed
npm run recipes:import   # validate, then upsert into DATABASE_URL
```

The import is idempotent: recipes are matched by `slug`, and their
ingredients and steps are replaced, so editing a file and importing again
updates that recipe. Deleting a file does **not** delete the recipe from the
database.

## Rules the validator enforces

- Every file matches `schema/recipe.schema.json`, and its name is `<slug>.json`.
- Every ingredient id exists in `ingredients.json`. If an ingredient is
  missing, add it to the catalog (Argentine name first, other names in
  `aliases`).
- Quantities are numbers in a canonical unit: `g`, `ml`, `unidad`, `diente`
  (garlic only), `cda`, `cdita`, `taza`, `pizca`, `a_gusto`. Only `a_gusto`
  goes without a quantity. Write `1000` g, not "1 kg": the API formats it.
- Declared `dietTags` must agree with the **required** ingredients:
  `sin_tacc` (no gluten), `sin_lactosa`, `sin_huevo`, `vegetariana` (no meat or
  fish), `vegana` (no animal products). Optional ingredients may break them.
  Processed meats (chorizo, panceta…) can contain TACC: don't tag recipes with
  them `sin_tacc`.
- `license` is `own`, `cc0`, `cc-by` or `cc-by-sa`; the `cc-by*` ones need
  `source` and `attribution`.
- `status` is `draft` until a person has cooked or checked the recipe, then
  `reviewed` (reviewed recipes rank slightly higher).

## Where recipes can come from

Ingredient lists are generally not copyrightable, but the written steps
usually are. Safe sources: recipes you write yourselves (`own`), public
domain (`cc0`) and openly licensed text such as the Wikibooks Cookbook
(`cc-by-sa`, keep attribution). Not usable as-is: scraped recipe sites and
research-only datasets such as RecipeNLG (non-commercial). Not legal advice.

## Household food preferences

Stored in the `food_preferences` table and managed with
`/api/recipes/preferences`. Search applies them itself:

| kind | target | effect |
|---|---|---|
| `dislike` | ingredient, category or allergen | recipes that **require** it are excluded; if it is optional the recipe stays with it listed in `omit` |
| `allergy` | same | same as dislike (shown as "alergia") |
| `like` | same | recipes with it rank higher |
| `diet` | `dietTag` | only recipes with that tag |

Ingredient targets accept any alias: "betarraga", "beterraga" and "remolacha"
all mean `remolacha`.

## The 13 starter recipes

Written for this project (`license: own`) and marked `draft`: the quantities
are standard but nobody has cooked them from these files yet. Cook or check
each one, then set `"status": "reviewed"`.

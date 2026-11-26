/**
 * One-time migration for the "gastos-focus" release, run by the start script
 * on every deploy (inside Railway, where the internal database URL and the
 * bucket keys are available).
 *
 * If the tables of the removed features (or the old wishlist column on
 * Expense) still exist:
 *   1. delete their storage files and activity entries
 *      (scripts/drop-removed-features.js), then
 *   2. drop them: `prisma db push --accept-data-loss`.
 * Otherwise it does nothing, so every later deploy skips straight past it,
 * and `--accept-data-loss` can never run against anything else.
 *
 * Take a database backup before deploying the version that includes this.
 */
require('dotenv').config();
const { spawnSync } = require('child_process');
const prisma = require('../src/lib/prisma');
const { cleanupRemovedFeatures } = require('./drop-removed-features');

const OLD_TABLES = [
  'Board', 'BoardItem', 'Tag', 'BoardItemTag', 'BoardItemComment',
  'Recipe', 'RecipeRating', 'RecipeFavorite', 'SeasonalVegetable', 'SeasonalFruit',
  'MenuPlan', 'MenuItem', 'WishlistCategory', 'WishlistItem', 'WishlistVote',
  'WishlistPurchaseHistory', 'CalendarEvent', 'TaskCompletion'
];

/** Old tables still present, plus whether Expense keeps the old column. */
const findLeftovers = async () => {
  const rows = await prisma.$queryRaw`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = current_schema() AND table_name = ANY(${OLD_TABLES})`;
  const columns = await prisma.$queryRaw`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'Expense'
      AND column_name = 'linkedWishlistItemId'`;
  return {
    tables: rows.map(r => r.table_name).sort(),
    oldExpenseColumn: columns.length > 0
  };
};

const main = async () => {
  const leftovers = await findLeftovers();
  if (!leftovers.tables.length && !leftovers.oldExpenseColumn) {
    console.log('[migrate] Nothing to migrate.');
    return;
  }

  console.log(`[migrate] Removing old features. Tables: ${leftovers.tables.join(', ') || 'none'}` +
    `${leftovers.oldExpenseColumn ? '; column Expense.linkedWishlistItemId' : ''}`);
  await cleanupRemovedFeatures({ apply: true });
  await prisma.$disconnect();

  const push = spawnSync('npx', ['prisma', 'db', 'push', '--accept-data-loss', '--skip-generate'], {
    stdio: 'inherit',
    shell: process.platform === 'win32'
  });
  if (push.status !== 0) {
    throw new Error(`prisma db push failed with exit code ${push.status}`);
  }

  const after = await findLeftovers();
  if (after.tables.length || after.oldExpenseColumn) {
    throw new Error(`Old tables still present after migrating: ${after.tables.join(', ')}`);
  }
  console.log('[migrate] Done: old tables dropped.');
};

main()
  .catch((err) => {
    console.error('[migrate] Failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

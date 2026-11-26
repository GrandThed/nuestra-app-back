/**
 * One-off cleanup before dropping the tables of the removed features
 * (boards, recipes, menus, lists/wishlists, calendar events and tasks).
 *
 * The Prisma schema no longer has these models, so `prisma db push` refuses
 * to deploy until the tables are dropped. This script:
 *   1. deletes the S3 files those tables point to (board photos, recipe images),
 *      which would otherwise be orphaned in the bucket forever;
 *   2. deletes activity-feed entries about the removed features.
 * It reads the old tables with raw SQL, so run it BEFORE dropping them.
 *
 * Usage (against the target DATABASE_URL and bucket env vars):
 *   node scripts/drop-removed-features.js            # dry run: only counts
 *   node scripts/drop-removed-features.js --apply    # deletes files + activity rows
 * Then drop the tables once (irreversible, take a database backup first):
 *   npx prisma db push --accept-data-loss
 */
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { deleteFile, deleteFileByUrl } = require('../src/services/storage');

const APPLY = process.argv.includes('--apply');

const REMOVED_ENTITY_TYPES = [
  'board', 'board_item', 'recipe', 'menu', 'menu_item',
  'wishlist', 'calendar', 'task'
];

/** Return rows from a table, or [] when it is already gone. */
const readTable = async (sql) => {
  try {
    return await prisma.$queryRawUnsafe(sql);
  } catch (err) {
    if (/does not exist/i.test(err.message)) return [];
    throw err;
  }
};

const removeStoredFile = async (value) => {
  if (value.startsWith('http')) {
    await deleteFileByUrl(value);
  } else {
    await deleteFile(value);
  }
};

const main = async () => {
  const files = new Set();

  const boardItems = await readTable(
    'SELECT "url", "thumbnailUrl", "photoBackDrawingUrl" FROM "BoardItem" WHERE "type" = \'photo\''
  );
  for (const item of boardItems) {
    for (const value of [item.url, item.thumbnailUrl, item.photoBackDrawingUrl]) {
      if (value) files.add(value);
    }
  }

  const boards = await readTable('SELECT "compositeThumbnailKey" FROM "Board"');
  for (const board of boards) {
    if (board.compositeThumbnailKey) files.add(board.compositeThumbnailKey);
  }

  const recipes = await readTable('SELECT "imageUrl" FROM "Recipe"');
  for (const recipe of recipes) {
    if (recipe.imageUrl) files.add(recipe.imageUrl);
  }

  const activityCount = await prisma.activityLog.count({
    where: { entityType: { in: REMOVED_ENTITY_TYPES } }
  });

  console.log(`Files to delete from storage: ${files.size}`);
  console.log(`Activity entries to delete:  ${activityCount}`);

  if (!APPLY) {
    console.log('\nDry run. Re-run with --apply to delete them.');
    return;
  }

  let failed = 0;
  for (const value of files) {
    try {
      await removeStoredFile(value);
    } catch (err) {
      failed++;
      console.error(`Failed to delete ${value}: ${err.message}`);
    }
  }

  const { count } = await prisma.activityLog.deleteMany({
    where: { entityType: { in: REMOVED_ENTITY_TYPES } }
  });

  console.log(`\nDeleted ${files.size - failed} files (${failed} failed) and ${count} activity entries.`);
  console.log('Next: back up the database, then run `npx prisma db push --accept-data-loss`.');
};

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

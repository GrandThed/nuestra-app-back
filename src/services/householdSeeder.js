const prisma = require('../lib/prisma');

/**
 * Default expense categories for new households
 */
const DEFAULT_EXPENSE_CATEGORIES = [
  { name: 'Supermercado', icon: '🛒' },
  { name: 'Restaurantes', icon: '🍽️' },
  { name: 'Transporte', icon: '🚗' },
  { name: 'Servicios', icon: '💡' },
  { name: 'Entretenimiento', icon: '🎬' },
  { name: 'Salud', icon: '💊' },
  { name: 'Hogar', icon: '🏠' },
  { name: 'Otros', icon: '📦' }
];

/**
 * Seed default categories for a new household
 */
const seedHouseholdCategories = async (householdId) => {
  // Create expense categories
  await prisma.expenseCategory.createMany({
    data: DEFAULT_EXPENSE_CATEGORIES.map(cat => ({
      householdId,
      name: cat.name,
      icon: cat.icon
    }))
  });
};

module.exports = {
  seedHouseholdCategories,
  DEFAULT_EXPENSE_CATEGORIES
};

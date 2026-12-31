// Suggested starter category taxonomy seeded for every new restaurant.
// Restaurants can rename or delete any of these from the Menu screen.
const SUGGESTED_CATS = ['Biryani', 'Dosa', 'Starters', 'Chinese', 'South Indian',
  'North Indian', 'Tandoori & Kebabs', 'Burgers', 'Pizza', 'Sandwiches',
  'Rolls & Wraps', 'Fried Chicken', 'Meals & Combos', 'Desserts', 'Ice Cream', 'Beverages'];

async function seedSuggestedCats(db, restaurantId) {
  const { rows } = await db.query(
    'SELECT lower(name) AS n FROM categories WHERE restaurant_id = $1',
    [restaurantId]
  );
  const have = new Set(rows.map(r => r.n));
  const missing = SUGGESTED_CATS.filter((name) => !have.has(name.toLowerCase()));
  if (missing.length) {
    // One bulk insert (was one INSERT per category — N+1); sort_order
    // keeps the same 0..n sequence the loop produced.
    await db.query(
      `INSERT INTO categories (restaurant_id, name, sort_order)
       SELECT $1, n, s FROM unnest($2::text[], $3::int[]) AS t(n, s)`,
      [restaurantId, missing, missing.map((_, i) => i)]
    );
  }
}

module.exports = { SUGGESTED_CATS, seedSuggestedCats };

// PostgreSQL connection pool + boot-time schema run + seeding.
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { Pool } = require('pg');
const { geocodeAddress } = require('./lib/geocode');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 25,                    // headroom for 1000+ concurrent app users polling
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  statement_timeout: 15000,   // kill runaway queries before they cascade
  query_timeout: 15000,
});

function query(text, params) {
  return pool.query(text, params);
}

async function initDb() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  try {
    await pool.query(schema);
  } catch (e) { e.phase = 'schema'; throw e; }
  try {
    await migrate();
  } catch (e) { e.phase = 'migrate'; throw e; }
  try {
    await seed();
  } catch (e) { e.phase = 'seed'; throw e; }
  console.log('Database ready');
  // Pin backfill (2026-12-31 Play fix): approved restaurants with no pin get
  // one from geocoding their own stored address (precise + within 25 km of
  // Nellore only, same guard as the read-time fallback). Fire-and-forget so
  // boot never waits on Google; only NULL pins are filled, never overwritten.
  backfillRestaurantPins().catch((e) =>
    console.warn('[pins] backfill skipped:', e && e.message));
}

async function backfillRestaurantPins() {
  const { rows } = await pool.query(
    `SELECT id, name, address FROM restaurants
      WHERE status = 'approved' AND (lat IS NULL OR lng IS NULL)
        AND address IS NOT NULL AND TRIM(address) <> ''
      LIMIT 20`);
  await Promise.all(rows.map(async (r) => {
    const g = await geocodeAddress(r.address);
    if (!g) { console.log('[pins] no precise geocode for', r.name); return; }
    await pool.query(
      'UPDATE restaurants SET lat = $1, lng = $2, updated_at = NOW() WHERE id = $3 AND lat IS NULL',
      [g.lat, g.lng, r.id]);
    console.log('[pins] pin set from stored address for', r.name);
  }));
}

// Idempotent migrations for databases created before these columns existed.
// The whole migrate runs inside ONE transaction: a failure midway used to
// leave a half-migrated DB (later steps applied, earlier ones not); now it
// rolls back and the next boot retries from a clean state. Postgres DDL is
// transactional, so BEGIN/COMMIT covers every ALTER/CREATE below.
async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const q = (t) => client.query(t);

  // Role-splitting: one phone -> separate profile per role.
  await q(`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_phone_key') THEN
      ALTER TABLE users DROP CONSTRAINT users_phone_key;
    END IF;
  END $$`);
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_phone_role_key') THEN
      ALTER TABLE users ADD CONSTRAINT users_phone_role_key UNIQUE (phone, role);
    END IF;
  END $$`);
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS dob date');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS is_student boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code text');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by uuid');
  // Google sign-in (2026-11-18): email column + phone nullable, unique per role.
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS email text');
  // Welcome push (once per customer): timestamp of the first welcome sent.
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS welcome_push_sent_at timestamptz');
  // OTP brute-force lockout (2026-12-31 security fix): wrong-code attempts per code.
  await q('ALTER TABLE otp_codes ADD COLUMN IF NOT EXISTS attempts int NOT NULL DEFAULT 0');
  await q('ALTER TABLE users ALTER COLUMN phone DROP NOT NULL');
  await q('CREATE UNIQUE INDEX IF NOT EXISTS users_email_role_key ON users (email, role)');
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_referred_by_fkey') THEN
      ALTER TABLE users ADD CONSTRAINT users_referred_by_fkey
        FOREIGN KEY (referred_by) REFERENCES users(id) ON DELETE SET NULL;
    END IF;
  END $$`);
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_referral_code_key') THEN
      ALTER TABLE users ADD CONSTRAINT users_referral_code_key UNIQUE (referral_code);
    END IF;
  END $$`);

  // Restaurants: verified badge, chef profile, GST, birthday dessert
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS verified boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS chef_name text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS chef_photo text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS chef_story text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS gstin text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS birthday_dessert boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS is_coming_soon boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS opens_at_we time');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS closes_at_we time');
  // Restaurant QA (2026-11-27): profile fields the app sends but the repo
  // never created — the live DB has them out-of-band; make the repo reproduce it.
  await q("ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS cuisines text[] NOT NULL DEFAULT '{}'");
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS is_pure_veg boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS late_cancels int NOT NULL DEFAULT 0');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS scheduling_suspended boolean NOT NULL DEFAULT false');

  // Menu items: meal slots, combos, allergens
  await q("ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS meal_slot text[] NOT NULL DEFAULT '{all}'");
  await q('ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS calories INT');
  await q('ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS protein_g NUMERIC(5,1)');
  await q('ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS is_jain BOOLEAN DEFAULT false');
  // meal_slot was single text before multi-select — convert legacy values to text[].
  // Conversion and CHECK are separate idempotent blocks: if an earlier run
  // converted the type but died before adding the CHECK, a retry used to
  // skip the whole block (data_type was no longer 'text') and the constraint
  // was lost forever. Now the CHECK block has its own guard and completes.
  await q(`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_name = 'menu_items' AND column_name = 'meal_slot' AND data_type = 'text') THEN
      ALTER TABLE menu_items ALTER COLUMN meal_slot DROP DEFAULT;
      ALTER TABLE menu_items DROP CONSTRAINT IF EXISTS menu_items_meal_slot_check;
      ALTER TABLE menu_items ALTER COLUMN meal_slot TYPE text[] USING ARRAY[meal_slot]::text[];
      ALTER TABLE menu_items ALTER COLUMN meal_slot SET DEFAULT '{all}';
    END IF;
  END $$`);
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'menu_items_meal_slot_check') THEN
      ALTER TABLE menu_items ADD CONSTRAINT menu_items_meal_slot_check
        CHECK (meal_slot <@ ARRAY['all','breakfast','lunch','dinner']);
    END IF;
  END $$`);
  await q('ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS is_combo boolean NOT NULL DEFAULT false');
  await q("ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS allergens jsonb NOT NULL DEFAULT '[]'");

  // Orders: new lifecycle fields
  await q(`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'promised_at')
       AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'eta_at') THEN
      ALTER TABLE orders RENAME COLUMN promised_at TO eta_at;
    END IF;
  END $$`);
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS eta_at timestamptz');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_photo text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS packed_at timestamptz');
  // b985 ETA engine: predicted vs actual, one row per order. Additive.
  await q(`CREATE TABLE IF NOT EXISTS eta_predictions (
    order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    predicted_minutes int NOT NULL,
    predicted_delivery_at timestamptz,
    components jsonb NOT NULL DEFAULT '{}',
    actual_minutes int,
    error_minutes int,
    created_at timestamptz NOT NULL DEFAULT now())`);
  // Prep actuals table (was lazy-created in owner.js on Ready) — ensure
  // it exists so the ETA learning query never depends on order history.
  await q(`CREATE TABLE IF NOT EXISTS restaurant_prep_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_id UUID NOT NULL,
    restaurant_id UUID NOT NULL,
    accepted_at TIMESTAMPTZ,
    ready_at TIMESTAMPTZ DEFAULT now(),
    prep_minutes NUMERIC,
    created_at TIMESTAMPTZ DEFAULT now())`);
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_photo text');
  // Backfill share tokens ONLY when the column was just added. The old code
  // ran a full-table UPDATE on every boot — a full scan of orders on every
  // deploy — even though every order written since has a token already.
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name = 'orders' AND column_name = 'share_token') THEN
      ALTER TABLE orders ADD COLUMN share_token text;
      UPDATE orders SET share_token = substr(md5(random()::text || id::text), 1, 12)
        WHERE share_token IS NULL;
    END IF;
  END $$`);
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_share_token_key') THEN
      ALTER TABLE orders ADD CONSTRAINT orders_share_token_key UNIQUE (share_token);
    END IF;
  END $$`);
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_otp_hash text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_otp text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT now()');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS fssai_license text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_otp_plain text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_payment_id text');
  await q('CREATE UNIQUE INDEX IF NOT EXISTS orders_razorpay_payment_id_key ON orders (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_lat double precision');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_lng double precision');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_label text');
  // "Almost here" push (user 2026-11-26): timestamp flag so the <=5-min
  // alert fires exactly once per order.
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS almost_here_push_sent_at timestamptz');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS opens_at text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS closes_at text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number text');
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_order_number_key') THEN
      ALTER TABLE orders ADD CONSTRAINT orders_order_number_key UNIQUE (order_number);
    END IF;
  END $$`);
  await q("ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_type text NOT NULL DEFAULT 'delivery'");
  // b848 pickup: order_type gains 'pickup'. schema.sql's inline CHECK
  // (delivery/dinein only) is auto-named orders_order_type_check on live DBs;
  // drop + re-add so a pickup insert is not rejected with 23514.
  await q('ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_type_check');
  await q(`ALTER TABLE orders ADD CONSTRAINT orders_order_type_check
    CHECK (order_type IN ('delivery','dinein','pickup'))`);
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_id uuid');
  // Dine-in table link (added here, not in schema.sql, because on existing
  // databases the table_id column only exists after the line above).
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_table_id_fkey') THEN
      ALTER TABLE orders ADD CONSTRAINT orders_table_id_fkey
        FOREIGN KEY (table_id) REFERENCES tables(id) ON DELETE SET NULL;
    END IF;
  END $$`);
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_note text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS no_cutlery boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS tip_paise int NOT NULL DEFAULT 0');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS recipient_name text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS recipient_phone text');
  // Customer snapshot (2026-11-27): name/phone/address frozen onto the order
  // at placement, so a later account deletion (which anonymizes the live
  // columns) can never erase who ordered. The deletion flow deliberately
  // leaves these three columns alone.
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_name text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_address text');
  // COD 'collected' status
  await q('ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_status_check');
  await q(`ALTER TABLE orders ADD CONSTRAINT orders_payment_status_check
    CHECK (payment_status IN ('pending','paid','failed','refunded','collected','refund_pending','void'))`);
  // Remove wallet/credit remnants
  await q('ALTER TABLE orders DROP COLUMN IF EXISTS credits_used_paise');
  await q('DROP TABLE IF EXISTS customer_credits');

  // Quest bonuses survive quest deletion
  await q('ALTER TABLE rider_bonuses DROP CONSTRAINT IF EXISTS rider_bonuses_quest_id_fkey');
  await q('ALTER TABLE rider_bonuses ALTER COLUMN quest_id DROP NOT NULL');
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rider_bonuses_quest_id_fkey') THEN
      ALTER TABLE rider_bonuses ADD CONSTRAINT rider_bonuses_quest_id_fkey
        FOREIGN KEY (quest_id) REFERENCES quests(id) ON DELETE SET NULL;
    END IF;
  END $$`);

  // Support tickets: resolution notes + photo attachments
  await q('ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS resolution_note text');
  await q('ALTER TABLE support_tickets ADD COLUMN IF NOT EXISTS photo_url text');

  // Audit log: per-session staff name
  await q('ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS staff_name text');

  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS aadhaar_no text');
  // Confidential storage (2026-11-27): Aadhar is minimized at approval — only
  // the last 4 digits + a verified flag are kept. See src/lib/secure.js.
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS aadhaar_last4 text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS aadhaar_verified boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS aadhaar_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS profile_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS cancelled_deliveries int NOT NULL DEFAULT 0');
  // Full rider registration (Swiggy/Zomato-style) — 2026-10-15
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS dob date');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS gender text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS email text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS address text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS aadhaar_front_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS aadhaar_back_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS pan_no text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS pan_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS licence_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS rc_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS bank_account text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS ifsc text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS cancelled_cheque_photo text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS upi_id text');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS registration_step int NOT NULL DEFAULT 0');
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS registration_completed boolean NOT NULL DEFAULT false');
  // b960 live tracking: when the rider's GPS last arrived, so the customer
  // app can say "updated 9 min ago" instead of calling a stale pin live.
  await q('ALTER TABLE riders ADD COLUMN IF NOT EXISTS location_at timestamptz');
  await q('ALTER TABLE coupons ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now()');
  await q('ALTER TABLE coupons ADD COLUMN IF NOT EXISTS requires_student boolean NOT NULL DEFAULT false');
  // Trip grouping for on-the-way multi-restaurant orders
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS trip_id uuid');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS group_code text');
  await q('CREATE INDEX IF NOT EXISTS idx_orders_group_code ON orders(group_code)');
  await q('ALTER TABLE order_items ADD COLUMN IF NOT EXISTS person_name text');
  // Dish customizations (2026-12-31): the option-group tables existed only
  // in the live DB, never in the repo — a fresh database could not boot
  // (schema.sql indexes them) or reproduce prod. Create them additively,
  // matching the live columns the code uses; IF NOT EXISTS + column adds
  // keep this a no-op on the live DB. order_items.customizations freezes
  // the chosen options [{group_id, group_name, option_id, option_name,
  // price_paise}] next to name_snapshot; group_order_items carries the
  // same snapshot from group add to host checkout. All idempotent.
  await q(`CREATE TABLE IF NOT EXISTS customization_groups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    menu_item_id uuid NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
    name text NOT NULL,
    required boolean NOT NULL DEFAULT false,
    max_select int NOT NULL DEFAULT 1,
    sort int NOT NULL DEFAULT 0,
    subtitle text
  )`);
  await q(`CREATE TABLE IF NOT EXISTS customization_options (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id uuid NOT NULL REFERENCES customization_groups(id) ON DELETE CASCADE,
    name text NOT NULL,
    price_paise int NOT NULL DEFAULT 0,
    sort int NOT NULL DEFAULT 0,
    description text,
    serves text,
    badge text
  )`);
  await q('ALTER TABLE customization_groups ADD COLUMN IF NOT EXISTS required boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE customization_groups ADD COLUMN IF NOT EXISTS max_select int NOT NULL DEFAULT 1');
  await q('ALTER TABLE customization_groups ADD COLUMN IF NOT EXISTS sort int NOT NULL DEFAULT 0');
  await q('ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS price_paise int NOT NULL DEFAULT 0');
  await q('ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS sort int NOT NULL DEFAULT 0');
  // Exact-design presentation text (additive, nullable, idempotent):
  // group subtitle + option description/serves/badge, filled by the
  // restaurant in the editors, rendered by the customer sheet when set.
  await q('ALTER TABLE customization_groups ADD COLUMN IF NOT EXISTS subtitle text');
  await q('ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS description text');
  await q('ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS serves text');
  await q('ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS badge text');
  await q("ALTER TABLE order_items ADD COLUMN IF NOT EXISTS customizations jsonb NOT NULL DEFAULT '[]'::jsonb");
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS aadhar text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS aadhar_last4 text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS aadhar_verified boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS aadhar text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS aadhar_last4 text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS aadhar_verified boolean NOT NULL DEFAULT false');
  // Restaurant-owner bank details (2026-11-27, user-directed reversal of the
  // "never store bank details" rule — owners only, for settlements).
  // bank_account/ifsc/upi_id are encrypted at rest via src/lib/secure.js;
  // account_holder_name and cancelled_cheque_photo are plain; see src/lib/bank.js.
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS account_holder_name text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS bank_account text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS bank_account_last4 text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS ifsc text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS upi_id text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS cancelled_cheque_photo text');
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS bank_verified boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS account_holder_name text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS bank_account text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS bank_account_last4 text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS ifsc text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS upi_id text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS cancelled_cheque_photo text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS bank_verified boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS description text');
  await q("ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS cuisines text[] NOT NULL DEFAULT '{}'");
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS opens_at text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS closes_at text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS opens_at_we text');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS closes_at_we text');

  // Customer memory: preferences, favorites, coupon issuances (survive reinstalls)
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS veg_only boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS healthy_default boolean NOT NULL DEFAULT false');
  await q(`CREATE TABLE IF NOT EXISTS favorites (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity_type text NOT NULL CHECK (entity_type IN ('restaurant','dish')),
    entity_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (customer_id, entity_type, entity_id)
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_favorites_customer ON favorites(customer_id)');
  await q(`CREATE TABLE IF NOT EXISTS coupon_issuances (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    coupon_code text NOT NULL,
    source text,
    issued_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, coupon_code)
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_coupon_issuances_user ON coupon_issuances(user_id)');


  // Trip-based rider payout (user 2026-10-15): is_primary + trip payout fields
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_primary BOOLEAN DEFAULT FALSE');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS trip_payout_paise INTEGER');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS trip_distance_km NUMERIC(8,2)');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS trip_intermediate_stops INTEGER DEFAULT 0');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS trip_payout_breakdown JSONB');
  await q('CREATE INDEX IF NOT EXISTS orders_trip_id_idx ON orders(trip_id)');

  // Group orders (user 2026-10-18)
  await q(`CREATE TABLE IF NOT EXISTS group_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(8) UNIQUE NOT NULL,
    restaurant_id UUID NOT NULL REFERENCES restaurants(id),
    host_user_id UUID NOT NULL,
    host_name VARCHAR(100),
    status VARCHAR(20) DEFAULT 'open',
    created_at TIMESTAMPTZ DEFAULT now(),
    closed_at TIMESTAMPTZ
  )`);
  await q(`CREATE TABLE IF NOT EXISTS group_order_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    group_id UUID NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE,
    dish_id UUID NOT NULL REFERENCES menu_items(id),
    qty INT NOT NULL DEFAULT 1,
    person_name VARCHAR(50) NOT NULL,
    added_at TIMESTAMPTZ DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_go_code ON group_orders(code)');
  await q('CREATE INDEX IF NOT EXISTS idx_goi_group ON group_order_items(group_id)');
  await q('ALTER TABLE group_order_items ADD COLUMN IF NOT EXISTS added_by_user_id uuid');
  await q("ALTER TABLE group_order_items ADD COLUMN IF NOT EXISTS customizations jsonb NOT NULL DEFAULT '[]'::jsonb");

  // Push device tokens (FCM). One row per device token; re-login reassigns it.
  await q(`CREATE TABLE IF NOT EXISTS push_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role text NOT NULL,
    token text NOT NULL UNIQUE,
    platform text NOT NULL CHECK (platform IN ('android','ios','web')),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id)');

  // (Share-token backfill moved up to the column-add block above so it runs
  // only when the column is new — no per-boot full-table UPDATE anymore.)

  // Banner promotions (customer-app hero banners, managed no-code from admin).
  await q(`CREATE TABLE IF NOT EXISTS banner_promotions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
    title text NOT NULL,
    image_url text,
    starts_at timestamptz NOT NULL DEFAULT now(),
    ends_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_banner_promotions_restaurant ON banner_promotions(restaurant_id)');
  await q('CREATE INDEX IF NOT EXISTS idx_banner_promotions_active ON banner_promotions(starts_at, ends_at)');

  // Search events for trending: one row per submitted search, with the dish
  // ids shown in that search's results. search_count per dish/restaurant is
  // aggregated live (last 7 days) — no counters to keep in sync.
  await q(`CREATE TABLE IF NOT EXISTS search_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    query text NOT NULL,
    dish_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_search_events_created ON search_events(created_at)');
  // Per-user search history for recommendations: the signed-in searcher's id
  // (null for guest searches, which stay anonymous as before).
  await q('ALTER TABLE search_events ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE SET NULL');
  await q('CREATE INDEX IF NOT EXISTS idx_search_events_user ON search_events(user_id, created_at)');

  // b952 Nellore ticket scratch reward: one row per user per milestone
  // (10th, 20th, ... ticket), so a coupon can never be minted twice for
  // the same milestone and revealed/redeemed state survives reinstalls.
  await q(`CREATE TABLE IF NOT EXISTS ticket_rewards (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    milestone int NOT NULL,
    coupon_code text NOT NULL UNIQUE,
    order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
    revealed_at timestamptz,
    redeemed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, milestone)
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_ticket_rewards_user ON ticket_rewards(user_id)');

  // Public campaign coupons (2026-12-21): admin-created coupons are for
  // every customer, but checkout required a per-user coupon_issuances row
  // (only referral/ticket coupons get one), so admin coupons failed with
  // "not issued to you" for everyone. is_public marks campaign coupons;
  // referral/ticket coupons stay issuance-only (default false). One-time
  // backfill: existing coupons with no issuance and no ticket reward were
  // admin campaigns, so make them public. Runs only when the column is
  // first added, so an admin later unchecking "everyone" is never undone.
  await q(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_name = 'coupons' AND column_name = 'is_public') THEN
      ALTER TABLE coupons ADD COLUMN is_public boolean NOT NULL DEFAULT false;
      UPDATE coupons c SET is_public = true
       WHERE NOT EXISTS (SELECT 1 FROM coupon_issuances ci WHERE ci.coupon_code = c.code)
         AND NOT EXISTS (SELECT 1 FROM ticket_rewards tr WHERE tr.coupon_code = c.code);
    END IF;
  END $$`);

  // Notifications (2026-12-20): real customer preferences (offers OPT-IN,
  // default off), the offers cap log (max 2 / rolling 7 days), and one-time
  // dedupe keys (scratch-ready). All additive and idempotent.
  await q(`CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    order_updates boolean NOT NULL DEFAULT true,
    offers boolean NOT NULL DEFAULT false,
    restaurant_open boolean NOT NULL DEFAULT true,
    rewards boolean NOT NULL DEFAULT true,
    group_orders boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q(`CREATE TABLE IF NOT EXISTS push_send_log (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category text NOT NULL,
    type text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_push_send_log_user ON push_send_log(user_id, category, created_at)');
  await q(`CREATE TABLE IF NOT EXISTS notification_dedupe (
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, key)
  )`);

  // Notification Studio (Lokesh, 2026-12-22): admin total-customization
  // notifications. One row = schedule + history record with the last run's
  // real sent/failed/suppressed counts. Additive and idempotent.
  await q(`CREATE TABLE IF NOT EXISTS notification_campaigns (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title text NOT NULL,
    body text NOT NULL,
    audience text NOT NULL DEFAULT 'all'
      CHECK (audience IN ('all','students','ordered','never_ordered','user')),
    target_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    route text NOT NULL DEFAULT '#/home',
    sound text NOT NULL DEFAULT 'ding' CHECK (sound IN ('ding','silent','default')),
    image_url text,
    template text,
    repeat_rule text NOT NULL DEFAULT 'none' CHECK (repeat_rule IN ('none','daily','weekly')),
    status text NOT NULL DEFAULT 'scheduled'
      CHECK (status IN ('scheduled','sending','sent','failed','cancelled')),
    next_run_at timestamptz,
    last_run_at timestamptz,
    run_count integer NOT NULL DEFAULT 0,
    tokens integer NOT NULL DEFAULT 0,
    sent integer NOT NULL DEFAULT 0,
    failed integer NOT NULL DEFAULT 0,
    suppressed jsonb NOT NULL DEFAULT '{}',
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  await q('CREATE INDEX IF NOT EXISTS idx_notif_campaigns_due ON notification_campaigns(status, next_run_at)');
  await q('CREATE INDEX IF NOT EXISTS idx_notif_campaigns_created ON notification_campaigns(created_at DESC)');

  // ---- Performance indexes (2026-12-31): columns searched / sorted /
  // joined on hot paths that had no index. Guarded per-table so a fresh
  // database missing a legacy table (customization_*, notifications,
  // audit_logs are not in schema.sql) still boots; on the live DB every
  // table exists and every index is created. Idempotent.
  await q(`DO $$
  DECLARE
    idx text[][] := ARRAY[
      -- orders: customer/restaurant/rider history lists sort by placed_at
      ['orders', 'CREATE INDEX IF NOT EXISTS idx_orders_customer_placed ON orders(customer_id, placed_at DESC)'],
      ['orders', 'CREATE INDEX IF NOT EXISTS idx_orders_restaurant_placed ON orders(restaurant_id, placed_at DESC)'],
      ['orders', 'CREATE INDEX IF NOT EXISTS idx_orders_rider_placed ON orders(rider_id, placed_at DESC)'],
      ['orders', 'CREATE INDEX IF NOT EXISTS idx_orders_status_placed ON orders(status, placed_at DESC)'],
      ['orders', 'CREATE INDEX IF NOT EXISTS idx_orders_offered_rider ON orders(offered_to_rider_id) WHERE offered_to_rider_id IS NOT NULL'],
      -- menu search / category pages / price sort
      ['menu_items', 'CREATE INDEX IF NOT EXISTS idx_menu_rest_avail_sort ON menu_items(restaurant_id, available, sort_order, name)'],
      ['menu_items', 'CREATE INDEX IF NOT EXISTS idx_menu_category ON menu_items(category_id)'],
      ['menu_items', 'CREATE INDEX IF NOT EXISTS idx_menu_price ON menu_items(price_paise) WHERE available = true'],
      ['categories', 'CREATE INDEX IF NOT EXISTS idx_categories_rest_sort ON categories(restaurant_id, sort_order, name)'],
      -- restaurant discovery: approved list + rating sort + owner lookup
      ['restaurants', 'CREATE INDEX IF NOT EXISTS idx_restaurants_status_rating ON restaurants(status, rating_avg DESC)'],
      ['restaurants', 'CREATE INDEX IF NOT EXISTS idx_restaurants_owner ON restaurants(owner_id)'],
      ['restaurants', 'CREATE INDEX IF NOT EXISTS idx_restaurants_created ON restaurants(created_at DESC)'],
      -- order_items joins for charts / people-ordered aggregates
      ['order_items', 'CREATE INDEX IF NOT EXISTS idx_order_items_menu ON order_items(menu_item_id)'],
      -- ratings aggregates + review photos
      ['ratings', 'CREATE INDEX IF NOT EXISTS idx_ratings_ratee_created ON ratings(ratee_type, ratee_id, created_at DESC)'],
      ['ratings', 'CREATE INDEX IF NOT EXISTS idx_ratings_order ON ratings(order_id)'],
      -- notifications inbox (user + newest first)
      ['notifications', 'CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC)'],
      -- addresses default-first list
      ['addresses', 'CREATE INDEX IF NOT EXISTS idx_addresses_user_default ON addresses(user_id, is_default DESC, label)'],
      -- favorites lookup by entity
      ['favorites', 'CREATE INDEX IF NOT EXISTS idx_favorites_entity ON favorites(entity_type, entity_id)'],
      -- coupons / issuances
      ['coupons', 'CREATE INDEX IF NOT EXISTS idx_coupons_active_created ON coupons(active, created_at DESC)'],
      ['coupon_issuances', 'CREATE INDEX IF NOT EXISTS idx_coupon_issuances_user_issued ON coupon_issuances(user_id, issued_at DESC)'],
      -- settlements / payouts / cod by owner + period/status
      ['settlements', 'CREATE INDEX IF NOT EXISTS idx_settlements_rest_period ON settlements(restaurant_id, period_start DESC)'],
      ['rider_payouts', 'CREATE INDEX IF NOT EXISTS idx_rider_payouts_rider_created ON rider_payouts(rider_id, created_at DESC)'],
      ['rider_cod_ledger', 'CREATE INDEX IF NOT EXISTS idx_cod_rider_settled ON rider_cod_ledger(rider_id, settled, created_at DESC)'],
      -- support / callbacks queues
      ['support_tickets', 'CREATE INDEX IF NOT EXISTS idx_tickets_user_created ON support_tickets(user_id, created_at DESC)'],
      ['support_tickets', 'CREATE INDEX IF NOT EXISTS idx_tickets_status_created ON support_tickets(status, created_at DESC)'],
      ['callback_requests', 'CREATE INDEX IF NOT EXISTS idx_callbacks_user_created ON callback_requests(user_id, created_at DESC)'],
      -- applications / student queues
      ['restaurant_applications', 'CREATE INDEX IF NOT EXISTS idx_applications_status_created ON restaurant_applications(status, created_at DESC)'],
      ['student_applications', 'CREATE INDEX IF NOT EXISTS idx_student_apps_status_created ON student_applications(status, created_at DESC)'],
      ['student_applications', 'CREATE INDEX IF NOT EXISTS idx_student_apps_user ON student_applications(user_id)'],
      -- riders: online dispatch scan + status lists
      ['riders', 'CREATE INDEX IF NOT EXISTS idx_riders_status_online ON riders(status, online)'],
      ['riders', 'CREATE INDEX IF NOT EXISTS idx_riders_created ON riders(created_at DESC)'],
      -- users: role scans (admins, audiences) + referral count
      ['users', 'CREATE INDEX IF NOT EXISTS idx_users_role_created ON users(role, created_at DESC)'],
      ['users', 'CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by)'],
      -- collections membership reverse lookup
      ['collection_restaurants', 'CREATE INDEX IF NOT EXISTS idx_collection_rests_restaurant ON collection_restaurants(restaurant_id)'],
      ['collections', 'CREATE INDEX IF NOT EXISTS idx_collections_active_sort ON collections(active, sort_order, name)'],
      -- open alerts sweep (restaurant + age)
      ['restaurant_open_alerts', 'CREATE INDEX IF NOT EXISTS idx_open_alerts_restaurant ON restaurant_open_alerts(restaurant_id, created_at)'],
      -- banner promotions active window
      ['banner_promotions', 'CREATE INDEX IF NOT EXISTS idx_banner_active_window ON banner_promotions(starts_at DESC, created_at DESC)'],
      -- customization sort order
      ['customization_groups', 'CREATE INDEX IF NOT EXISTS idx_cust_groups_item_sort ON customization_groups(menu_item_id, sort, name)'],
      ['customization_options', 'CREATE INDEX IF NOT EXISTS idx_cust_opts_group_sort ON customization_options(group_id, sort, name)'],
      -- audit log newest first
      ['audit_logs', 'CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC)'],
      -- dish ratings newest first per dish
      ['dish_ratings', 'CREATE INDEX IF NOT EXISTS idx_dish_ratings_dish_created ON dish_ratings(dish_id, created_at DESC)'],
      -- group order items by group + time
      ['group_order_items', 'CREATE INDEX IF NOT EXISTS idx_goi_group_added ON group_order_items(group_id, added_at)'],
      -- push tokens by role (broadcast audience)
      ['push_tokens', 'CREATE INDEX IF NOT EXISTS idx_push_tokens_role_user ON push_tokens(role, user_id)'],
      -- otp lookup by phone + newest
      ['otp_codes', 'CREATE INDEX IF NOT EXISTS idx_otp_phone_created ON otp_codes(phone, created_at DESC)'],
      -- quests active window
      ['quests', 'CREATE INDEX IF NOT EXISTS idx_quests_active_window ON quests(active, starts_at, ends_at)'],
      -- owner portal (2026-12-31): status-filtered order list + sales range,
      -- menu list order, gallery/tables/settlements sorts
      ['orders', 'CREATE INDEX IF NOT EXISTS idx_orders_rest_status_placed ON orders(restaurant_id, status, placed_at DESC)'],
      ['menu_items', 'CREATE INDEX IF NOT EXISTS idx_menu_rest_sort ON menu_items(restaurant_id, sort_order, name)'],
      ['restaurant_photos', 'CREATE INDEX IF NOT EXISTS idx_rest_photos_rest_created ON restaurant_photos(restaurant_id, created_at DESC)'],
      ['tables', 'CREATE INDEX IF NOT EXISTS idx_tables_rest_label ON tables(restaurant_id, label)'],
      ['settlements', 'CREATE INDEX IF NOT EXISTS idx_settlements_rest_period_created ON settlements(restaurant_id, period_start DESC, created_at DESC)']
    ];
    pair text[];
  BEGIN
    FOREACH pair SLICE 1 IN ARRAY idx LOOP
      IF to_regclass('public.' || pair[1]) IS NOT NULL THEN
        EXECUTE pair[2];
      END IF;
    END LOOP;
  END $$`);
  // Trigram indexes for ILIKE '%word%' dish/restaurant search. Guarded:
  // if the extension cannot be created, search still works (seq scan).
  await q(`DO $$ BEGIN
    BEGIN
      CREATE EXTENSION IF NOT EXISTS pg_trgm;
    EXCEPTION WHEN OTHERS THEN
      RAISE NOTICE 'pg_trgm unavailable, skipping trigram indexes';
      RETURN;
    END;
    IF to_regclass('public.menu_items') IS NOT NULL THEN
      EXECUTE 'CREATE INDEX IF NOT EXISTS idx_menu_name_trgm ON menu_items USING gin (name gin_trgm_ops)';
    END IF;
    IF to_regclass('public.restaurants') IS NOT NULL THEN
      EXECUTE 'CREATE INDEX IF NOT EXISTS idx_restaurants_name_trgm ON restaurants USING gin (name gin_trgm_ops)';
    END IF;
    IF to_regclass('public.categories') IS NOT NULL THEN
      EXECUTE 'CREATE INDEX IF NOT EXISTS idx_categories_name_trgm ON categories USING gin (name gin_trgm_ops)';
    END IF;
  END $$`);

  // ---- Play-acceptance backend fixes (2026-12-31) ----
  // is_demo: Play-reviewer demo kitchen, excluded from every customer
  // surface. token_version: JWT revocation on password change/reset.
  // pickup_otp_hash + attempt counters: served/rider code lockout.
  // restaurant_applications.password_hash: the apply password is held on
  // the application and only becomes a login at approval (no unverified
  // owner credential is created for a phone number nobody proved).
  await q('ALTER TABLE restaurants ADD COLUMN IF NOT EXISTS is_demo boolean NOT NULL DEFAULT false');
  await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version int NOT NULL DEFAULT 0');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_otp_hash text');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_otp_attempts int NOT NULL DEFAULT 0');
  await q('ALTER TABLE orders ADD COLUMN IF NOT EXISTS rider_pickup_attempts int NOT NULL DEFAULT 0');
  await q('ALTER TABLE restaurant_applications ADD COLUMN IF NOT EXISTS password_hash text');

  // ---- One-time data fix (2026-12-31, Lokesh: fix Play reviewer rejects) ----
  // Guarded by a marker row so it runs exactly once; every statement is
  // scoped to exact record ids verified against the live public list, and
  // suspension (not deletion) keeps ghost/test records reversible in Admin.
  await q(`CREATE TABLE IF NOT EXISTS data_fixes (
    key text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT NOW())`);
  const fix = await client.query(
    "SELECT 1 FROM data_fixes WHERE key = 'playfix_20261231_v1'");
  if (!fix.rows[0]) {
    // Ghost/test restaurants -> suspended (off public list, reversible):
    // 1234567890, Abc fast foods, Naga Lokesh Sai, Alla Bhavya Sree, and the
    // duplicate Srinivasa Onions (single 'Onions' dish at Rs 299; the kept
    // Srinivasa onions record has Large/Medium/Small onion variants).
    await client.query(
      `UPDATE restaurants SET status = 'suspended', updated_at = NOW()
        WHERE status = 'approved' AND id IN (
          '885a98a4-5880-4058-b216-d20022fa03da',
          '66d9f95d-7b27-4663-976c-e9ae8e5272e9',
          '66436d5c-dd5b-436d-ad13-8252b4133249',
          'bcb6142b-ea5e-4823-8bfc-e14e210fada0',
          '4bd24840-955e-48e8-b6ff-84a13a7700ca')`);
    // Test nutrition (exactly 1000 kcal on all four) -> null, never invented:
    // Sri Durga Biryani/Hi/Hi1, Arogya Idlis Ragi Dosa.
    await client.query(
      `UPDATE menu_items SET calories = NULL, protein_g = NULL
        WHERE calories = 1000 AND id IN (
          'b538f8e3-7cc1-465c-ab69-a31bb9b35c38',
          'cfe9b1d3-37ce-4ac7-b38b-dd935a673895',
          'e38e7633-329a-49ff-9c24-819354bcd1f3',
          '844516c1-b0bb-449b-98b8-b4132d998f26')`);
    // Test dishes 'Hi'/'Hi1' on Sri Durga -> hidden (reversible).
    await client.query(
      `UPDATE menu_items SET available = false
        WHERE id IN ('cfe9b1d3-37ce-4ac7-b38b-dd935a673895',
                     'e38e7633-329a-49ff-9c24-819354bcd1f3')`);
    // Testing hours for the Feb 14 release, only where hours were empty
    // (existing hours untouched; Admin-editable). Weekday = weekend.
    const hours = [
      // Arogya Idlis (idli/dosa house): 07:00-22:00
      ['9c8efa85-6b00-4f95-ba48-4ca5d0bbf483', '07:00', '22:00'],
      // Asli Nellore Family Dhaba: 11:00-23:00
      ['3c2869b2-3cdb-4e94-813a-33b535b5ad4e', '11:00', '23:00'],
      // chennai hotel: 10:00-22:00
      ['d36eb154-a593-4d92-8de1-d8d81ffa0c3c', '10:00', '22:00'],
      // Srinivasa onions: 09:00-21:00
      ['99758977-4108-40d3-8bf1-4acdc1ca18bf', '09:00', '21:00'],
    ];
    for (const [id, opens, closes] of hours) {
      await client.query(
        `UPDATE restaurants
            SET opens_at = $2, closes_at = $3, opens_at_we = $2, closes_at_we = $3,
                updated_at = NOW()
          WHERE id = $1 AND opens_at IS NULL AND closes_at IS NULL`,
        [id, opens, closes]);
    }
    // Sri Durga already has weekday hours (kept); fill empty weekend = weekday.
    await client.query(
      `UPDATE restaurants SET opens_at_we = opens_at, closes_at_we = closes_at,
              updated_at = NOW()
        WHERE id = '98847df8-78d6-4989-b51d-b668455099c0'
          AND opens_at_we IS NULL AND closes_at_we IS NULL`);
    // Arogya Idlis: cuisines + description from its real menu (33 veg dishes:
    // idlis, dosas, millet specials) and stored Ramji Nagar address.
    await client.query(
      `UPDATE restaurants
          SET cuisines = ARRAY['South Indian', 'Idli', 'Dosa'],
              description = 'Pure veg idlis, dosas and millet specials from Ramji Nagar, Nellore.',
              updated_at = NOW()
        WHERE id = '9c8efa85-6b00-4f95-ba48-4ca5d0bbf483'
          AND (cuisines IS NULL OR cardinality(cuisines) = 0)`);
    // Sri Durga: replace placeholder description with menu/address truth.
    await client.query(
      `UPDATE restaurants
          SET description = 'Biryani from Stonehouse Pet, Nellore.', updated_at = NOW()
        WHERE id = '98847df8-78d6-4989-b51d-b668455099c0'
          AND description = 'Hi customers'`);
    await client.query(
      "INSERT INTO data_fixes (key) VALUES ('playfix_20261231_v1')");
    console.log('[data-fix] playfix_20261231_v1 applied');
  }

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Default pricing rules (paise). Admin can edit these live via /api/admin/pricing.
function defaultPricingRows() {
  return {
    delivery_tiers: {
      tiers: [
        { up_to_km: 3, rate_paise_per_km: 1000 }, // 0-3 km: Rs 10/km
        { up_to_km: null, rate_paise_per_km: 900 } // beyond: Rs 9/km
      ]
    },
    tax_rates: { food_pct: 5, delivery_pct: 18, platform_pct: 18 },
    otw_flat_fee_paise: 500,
    // Customer delivery fee (Lokesh 2026-12-27) — same values as the
    // loadPricingConfig() and GET /api/config fallbacks.
    customer_fee: {
      slabs: [
        { up_to_km: 3, rate_paise_per_km: 1000 },
        { up_to_km: null, rate_paise_per_km: 900 }
      ],
      base_paise: 3000,
      base_km: 3,
      per_km_paise: 900,
      unknown_distance_paise: 2000,
      tiers: [
        { min_order_paise: 50100, free_km: 2 },
        { min_order_paise: 80100, free_km: 3 },
        { min_order_paise: 120100, free_km: 5 }
      ]
    },
    tip_min_paise: 1000,
    tip_max_paise: 50000,
    budget_threshold_paise: 15000,
    referral_reward_paise: 5000,
    prep_lead_minutes: 30,
    rider_payout_tiers: {
      slab1_up_to_km: 5,
      slab1_rate_paise_per_km: 800,   // 0-5 km: Rs 8/km
      slab2_up_to_km: 8,
      slab2_rate_paise_per_km: 900,   // 5-8 km: Rs 9/km on full distance
      slab3_base_km: 8,
      slab3_base_rate_paise_per_km: 800,  // 8+ km: first 8 km @ Rs 8/km
      slab3_extra_rate_paise_per_km: 1000 // + extra km @ Rs 10/km
    },
    platform_fee_paise: 700, // Rs 7
    default_commission_pct: 12,
    // Poster commission (Lokesh 2026-12-25): flat rate by that day's sales.
    // Admin-editable in Pricing; Payouts tab reads this, never hardcoded UI.
    commission_tiers: { tiers: [
      { up_to_paise: 1500000, pct: 16 },
      { up_to_paise: 3000000, pct: 14 },
      { up_to_paise: null, pct: 12 }
    ] },
    travel_minutes_per_km: 2,     // b951 ETA: prep_lead_minutes + this * distance km (flat eta_minutes retired)
    eta_assignment_minutes: 5,    // b985 engine: rider assignment + travel to kitchen (replaced by real actuals at >=5 orders)
    eta_buffer_minutes: 3,        // b985 engine: honest buffer (handover, gate, lift)
    call_to_order_phone: '',       // support / phone-order line shown in the customer app
    support_phone: '+917780181112', // Floop support line (forgot password etc.), admin-editable
    // Offer quality thresholds (Rs/km) for the rider app offer cards.
    offer_good_per_km: 15,
    offer_ok_per_km: 10,
    // Ready-order expiry (minutes). NULL = DISABLED — no expiry until the
    // owner sets a value; the threshold is the user's call, never guessed.
    ready_order_expiry_minutes: null,
    // Dish-ratings aggregate visibility for customers. false = gated (403).
    dish_ratings_customer_visible: false,
    // b952 scratch ticket (Lokesh 2026-12-18): every 10th Nellore ticket
    // scratches to a 10% coupon. max_discount_paise null = NO cap until
    // Lokesh sets one; 30 days from the scratch; single use.
    ticket_reward: { milestone: 10, percent: 10, expiry_days: 30, min_order_paise: 0, max_discount_paise: null }
  };
}

// Play-reviewer demo kitchen (2026-12-31, Lokesh: demo login for Play
// Console). Created once, idempotently, at boot: a clearly-demo
// restaurant (is_demo=true, excluded from the customer list/search/
// ordering) whose owner can log in to the Partner app and use every
// screen with sample dishes. The password is random bytes hashed at
// creation — nobody knows it, it is never logged or stored in plain
// text; Lokesh sets the real demo password himself in Admin/Studio
// (restaurant password reset) and pastes it into Play Console.
// No bank, Aadhaar or FSSAI details are attached (none are real).
const DEMO_PHONE = '6000000007';
async function seedDemoKitchen() {
  try {
    const clash = await pool.query(
      "SELECT id, role FROM users WHERE phone = $1", [DEMO_PHONE]);
    let owner = clash.rows.find((r) => r.role === 'restaurant_owner');
    if (clash.rows.length && !owner) {
      console.warn('[demo] demo phone belongs to another role — skipping demo seed');
      return;
    }
    if (!owner) {
      const hash = await bcrypt.hash(
        require('crypto').randomBytes(32).toString('hex'), 12);
      const c = await pool.query(
        `INSERT INTO users (phone, name, role, password_hash)
         VALUES ($1, 'Floop Demo Owner', 'restaurant_owner', $2)
         ON CONFLICT (phone, role) DO NOTHING RETURNING id`,
        [DEMO_PHONE, hash]);
      owner = c.rows[0] || (await pool.query(
        "SELECT id FROM users WHERE phone = $1 AND role = 'restaurant_owner'",
        [DEMO_PHONE])).rows[0];
      if (!owner) return;
    }
    let rest = (await pool.query(
      'SELECT id FROM restaurants WHERE owner_id = $1', [owner.id])).rows[0];
    if (!rest) {
      const r = await pool.query(
        `INSERT INTO restaurants
           (owner_id, name, description, address, lat, lng, phone, status,
            is_open, is_demo, verified, cuisines,
            opens_at, closes_at, opens_at_we, closes_at_we)
         VALUES ($1, 'Floop Demo Kitchen',
                 'Demo kitchen for app review. Not a real restaurant — customer orders are not accepted.',
                 'Demo Kitchen, Nellore, Andhra Pradesh 524001',
                 14.4426, 79.9865, $2, 'approved',
                 true, true, false, ARRAY['South Indian', 'Biryani'],
                 '09:00', '22:00', '09:00', '22:00')
         RETURNING id`,
        [owner.id, DEMO_PHONE]);
      rest = r.rows[0];
      console.log('[demo] Floop Demo Kitchen created (password must be set in Admin/Studio)');
    }
    const items = await pool.query(
      'SELECT COUNT(*)::int AS n FROM menu_items WHERE restaurant_id = $1', [rest.id]);
    if (!items.rows[0].n) {
      const cats = {};
      for (const [name, sort] of [['Demo Starters', 0], ['Demo Mains', 1]]) {
        const c = await pool.query(
          'INSERT INTO categories (restaurant_id, name, sort_order) VALUES ($1, $2, $3) RETURNING id',
          [rest.id, name, sort]);
        cats[name] = c.rows[0].id;
      }
      const dishes = [
        ['Demo Idli (2 pc)', 'Sample dish for app review.', 6000, true, 'Demo Starters', 10],
        ['Demo Masala Dosa', 'Sample dish for app review.', 9000, true, 'Demo Starters', 15],
        ['Demo Paneer Butter Masala', 'Sample dish for app review.', 18000, true, 'Demo Mains', 20],
        ['Demo Chicken Biryani', 'Sample dish for app review.', 22000, false, 'Demo Mains', 25],
      ];
      for (let i = 0; i < dishes.length; i++) {
        const d = dishes[i];
        await pool.query(
          `INSERT INTO menu_items
             (restaurant_id, category_id, name, description, price_paise, veg,
              available, prep_minutes, sort_order, meal_slot)
           VALUES ($1, $2, $3, $4, $5, $6, true, $7, $8, '{all}')`,
          [rest.id, cats[d[4]], d[0], d[1], d[2], d[3], d[5], i]);
      }
      console.log('[demo] sample menu seeded');
    }
  } catch (e) {
    // Demo seeding must never block boot.
    console.warn('[demo] seed skipped:', e.message);
  }
}



async function seed() {
  const adminPhone = process.env.ADMIN_PHONE;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminPhone && adminPassword) {
    const hash = await bcrypt.hash(adminPassword, 10);
    await pool.query(
      `INSERT INTO users (phone, name, role, password_hash)
       VALUES ($1, 'Admin', 'admin', $2)
       ON CONFLICT (phone, role) DO UPDATE
         SET password_hash = EXCLUDED.password_hash`,
      [adminPhone, hash]
    );
  } else {
    console.log('ADMIN_PHONE/ADMIN_PASSWORD not set — skipping admin seed');
  }

  const rows = defaultPricingRows();
  const entries = Object.entries(rows);
  // One bulk seed insert (was one INSERT per key at every boot — N+1).
  await pool.query(
    `INSERT INTO pricing_config (key, value)
     SELECT k, v::jsonb FROM unnest($1::text[], $2::text[]) AS t(k, v)
     ON CONFLICT (key) DO NOTHING`,
    [entries.map((e) => e[0]), entries.map((e) => JSON.stringify(e[1]))]
  );

  // One-time customer delivery-charge update (Lokesh 2026-12-27): first 3
  // chargeable km Rs10/km, then Rs9/km; free tiers 501/2km, 801/3km,
  // 1201/5km. Marker-guarded so later admin pricing edits are preserved.
  const cfMarker = await pool.query("SELECT 1 FROM pricing_config WHERE key = 'customer_fee_20261227_applied'");
  if (!cfMarker.rows.length) {
    await pool.query(
      `INSERT INTO pricing_config (key, value) VALUES ('customer_fee', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(defaultPricingRows().customer_fee)]
    );
    await pool.query(
      `INSERT INTO pricing_config (key, value) VALUES ('delivery_tiers', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify(defaultPricingRows().delivery_tiers)]
    );
    await pool.query(
      "INSERT INTO pricing_config (key, value) VALUES ('customer_fee_20261227_applied', 'true'::jsonb) ON CONFLICT (key) DO NOTHING"
    );
  }

  // Retire the promise-time delivery zones (feature removed); keep nothing reading them.
  await pool.query('DROP TABLE IF EXISTS zones');
  // Rename promise_minutes -> eta_minutes, but never violate the unique key if
  // eta_minutes was already seeded above: drop the stale row instead.
  await pool.query(`DELETE FROM pricing_config WHERE key = 'promise_minutes'
    AND EXISTS (SELECT 1 FROM pricing_config WHERE key = 'eta_minutes')`);
  await pool.query(`UPDATE pricing_config SET key = 'eta_minutes' WHERE key = 'promise_minutes'`);

  await seedDemoKitchen();
}

module.exports = { pool, query, initDb };

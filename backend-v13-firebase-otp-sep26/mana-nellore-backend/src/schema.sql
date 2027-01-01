-- Mana Nellore backend schema.
-- Auto-run on boot from src/db.js. All money is stored in paise (integers).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Users across all four apps. One phone number gets a SEPARATE profile per
-- role (portal) — a customer profile and a rider profile on the same phone
-- are two different users rows.
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text,
  email text,
  name text,
  role text NOT NULL CHECK (role IN ('customer','restaurant_owner','rider','admin')),
  password_hash text,
  lat double precision,
  lng double precision,
  dob date,
  is_student boolean NOT NULL DEFAULT false,
  referral_code text UNIQUE,
  referred_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (phone, role)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS lat double precision;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lng double precision;
ALTER TABLE users ADD COLUMN IF NOT EXISTS veg_only boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS healthy_default boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_blocked boolean NOT NULL DEFAULT false;
-- Google sign-in (2026-11-18): Google users have an email and NO phone.
-- phone is nullable (NULLs are distinct under UNIQUE (phone, role)); email is
-- unique per role so find-or-create by email cannot duplicate a profile.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE users ALTER COLUMN phone DROP NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_role_key ON users (email, role);

-- OTP login codes (hashed, single-use, expiring)
CREATE TABLE IF NOT EXISTS otp_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_codes(phone);

CREATE TABLE IF NOT EXISTS restaurants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  name text NOT NULL,
  description text,
  address text,
  lat double precision,
  lng double precision,
  phone text,
  image_url text,
  fssai text,
  aadhar text,
  aadhar_last4 text,
  aadhar_verified boolean NOT NULL DEFAULT false,
  account_holder_name text,
  bank_account text,
  bank_account_last4 text,
  ifsc text,
  upi_id text,
  cancelled_cheque_photo text,
  bank_verified boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','suspended','rejected')),
  is_open boolean NOT NULL DEFAULT true,
  is_coming_soon boolean NOT NULL DEFAULT false,
  opens_at time,
  closes_at time,
  opens_at_we time,
  closes_at_we time,
  commission_pct numeric NOT NULL DEFAULT 12,
  rating_avg numeric NOT NULL DEFAULT 0,
  verified boolean NOT NULL DEFAULT false,
  chef_name text,
  chef_photo text,
  chef_story text,
  gstin text,
  birthday_dessert boolean NOT NULL DEFAULT false,
  cuisines text[] NOT NULL DEFAULT '{}',
  is_pure_veg boolean NOT NULL DEFAULT false,
  late_cancels int NOT NULL DEFAULT 0,
  scheduling_suspended boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS banner_promotions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  title text NOT NULL,
  image_url text,
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name text NOT NULL,
  sort_order int NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  category_id uuid REFERENCES categories(id) ON DELETE SET NULL,
  name text NOT NULL,
  description text,
  image_url text,
  price_paise int NOT NULL CHECK (price_paise >= 0),
  veg boolean NOT NULL DEFAULT false,
  available boolean NOT NULL DEFAULT true,
  prep_minutes int NOT NULL DEFAULT 20,
  sort_order int NOT NULL DEFAULT 0,
  meal_slot text[] NOT NULL DEFAULT '{all}'
    CHECK (meal_slot <@ ARRAY['all','breakfast','lunch','dinner']),
  is_combo boolean NOT NULL DEFAULT false,
  allergens jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_menu_restaurant ON menu_items(restaurant_id);

CREATE TABLE IF NOT EXISTS addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text,
  line1 text,
  line2 text,
  city text NOT NULL DEFAULT 'Nellore',
  lat double precision,
  lng double precision,
  is_default boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_addresses_user ON addresses(user_id);

CREATE TABLE IF NOT EXISTS riders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vehicle_type text,
  vehicle_number text,
  licence_no text,
  aadhaar_no text,
  aadhaar_last4 text,
  aadhaar_verified boolean NOT NULL DEFAULT false,
  aadhaar_photo text,
  profile_photo text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','suspended','rejected')),
  online boolean NOT NULL DEFAULT false,
  lat double precision,
  lng double precision,
  rating_avg numeric NOT NULL DEFAULT 0,
  cancelled_deliveries int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id),
  rider_id uuid REFERENCES riders(id) ON DELETE SET NULL,
  address_id uuid REFERENCES addresses(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'placed'
    CHECK (status IN ('placed','accepted','rejected','preparing','ready',
                      'picked_up','on_way','delivered','cancelled')),
  subtotal_paise int NOT NULL,
  discount_paise int NOT NULL DEFAULT 0,
  delivery_fee_paise int NOT NULL DEFAULT 0,
  platform_fee_paise int NOT NULL DEFAULT 0,
  tax_paise int NOT NULL DEFAULT 0,
  commission_paise int NOT NULL DEFAULT 0,
  total_paise int NOT NULL,
  payment_method text,
  payment_status text NOT NULL DEFAULT 'pending'
    CHECK (payment_status IN ('pending','paid','failed','refunded','collected','refund_pending','void')),
  delivery_otp_hash text,
  delivery_lat double precision,
  delivery_lng double precision,
  delivery_label text,
  order_number text UNIQUE,
  cancel_reason text,
  timeline jsonb NOT NULL DEFAULT '[]',
  placed_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  eta_at timestamptz,
  packed_at timestamptz,
  pickup_photo text,
  delivery_photo text,
  share_token text UNIQUE,
  order_type text NOT NULL DEFAULT 'delivery'
    CHECK (order_type IN ('delivery','dinein','pickup')),
  table_id uuid,
  delivery_note text,
  no_cutlery boolean NOT NULL DEFAULT false,
  tip_paise int NOT NULL DEFAULT 0,
  recipient_name text,
  recipient_phone text,
  -- Customer snapshot (2026-11-27): frozen at placement; account deletion
  -- anonymizes the live columns but never touches these three.
  customer_name text,
  customer_phone text,
  customer_address text,
  -- Proximity dispatch (nearest-rider offer cascade)
  offered_to_rider_id uuid REFERENCES riders(id) ON DELETE SET NULL,
  offer_expires_at timestamptz,
  offer_history uuid[] NOT NULL DEFAULT '{}',
  dispatch_attempted_at timestamptz,
  group_code text
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id);
CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_offer_sweep ON orders (offer_expires_at) WHERE rider_id IS NULL AND status = 'ready' AND offered_to_rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_dispatch_pending ON orders (dispatch_attempted_at) WHERE rider_id IS NULL AND status = 'ready' AND offered_to_rider_id IS NULL;

CREATE TABLE IF NOT EXISTS order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  menu_item_id uuid REFERENCES menu_items(id) ON DELETE SET NULL,
  name_snapshot text NOT NULL,
  unit_price_paise int NOT NULL,
  qty int NOT NULL CHECK (qty > 0),
  instructions text,
  person_name text,
  customizations jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS rider_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  order_id uuid UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  amount_paise int NOT NULL,
  distance_km numeric,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','paid')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  period_start date NOT NULL,
  period_end date NOT NULL,
  gross_paise int NOT NULL,
  commission_paise int NOT NULL,
  refunds_paise int NOT NULL DEFAULT 0,
  net_paise int NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','paid')),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coupons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text UNIQUE NOT NULL,
  discount_type text NOT NULL CHECK (discount_type IN ('flat','percent')),
  value int NOT NULL,
  min_order_paise int NOT NULL DEFAULT 0,
  max_discount_paise int,
  valid_from timestamptz,
  valid_to timestamptz,
  active boolean NOT NULL DEFAULT true,
  requires_student boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Customer memory: favorites + coupon issuances survive phone changes/reinstalls.
CREATE TABLE IF NOT EXISTS favorites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('restaurant','dish')),
  entity_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, entity_type, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_favorites_customer ON favorites(customer_id);

CREATE TABLE IF NOT EXISTS coupon_issuances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  coupon_code text NOT NULL,
  source text,
  issued_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, coupon_code)
);
CREATE INDEX IF NOT EXISTS idx_coupon_issuances_user ON coupon_issuances(user_id);

-- b952 Nellore ticket scratch reward (see lib/ticket-rewards.js).
CREATE TABLE IF NOT EXISTS ticket_rewards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  milestone int NOT NULL,
  coupon_code text NOT NULL UNIQUE,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  revealed_at timestamptz,
  redeemed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, milestone)
);
CREATE INDEX IF NOT EXISTS idx_ticket_rewards_user ON ticket_rewards(user_id);

CREATE TABLE IF NOT EXISTS support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  category text,
  subject text,
  message text,
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','in_progress','resolved','closed')),
  resolution_note text,
  photo_url text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tickets_user ON support_tickets(user_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON support_tickets(status);

CREATE TABLE IF NOT EXISTS ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rater_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ratee_type text NOT NULL CHECK (ratee_type IN ('restaurant','rider')),
  ratee_id uuid NOT NULL,
  food_rating int CHECK (food_rating BETWEEN 1 AND 5),
  delivery_rating int CHECK (delivery_rating BETWEEN 1 AND 5),
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Single source of truth for all pricing rules; admin edits apply instantly.
CREATE TABLE IF NOT EXISTS pricing_config (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);

-- Rider quests/incentives configured by admin
CREATE TABLE IF NOT EXISTS quests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  target_deliveries int NOT NULL CHECK (target_deliveries > 0),
  bonus_paise int NOT NULL CHECK (bonus_paise >= 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Quest bonuses awarded to riders (one per rider per quest).
-- quest_id is SET NULL (not CASCADE) on quest delete so earned bonuses survive.
CREATE TABLE IF NOT EXISTS rider_bonuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  quest_id uuid REFERENCES quests(id) ON DELETE SET NULL,
  amount_paise int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (rider_id, quest_id)
);
CREATE INDEX IF NOT EXISTS idx_bonuses_rider ON rider_bonuses(rider_id);

-- Dish ratings: customers rate individual dishes from delivered orders.
-- One rating per dish per order (a customer can rate the same dish again in a different order).
CREATE TABLE IF NOT EXISTS dish_ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dish_id uuid NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rating int NOT NULL CHECK (rating BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dish_id, customer_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_dish_ratings_dish ON dish_ratings(dish_id);
CREATE INDEX IF NOT EXISTS idx_dish_ratings_order ON dish_ratings(order_id);

-- Rider declined offers (prevents re-offering declined orders)
CREATE TABLE IF NOT EXISTS rider_declines (
  rider_id uuid NOT NULL,
  order_id uuid NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (rider_id, order_id)
);
CREATE INDEX IF NOT EXISTS idx_rider_declines_order ON rider_declines(order_id, rider_id);

-- Customer food-photo reviews
ALTER TABLE ratings ADD COLUMN IF NOT EXISTS photo_url text;

-- Restaurant onboarding applications (in-app apply -> admin approval -> activation)
CREATE TABLE IF NOT EXISTS restaurant_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_name text NOT NULL,
  owner_name text NOT NULL,
  phone text NOT NULL,
  address text,
  lat double precision,
  lng double precision,
  fssai text,
  photo_url text NOT NULL,
  aadhar text,
  aadhar_last4 text,
  aadhar_verified boolean NOT NULL DEFAULT false,
  account_holder_name text,
  bank_account text,
  bank_account_last4 text,
  ifsc text,
  upi_id text,
  cancelled_cheque_photo text,
  bank_verified boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected')),
  admin_note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_applications_status ON restaurant_applications(status);

-- "Call me back" support requests
CREATE TABLE IF NOT EXISTS callback_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  phone text,
  order_id uuid REFERENCES orders(id) ON DELETE SET NULL,
  reason text,
  status text NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','done')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_callbacks_status ON callback_requests(status);

-- "Notify me when open" alerts
CREATE TABLE IF NOT EXISTS restaurant_open_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, restaurant_id)
);

-- Curated collections (Taste of Nellore, festival specials, ...)
CREATE TABLE IF NOT EXISTS collections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text,
  image_url text,
  active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS collection_restaurants (
  collection_id uuid NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  PRIMARY KEY (collection_id, restaurant_id)
);

-- Dine-in tables (QR ordering)
CREATE TABLE IF NOT EXISTS tables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  label text NOT NULL,
  qr_token text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_tables_restaurant ON tables(restaurant_id);
-- NOTE: the orders.table_id foreign key is added in migrate() (db.js), AFTER
-- the table_id column itself is added — it cannot live here because on an
-- existing database the column does not exist yet when the schema runs.

-- Rider COD cash ledger (cash collected at the door, pending settlement)
CREATE TABLE IF NOT EXISTS rider_cod_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  order_id uuid UNIQUE NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  amount_paise int NOT NULL,
  settled boolean NOT NULL DEFAULT false,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_cod_rider ON rider_cod_ledger(rider_id);

-- Student discount applications (college ID -> admin approval -> is_student)
CREATE TABLE IF NOT EXISTS student_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id_photo text NOT NULL,
  college text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurant_photos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  photo_url text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_restaurant_photos_rest ON restaurant_photos(restaurant_id);

-- Performance indexes (hot query paths)
CREATE INDEX IF NOT EXISTS idx_orders_placed_at ON orders(placed_at);
CREATE INDEX IF NOT EXISTS idx_ratings_ratee ON ratings(ratee_type, ratee_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);

-- Push device tokens (FCM). Registered by apps via POST /api/push/token;
-- sending reads them in src/lib/fcm.js. Unique on token so a device
-- re-registering updates its row instead of duplicating it.
CREATE TABLE IF NOT EXISTS push_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  token text NOT NULL UNIQUE,
  platform text NOT NULL CHECK (platform IN ('android','ios','web')),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_tokens_user ON push_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_categories_restaurant ON categories(restaurant_id);
-- Dish customizations (option groups configured per dish by the restaurant;
-- price_paise on an option is a delta over the dish base price). These were
-- live-only tables; declaring them here lets a fresh DB boot + reproduce prod.
CREATE TABLE IF NOT EXISTS customization_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  menu_item_id uuid NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  name text NOT NULL,
  required boolean NOT NULL DEFAULT false,
  max_select int NOT NULL DEFAULT 1,
  sort int NOT NULL DEFAULT 0,
  subtitle text
);
CREATE TABLE IF NOT EXISTS customization_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id uuid NOT NULL REFERENCES customization_groups(id) ON DELETE CASCADE,
  name text NOT NULL,
  price_paise int NOT NULL DEFAULT 0,
  sort int NOT NULL DEFAULT 0,
  description text,
  serves text,
  badge text
);
-- Exact-design presentation text on pre-existing tables (idempotent;
-- db.js migrate() runs the same guards at boot).
ALTER TABLE customization_groups ADD COLUMN IF NOT EXISTS subtitle text;
ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS serves text;
ALTER TABLE customization_options ADD COLUMN IF NOT EXISTS badge text;
CREATE INDEX IF NOT EXISTS idx_cust_groups_item ON customization_groups(menu_item_id);
CREATE INDEX IF NOT EXISTS idx_cust_opts_group ON customization_options(group_id);
CREATE INDEX IF NOT EXISTS idx_orders_trip ON orders(trip_id);

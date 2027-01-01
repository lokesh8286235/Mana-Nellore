// Dish customizations (option groups) — shared by quote/order validation,
// group orders, and the owner + admin group editors. One system, one set of
// rules: restaurant owners configure groups/options (name, required,
// max_select, per-option delta price_paise) in the Restaurant app, Studio
// mirrors it, and the server — never the client — prices a selection.
//
// Tables (legacy live tables, now also created at boot in db.js/schema.sql):
//   customization_groups  (id, menu_item_id, name, required, max_select, sort,
//                          subtitle)
//   customization_options (id, group_id, name, price_paise, sort,
//                          description, serves, badge)
// price_paise is an additive delta on the dish base price (>= 0).
// subtitle/description/serves/badge are OPTIONAL presentation text only
// (nullable, never priced, never required): the exact-design sheet renders
// them when the restaurant filled them in and hides them when null. They
// are never invented server-side.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isUuid(v) {
  return typeof v === 'string' && UUID_RE.test(v);
}

// SQL fragment for dish-list payloads (alias mi = menu_items): lets every
// ADD surface know a choice sheet is needed without fetching the full menu.
const HAS_CUSTOMIZATIONS_SQL =
  'EXISTS (SELECT 1 FROM customization_groups cg WHERE cg.menu_item_id = mi.id) AS has_customizations';

function bad(message) {
  return { status: 400, message };
}

// Stored snapshot is always an array in API payloads (old rows / null -> []).
function normalizeStoredCustomizations(value) {
  return Array.isArray(value) ? value : [];
}
function normalizeOrderItems(items) {
  for (const it of items || []) {
    it.customizations = normalizeStoredCustomizations(it.customizations);
  }
  return items;
}

// Optional presentation text: absent key -> undefined ("not sent", callers
// preserve/null it per context); explicit null or blank string -> null
// (clear); string -> trimmed, length-capped; anything else is a 400.
const GROUP_TEXT_FIELDS = [{ key: 'subtitle', max: 80, label: 'subtitle' }];
const OPTION_TEXT_FIELDS = [
  { key: 'description', max: 160, label: 'Option description' },
  { key: 'serves', max: 60, label: 'Option serves' },
  { key: 'badge', max: 30, label: 'Option badge' },
];
function normalizeOptionalText(obj, field) {
  if (!Object.prototype.hasOwnProperty.call(obj, field.key)
      || obj[field.key] === undefined) {
    return { value: undefined };
  }
  const raw = obj[field.key];
  if (raw === null) return { value: null };
  if (typeof raw !== 'string') {
    return { error: `${field.label} must be text (max ${field.max} characters)` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { value: null };
  if (trimmed.length > field.max) {
    return { error: `${field.label} is too long (max ${field.max} characters)` };
  }
  return { value: trimmed };
}

// ---- Group editor input (owner POST/PUT + admin POST/PUT share this) ----
// partial=true (PUT): absent fields stay undefined = "leave unchanged".
// Returns { error } or { value: { name, subtitle, required, max_select,
// options } } where options entries are { id|null, name, price_paise,
// description, serves, badge } (id only when the client sent one back, so
// an edit can pin identity even across a rename). Presentation fields:
// absent key stays undefined (PUT preserves the stored value on a matched
// option / group; a brand-new row stores null), explicit null/blank clears
// to null, a string is trimmed and stored. Editors should always send the
// keys they show; omitting one never wipes it.
function normalizeGroupInput(body, partial) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) return { error: 'Request body must be an object' };
  const value = {};

  if (b.name !== undefined || !partial) {
    if (typeof b.name !== 'string' || !b.name.trim()) return { error: 'name is required' };
    if (b.name.trim().length > 80) return { error: 'name is too long' };
    value.name = b.name.trim();
  }
  for (const field of GROUP_TEXT_FIELDS) {
    const r = normalizeOptionalText(b, field);
    if (r.error) return { error: r.error };
    if (r.value !== undefined) value[field.key] = r.value;
    else if (!partial) value[field.key] = null;
  }
  if (b.required !== undefined) {
    if (typeof b.required !== 'boolean') return { error: 'required must be true or false' };
    value.required = b.required;
  } else if (!partial) {
    value.required = false;
  }
  if (b.max_select !== undefined) {
    if (typeof b.max_select === 'boolean') {
      return { error: 'max_select must be an integer 1-20' };
    }
    const ms = Number(b.max_select);
    if (!Number.isInteger(ms) || ms < 1 || ms > 20) {
      return { error: 'max_select must be an integer 1-20' };
    }
    value.max_select = ms;
  } else if (!partial) {
    value.max_select = 1;
  }
  if (b.options !== undefined) {
    if (!Array.isArray(b.options) || b.options.length > 50) {
      return { error: 'options must be an array of at most 50' };
    }
    const seenNames = new Set();
    const seenIds = new Set();
    const options = [];
    for (const o of b.options) {
      if (!o || typeof o !== 'object' || Array.isArray(o)
          || typeof o.name !== 'string' || !o.name.trim()) {
        return { error: 'Every option needs a name' };
      }
      const name = o.name.trim();
      if (name.length > 80) return { error: 'Option name is too long' };
      const key = name.toLowerCase();
      if (seenNames.has(key)) return { error: `Duplicate option name "${name}"` };
      seenNames.add(key);
      if (typeof o.price_paise === 'boolean') {
        return { error: 'Option price must be 0-100000 paise' };
      }
      const price = o.price_paise === undefined || o.price_paise === null
        ? 0 : Number(o.price_paise);
      if (!Number.isInteger(price) || price < 0 || price > 100000) {
        return { error: 'Option price must be 0-100000 paise' };
      }
      let id = null;
      if (o.id !== undefined && o.id !== null && o.id !== '') {
        if (!isUuid(o.id)) return { error: 'Option id is invalid' };
        id = o.id;
        if (seenIds.has(id)) return { error: 'Duplicate option id' };
        seenIds.add(id);
      }
      const entry = { id, name, price_paise: price };
      for (const field of OPTION_TEXT_FIELDS) {
        const r = normalizeOptionalText(o, field);
        if (r.error) return { error: r.error };
        entry[field.key] = r.value; // undefined = absent (preserve on PUT match)
      }
      options.push(entry);
    }
    value.options = options;
  } else if (!partial) {
    value.options = [];
  }
  return { value };
}

// Groups (with options) for one dish, scoped to its restaurant so an owner
// or admin id from another restaurant can never read across.
async function fetchGroups(dbClient, itemId, restaurantId) {
  const groups = await dbClient.query(
    `SELECT g.* FROM customization_groups g JOIN menu_items mi ON mi.id = g.menu_item_id
     WHERE g.menu_item_id = $1 AND mi.restaurant_id = $2 ORDER BY g.sort, g.name`,
    [itemId, restaurantId]
  );
  if (groups.rows.length) {
    const opts = await dbClient.query(
      'SELECT * FROM customization_options WHERE group_id = ANY($1) ORDER BY sort, name',
      [groups.rows.map((g) => g.id)]
    );
    const byGroup = {};
    for (const o of opts.rows) (byGroup[o.group_id] = byGroup[o.group_id] || []).push(o);
    for (const g of groups.rows) g.options = byGroup[g.id] || [];
  }
  return groups.rows;
}

async function fetchGroupOptions(dbClient, groupId) {
  const opts = await dbClient.query(
    'SELECT * FROM customization_options WHERE group_id = $1 ORDER BY sort, name',
    [groupId]
  );
  return opts.rows;
}

// Create group + options. Caller owns the transaction (BEGIN/COMMIT) so a
// failure never leaves a group without its options (or the reverse).
async function createGroup(client, itemId, value) {
  const g = await client.query(
    `INSERT INTO customization_groups (menu_item_id, name, required, max_select, subtitle)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [itemId, value.name, value.required, value.max_select,
     value.subtitle !== undefined ? value.subtitle : null]
  );
  const group = g.rows[0];
  group.options = [];
  for (let i = 0; i < value.options.length; i++) {
    const o = value.options[i];
    const ins = await client.query(
      `INSERT INTO customization_options
         (group_id, name, price_paise, sort, description, serves, badge)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [group.id, o.name, o.price_paise, i,
       o.description !== undefined ? o.description : null,
       o.serves !== undefined ? o.serves : null,
       o.badge !== undefined ? o.badge : null]
    );
    group.options.push(ins.rows[0]);
  }
  return group;
}

// Edit a group in place. Option ids are PRESERVED wherever identity can be
// established — explicit id first, then a case-insensitive name match — so
// customer carts holding an option id keep working across an edit (the old
// delete+reinsert churned every id and silently orphaned carts). Only truly
// removed options are deleted; only truly new ones are inserted.
// Caller owns the transaction and has already scoped `group` to the
// restaurant. Throws { status: 400 } when a sent option id is not in the group.
async function updateGroup(client, group, value) {
  // subtitle needs the sent-flag: absent (undefined) preserves, explicit
  // null/blank clears — COALESCE alone cannot tell those apart.
  const upd = await client.query(
    `UPDATE customization_groups SET name = COALESCE($1, name),
       required = COALESCE($2, required), max_select = COALESCE($3, max_select),
       subtitle = CASE WHEN $5 THEN $6 ELSE subtitle END
     WHERE id = $4 RETURNING *`,
    [value.name !== undefined ? value.name : null,
     value.required !== undefined ? value.required : null,
     value.max_select !== undefined ? value.max_select : null,
     group.id,
     value.subtitle !== undefined,
     value.subtitle !== undefined ? value.subtitle : null]
  );
  const out = upd.rows[0];
  if (value.options !== undefined) {
    const existing = await fetchGroupOptions(client, group.id);
    const byId = new Map(existing.map((o) => [String(o.id), o]));
    const byName = new Map(existing.map((o) => [String(o.name).trim().toLowerCase(), o]));
    const claimed = new Set();
    const resolved = value.options.map((o) => {
      let match = null;
      if (o.id) {
        match = byId.get(String(o.id)) || null;
        if (!match) throw bad('An option id does not belong to this group');
      } else {
        const cand = byName.get(o.name.toLowerCase());
        if (cand && !claimed.has(String(cand.id))) match = cand;
      }
      if (match) {
        if (claimed.has(String(match.id))) throw bad('Duplicate option in group edit');
        claimed.add(String(match.id));
      }
      return { input: o, match };
    });
    for (let i = 0; i < resolved.length; i++) {
      const { input, match } = resolved[i];
      // Presentation fields: absent key on a matched option preserves the
      // stored value; explicit null/blank (normalized to null) clears it;
      // a new option stores whatever was sent, else null.
      const textVal = (key) => {
        if (input[key] !== undefined) return input[key];
        if (match && match[key] !== undefined) return match[key];
        return null;
      };
      if (match) {
        await client.query(
          `UPDATE customization_options SET name = $1, price_paise = $2, sort = $3,
             description = $5, serves = $6, badge = $7
           WHERE id = $4`,
          [input.name, input.price_paise, i, match.id,
           textVal('description'), textVal('serves'), textVal('badge')]
        );
      } else {
        await client.query(
          `INSERT INTO customization_options
             (group_id, name, price_paise, sort, description, serves, badge)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [group.id, input.name, input.price_paise, i,
           textVal('description'), textVal('serves'), textVal('badge')]
        );
      }
    }
    const removed = existing.filter((o) => !claimed.has(String(o.id))).map((o) => o.id);
    if (removed.length) {
      await client.query('DELETE FROM customization_options WHERE id = ANY($1)', [removed]);
    }
  }
  out.options = await fetchGroupOptions(client, group.id);
  return out;
}

// ---- Selection validation (quote / order / multi / group add) ----
// Strict: unknown, stale, or wrong-dish option ids are a 400 (never a
// silent drop), a missing required group is a 400, exceeding max_select is
// a 400, duplicates and malformed entries are a 400. Client-sent prices are
// ignored; deltas come from the DB. Returns { extraPaise, snapshot, names }
// where snapshot is [{ group_id, group_name, option_id, option_name,
// price_paise, description, badge }] in group/option sort order, frozen
// onto the order item (description/badge are additive presentation text,
// null when unset; older snapshots simply lack the keys).
async function resolveSelections(dbClient, menuItem, raw) {
  const dishName = menuItem.name;
  let selections = [];
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) {
      throw bad(`Customizations for "${dishName}" must be a list of options`);
    }
    selections = raw;
  }
  const seen = new Set();
  for (const c of selections) {
    if (!c || typeof c !== 'object' || Array.isArray(c) || !isUuid(c.option_id)) {
      throw bad(`An option for "${dishName}" is invalid. Please choose again.`);
    }
    if (c.group_id !== undefined && c.group_id !== null && !isUuid(c.group_id)) {
      throw bad(`An option for "${dishName}" is invalid. Please choose again.`);
    }
    if (c.qty !== undefined && c.qty !== null && Number(c.qty) !== 1) {
      throw bad(`Option quantity for "${dishName}" must be 1`);
    }
    if (seen.has(c.option_id)) {
      throw bad(`The same option was chosen twice for "${dishName}". Please choose again.`);
    }
    seen.add(c.option_id);
  }

  const groupsRes = await dbClient.query(
    'SELECT * FROM customization_groups WHERE menu_item_id = $1 ORDER BY sort, name',
    [menuItem.id]
  );
  const groups = groupsRes.rows;
  const optionById = new Map();
  if (groups.length) {
    const optsRes = await dbClient.query(
      'SELECT * FROM customization_options WHERE group_id = ANY($1) ORDER BY sort, name',
      [groups.map((g) => g.id)]
    );
    const groupById = new Map(groups.map((g) => [String(g.id), g]));
    for (const o of optsRes.rows) {
      optionById.set(String(o.id), { option: o, group: groupById.get(String(o.group_id)) });
    }
  }

  const countByGroup = new Map();
  const chosen = [];
  for (const c of selections) {
    const hit = optionById.get(String(c.option_id));
    if (!hit || !hit.group) {
      throw bad(`An option for "${dishName}" is no longer available. Please choose again.`);
    }
    if (c.group_id && String(c.group_id) !== String(hit.group.id)) {
      throw bad(`An option for "${dishName}" does not belong to that choice. Please choose again.`);
    }
    countByGroup.set(String(hit.group.id), (countByGroup.get(String(hit.group.id)) || 0) + 1);
    chosen.push(hit);
  }
  for (const g of groups) {
    const count = countByGroup.get(String(g.id)) || 0;
    const maxSelect = Number.isInteger(Number(g.max_select)) && Number(g.max_select) >= 1
      ? Number(g.max_select) : 1;
    if (count > maxSelect) {
      throw bad(`Choose at most ${maxSelect} option${maxSelect === 1 ? '' : 's'} for "${g.name}" on "${dishName}"`);
    }
    if (g.required && count === 0) {
      throw bad(`Please choose an option for "${g.name}" on "${dishName}"`);
    }
  }

  const groupOrder = new Map(groups.map((g, i) => [String(g.id), i]));
  chosen.sort((a, b) => {
    const byGroup = groupOrder.get(String(a.group.id)) - groupOrder.get(String(b.group.id));
    if (byGroup !== 0) return byGroup;
    return (Number(a.option.sort) || 0) - (Number(b.option.sort) || 0);
  });
  let extraPaise = 0;
  const snapshot = chosen.map(({ option, group }) => {
    const price = Number(option.price_paise) || 0;
    extraPaise += price;
    return {
      group_id: group.id,
      group_name: group.name,
      option_id: option.id,
      option_name: option.name,
      price_paise: price,
      description: option.description !== undefined ? option.description : null,
      badge: option.badge !== undefined ? option.badge : null,
    };
  });
  return { extraPaise, snapshot, names: snapshot.map((s) => s.option_name) };
}

module.exports = {
  UUID_RE,
  isUuid,
  HAS_CUSTOMIZATIONS_SQL,
  normalizeStoredCustomizations,
  normalizeOrderItems,
  normalizeGroupInput,
  GROUP_TEXT_FIELDS,
  OPTION_TEXT_FIELDS,
  fetchGroups,
  fetchGroupOptions,
  createGroup,
  updateGroup,
  resolveSelections,
};

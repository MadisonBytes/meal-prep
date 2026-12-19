import { AISLES, GROCERY_FILLER_WORDS, LIQUID_KEYWORDS, MEAL_SLOTS, MEASURE_UNITS, UNIT_META } from "./config.js";
import { esc, openSheet, toast } from "./utils.js";
import { getDatesInRange } from "./dates.js";
import { getPersonSlotList, hydrateRecipe } from "./models.js";
import { app, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";

/* =====================================================================
   MULTI-WEEK GROCERY LIST (RELATED GROUPS + MERGE TOGGLE + MULTI-UNIT)
   ===================================================================== */
export function batchDemandForScope() {
  const { startIso, endIso } = getActiveBatchRange();
  const scopeDates = getDatesInRange(startIso, endIso);
  const map = new Map();

  const addRecipeDemand = (recipeId, srv, pk, meta = null) => {
    if (!recipeId || !srv) return;
    const raw = app.recipes.find(x => x && x.id === recipeId);
    if (!raw) return;
    const r = hydrateRecipe(raw);
    if (!map.has(r.id)) map.set(r.id, { recipe: r, p1Srv: 0, p2Srv: 0, totalSrv: 0, p1Count: 0, p2Count: 0, containers: [] });
    const it = map.get(r.id);
    if (pk === "p1") { it.p1Srv += srv; it.p1Count++; } else { it.p2Srv += srv; it.p2Count++; }
    it.totalSrv += srv;
    if (meta) {
      it.containers.push({
        dateIso: meta.dateIso,
        slot: meta.slot,
        pk,
        portions: srv,
        isSide: Boolean(meta.isSide)
      });
    }
  };

  scopeDates.forEach(iso => {
    const dayRec = app.days?.[iso];
    if (!dayRec) return;
    MEAL_SLOTS.forEach(s => {
      ["p1", "p2"].forEach(pk => {
        getPersonSlotList(dayRec[s], pk, s).forEach(entry => {
          if (!entry?.recipeId) return;
          const srv = Math.max(0, Number(entry.portions) || 0);
          addRecipeDemand(entry.recipeId, srv, pk, { dateIso: iso, slot: s, isSide: false });
          (entry.sides || []).forEach(side => {
            if (side?.recipeId) {
              addRecipeDemand(side.recipeId, Math.max(0, Number(side.portions) || 0), pk, { dateIso: iso, slot: s, isSide: true });
            }
          });
        });
      });
    });
  });

  return Array.from(map.values()).map(item => {
    const srv = item.recipe.servings > 0 ? item.recipe.servings : 1;
    const batchMult = Math.max(1, Math.ceil((item.totalSrv / srv) - 1e-6));
    const batchTotalSrv = batchMult * srv;
    return { ...item, batchMult, batchTotalSrv };
  });
}

export function toNorm(qty, unit) {
  const q = Math.max(0, Number(qty) || 0);
  const u = MEASURE_UNITS.includes(unit) ? unit : "oz";
  const m = UNIT_META[u] || UNIT_META.oz;
  return { family: m.family, amount: q * m.toBase, unit: u };
}

function isLikelyLiquid(itemName) {
  const lower = String(itemName || "").toLowerCase();
  return LIQUID_KEYWORDS.some(k => lower.includes(k));
}

// Multi-unit conversion readout so users can buy by jug/gal/lb/oz/cups easily
export function readoutFor(family, amt, itemName = "") {
  const n = Math.max(0, Number(amt) || 0);
  if (family === "weight_us") {
    const lb = n / 16;
    const g = n * 28.3495;
    const metricPart = g >= 1000 ? `${Number((g / 1000).toFixed(2))} kg` : `${Math.round(g)} g`;
    const parts = [`${Number(n.toFixed(1))} oz`];
    if (lb >= 0.5) parts.push(`${Number(lb.toFixed(2))} lb`);
    parts.push(metricPart);
    if (isLikelyLiquid(itemName)) {
      const cups = n / 8;
      const gal = cups / 16;
      parts.push(`${Number(cups.toFixed(1))} cups`);
      if (gal >= 0.25) parts.push(`${Number(gal.toFixed(2))} gal`);
    }
    return parts.join(" • ");
  }
  if (family === "weight_metric") {
    const oz = n / 28.3495;
    const lb = oz / 16;
    const parts = [n >= 1000 ? `${Number((n / 1000).toFixed(2))} kg` : `${Math.round(n)} g`, `${Number(oz.toFixed(1))} oz`];
    if (lb >= 0.5) parts.push(`${Number(lb.toFixed(2))} lb`);
    if (isLikelyLiquid(itemName)) {
      const cups = n / 236.588;
      const gal = n / 3785.41;
      parts.push(`${Number(cups.toFixed(1))} cups`);
      if (gal >= 0.25) parts.push(`${Number(gal.toFixed(2))} gal`);
    }
    return parts.join(" • ");
  }
  if (family === "vol_us") {
    // base is tbsp
    const flOz = n * 0.5;
    const cups = n / 16;
    const gal = n / 256;
    const ml = n * 14.7868;
    const parts = [];
    if (gal >= 0.25) parts.push(`${Number(gal.toFixed(2))} gal`);
    if (cups >= 0.25) parts.push(`${Number(cups.toFixed(2))} cups`);
    if (flOz >= 1) parts.push(`${Number(flOz.toFixed(1))} fl oz`);
    if (cups < 0.25) parts.push(`${Number(n.toFixed(1))} tbsp`);
    parts.push(ml >= 1000 ? `${Number((ml / 1000).toFixed(2))} L` : `${Math.round(ml)} ml`);
    return parts.join(" • ");
  }
  if (family === "vol_metric") {
    const cups = n / 236.588;
    const flOz = n / 29.5735;
    const gal = n / 3785.41;
    const parts = [n >= 1000 ? `${Number((n / 1000).toFixed(2))} L` : `${Math.round(n)} ml`];
    if (gal >= 0.25) parts.push(`${Number(gal.toFixed(2))} gal`);
    parts.push(`${Number(cups.toFixed(2))} cups`);
    parts.push(`${Number(flOz.toFixed(1))} fl oz`);
    return parts.join(" • ");
  }
  return `${Number(n.toFixed(2))} ${family === "count_srv" ? "servings" : "pcs"}`;
}

function cleanIngredientBaseName(rawName) {
  let s = String(rawName || "").toLowerCase().trim();
  s = s.replace(/\([^)]*\)/g, " "); // strip trailing parenthetical notes like "(dry)"
  s = s.replace(/[^a-z0-9%\s-]/g, " ").replace(/\s+/g, " ").trim();
  if (s.endsWith("ies") && s.length > 4) s = s.slice(0, -3) + "y";
  else if (s.endsWith("es") && s.length > 4 && !s.endsWith("cheese")) s = s.slice(0, -2);
  else if (s.endsWith("s") && s.length > 3 && !s.endsWith("ss")) s = s.slice(0, -1);
  return s || "ingredient";
}

function getSharedKeyword(rawName) {
  const cleaned = cleanIngredientBaseName(rawName);
  const tokens = cleaned.split(/\s+/).filter(t => t.length > 1 && !GROCERY_FILLER_WORDS.has(t));
  if (!tokens.length) return cleaned;
  // Prefer the core noun (last non-filler token, e.g. "whole milk" -> "milk", "black beans" -> "bean")
  return tokens[tokens.length - 1];
}

function capitalizeWords(s) {
  return String(s || "").replace(/\b\w/g, c => c.toUpperCase());
}

function getScopedMap(rootObj, scopeKey) {
  if (!rootObj[scopeKey] || typeof rootObj[scopeKey] !== "object") rootObj[scopeKey] = {};
  return rootObj[scopeKey];
}

function computeGroceryItems() {
  const scopeKey = getActiveBatchRange().key;
  const scopeOnHand = getScopedMap(app.onHandByScope, scopeKey);
  const batches = batchDemandForScope();

  // Step 1: Merge exact cleaned ingredient names across recipes (even if units differ!)
  const itemMap = new Map();
  batches.forEach(({ recipe, batchMult }) => {
    const mult = batchMult;
    (recipe.ingredients || []).forEach(ing => {
      if (!ing) return;
      const displayName = String(ing.name || "").trim() || "Ingredient";
      const baseKey = cleanIngredientBaseName(displayName);
      const aisle = AISLES.includes(ing.aisle) ? ing.aisle : "Pantry & Grains";
      const norm = toNorm((Number(ing.qty) || 0) * mult, ing.unit);

      if (!itemMap.has(baseKey)) {
        itemMap.set(baseKey, {
          id: `gitem_${baseKey}`,
          baseKey,
          name: displayName,
          aisleCounts: {},
          amountsByFamily: {}, // family -> baseAmount
          primaryUnitByFamily: {},
          recipeBreakdown: []
        });
      }
      const rec = itemMap.get(baseKey);
      if (displayName.length < rec.name.length) rec.name = displayName;
      rec.aisleCounts[aisle] = (rec.aisleCounts[aisle] || 0) + 1;

      // If liquid appears in both weight and volume, convert weight_us/weight_metric into volume (1g ~ 1ml)
      let fam = norm.family;
      let amt = norm.amount;
      let u = norm.unit;
      if (isLikelyLiquid(displayName) && (fam === "weight_us" || fam === "weight_metric")) {
        const grams = fam === "weight_us" ? amt * 28.3495 : amt;
        fam = "vol_us";
        amt = grams / 14.7868; // tbsp
        u = "fl oz";
      }

      rec.amountsByFamily[fam] = (rec.amountsByFamily[fam] || 0) + amt;
      if (!rec.primaryUnitByFamily[fam]) rec.primaryUnitByFamily[fam] = u;
      rec.recipeBreakdown.push(`${recipe.name}: ${Number(((Number(ing.qty) || 0) * mult).toFixed(2))} ${ing.unit}`);
    });
  });

  const items = Array.from(itemMap.values()).map(it => {
    const topAisle = Object.entries(it.aisleCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || "Pantry & Grains";
    const families = Object.keys(it.amountsByFamily);
    const primaryFam = families[0] || "weight_us";
    const primaryUnit = it.primaryUnitByFamily[primaryFam] || "oz";

    const oh = scopeOnHand[it.id] || { qty: 0, unit: primaryUnit };
    const ohUnit = MEASURE_UNITS.includes(oh.unit) ? oh.unit : primaryUnit;
    const ohNorm = toNorm(Number(oh.qty) || 0, ohUnit);

    let totalBuyBase = 0;
    const labels = families.map(fam => {
      let needed = it.amountsByFamily[fam];
      if (ohNorm.family === fam) {
        needed = Math.max(0, needed - ohNorm.amount);
      }
      totalBuyBase += needed;
      return readoutFor(fam, needed, it.name);
    });

    return {
      ...it,
      aisle: topAisle,
      families,
      primaryFamily: primaryFam,
      primaryUnit,
      onHandQty: Math.max(0, Number(oh.qty) || 0),
      onHandUnit: ohUnit,
      buyBase: totalBuyBase,
      buyLabel: labels.join("  +  ")
    };
  });

  return items;
}

function buildGroupedGroceryByAisle(items) {
  const customGroups = app.groceryPrefs?.customGroups || {};
  const mergedGroups = app.groceryPrefs?.mergedGroups || {};
  const scopeKey = getActiveBatchRange().key;
  const scopeOnHand = getScopedMap(app.onHandByScope, scopeKey);

  // Group items by user override or shared keyword
  const groupsMap = new Map();
  items.forEach(item => {
    const overrideLabel = customGroups[item.baseKey];
    const keyword = overrideLabel || capitalizeWords(getSharedKeyword(item.name));
    const groupId = `grp_${keyword.toLowerCase()}`;
    if (!groupsMap.has(groupId)) {
      groupsMap.set(groupId, {
        groupId,
        title: keyword,
        aisleCounts: {},
        items: []
      });
    }
    const g = groupsMap.get(groupId);
    g.aisleCounts[item.aisle] = (g.aisleCounts[item.aisle] || 0) + 1;
    g.items.push(item);
  });

  const byAisle = {};
  AISLES.forEach(a => { byAisle[a] = []; });

  groupsMap.forEach(g => {
    // Assign the entire group to the aisle most of its items use
    const topAisle = Object.entries(g.aisleCounts).sort((a, b) => b[1] - a[1])[0]?.[0] || "Pantry & Grains";
    g.aisle = topAisle;

    // Sort items inside group: exact match with group title first, then alphabetical
    g.items.sort((a, b) => {
      const aExact = cleanIngredientBaseName(a.name) === cleanIngredientBaseName(g.title) ? 0 : 1;
      const bExact = cleanIngredientBaseName(b.name) === cleanIngredientBaseName(g.title) ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      return a.name.localeCompare(b.name);
    });

    g.isMulti = g.items.length > 1;
    g.isMerged = g.isMulti && Boolean(mergedGroups[g.groupId]);

    if (g.isMerged) {
      const mergedAmountsByFam = {};
      let primaryFam = g.items[0].primaryFamily;
      let primaryUnit = g.items[0].primaryUnit;
      g.items.forEach(it => {
        Object.entries(it.amountsByFamily).forEach(([fam, amt]) => {
          mergedAmountsByFam[fam] = (mergedAmountsByFam[fam] || 0) + amt;
        });
      });
      const mergedKey = `gmerged_${g.groupId}`;
      const oh = scopeOnHand[mergedKey] || { qty: 0, unit: primaryUnit };
      const ohUnit = MEASURE_UNITS.includes(oh.unit) ? oh.unit : primaryUnit;
      const ohNorm = toNorm(Number(oh.qty) || 0, ohUnit);

      let mergedBuyBase = 0;
      const labels = Object.keys(mergedAmountsByFam).map(fam => {
        let needed = mergedAmountsByFam[fam];
        if (ohNorm.family === fam) needed = Math.max(0, needed - ohNorm.amount);
        mergedBuyBase += needed;
        return readoutFor(fam, needed, g.title);
      });

      g.mergedRow = {
        id: mergedKey,
        name: `${g.title} (Combined)`,
        primaryFamily: primaryFam,
        onHandQty: Math.max(0, Number(oh.qty) || 0),
        onHandUnit: ohUnit,
        buyBase: mergedBuyBase,
        buyLabel: labels.join("  +  ")
      };
    }

    byAisle[topAisle].push(g);
  });

  // Sort groups alphabetically within each aisle
  AISLES.forEach(a => {
    byAisle[a].sort((a, b) => a.title.localeCompare(b.title));
  });

  return byAisle;
}

window.setGroceryViewMode = function(mode) {
  if (!app.groceryPrefs) app.groceryPrefs = { mergedGroups: {}, customGroups: {}, viewMode: "detailed" };
  app.groceryPrefs.viewMode = mode === "compact" ? "compact" : "detailed";
  persist();
  renderGrocery();
};

window.toggleGroceryGroupMerge = function(groupId) {
  if (!app.groceryPrefs) app.groceryPrefs = { mergedGroups: {}, customGroups: {} };
  app.groceryPrefs.mergedGroups[groupId] = !app.groceryPrefs.mergedGroups[groupId];
  persist();
  renderGrocery();
};

window.openGroceryGroupEditor = function(groupId) {
  const items = computeGroceryItems();
  const byAisle = buildGroupedGroceryByAisle(items);
  let targetGroup = null;
  const allGroupTitles = [];
  AISLES.forEach(a => {
    byAisle[a].forEach(g => {
      allGroupTitles.push(g.title);
      if (g.groupId === groupId) targetGroup = g;
    });
  });
  if (!targetGroup) return;

  document.getElementById("gg-modal-title").textContent = `Group: ${targetGroup.title}`;
  document.getElementById("gg-modal-body").innerHTML = `
    <p style="margin:0; font-size:13px; color:var(--text-secondary);">
      Items in this group sit together on the grocery list. You can pull an item out or move it into another group.
    </p>
    <div class="stack" style="gap:8px;">
      ${targetGroup.items.map(it => `
        <div style="background:var(--bg-grouped); border-radius:10px; padding:10px; display:flex; flex-direction:column; gap:6px;">
          <strong>${esc(it.name)}</strong>
          <div style="display:flex; flex-wrap:wrap; gap:6px; align-items:center;">
            <select class="control" style="min-height:34px; font-size:13px; flex:1;" onchange="assignItemToGroceryGroup('${esc(it.baseKey)}', this.value, '${groupId}')">
              <option value="${esc(targetGroup.title)}" selected>In group: ${esc(targetGroup.title)}</option>
              <option value="__SEPARATE__">Separate (own item)</option>
              ${allGroupTitles.filter(t => t !== targetGroup.title).sort().map(t => `<option value="${esc(t)}">Move to: ${esc(t)}</option>`).join("")}
            </select>
          </div>
        </div>
      `).join("")}
    </div>
  `;
  openSheet("grocery-group-backdrop");
};

window.assignItemToGroceryGroup = function(baseKey, targetTitle, currentGroupId) {
  if (!app.groceryPrefs) app.groceryPrefs = { mergedGroups: {}, customGroups: {} };
  if (targetTitle === "__SEPARATE__") {
    app.groceryPrefs.customGroups[baseKey] = capitalizeWords(baseKey);
  } else {
    app.groceryPrefs.customGroups[baseKey] = targetTitle;
  }
  persist();
  renderGrocery();
  openGroceryGroupEditor(currentGroupId);
};

window.toggleGroceryCheck = function(id, checked) {
  const scopeKey = getActiveBatchRange().key;
  const checks = getScopedMap(app.checkedByScope, scopeKey);
  if (checked) checks[id] = true; else delete checks[id];
  persist();
  renderGrocery();
};

window.toggleGroupCheckAll = function(groupId, itemIdsJson, checked) {
  const scopeKey = getActiveBatchRange().key;
  const checks = getScopedMap(app.checkedByScope, scopeKey);
  const ids = JSON.parse(itemIdsJson);
  ids.forEach(id => {
    if (checked) checks[id] = true; else delete checks[id];
  });
  persist();
  renderGrocery();
};

window.setOnHandQty = function(id, val, unit) {
  const scopeKey = getActiveBatchRange().key;
  const scopeOnHand = getScopedMap(app.onHandByScope, scopeKey);
  const q = Math.max(0, Number(val) || 0);
  if (q > 0) scopeOnHand[id] = { qty: q, unit }; else delete scopeOnHand[id];
  persist();
  renderGrocery();
};

window.setOnHandUnit = function(id, unit) {
  const scopeKey = getActiveBatchRange().key;
  const scopeOnHand = getScopedMap(app.onHandByScope, scopeKey);
  const cur = scopeOnHand[id];
  scopeOnHand[id] = { qty: cur?.qty || 0, unit };
  persist();
  renderGrocery();
};

window.clearOnHandQuantities = function() {
  const scopeKey = getActiveBatchRange().key;
  app.onHandByScope[scopeKey] = {};
  persist();
  renderGrocery();
  toast("Cleared pantry amounts");
};

window.resetGroceryChecks = function() {
  const scopeKey = getActiveBatchRange().key;
  app.checkedByScope[scopeKey] = {};
  persist();
  renderGrocery();
  toast("Unchecked all");
};

function renderCompactGroceryRow(row, isDone) {
  const isCovered = row.buyBase <= 0.001;
  const qtyHtml = isCovered
    ? `<span class="grocery-compact-qty covered">Covered</span>`
    : `<span class="grocery-compact-qty num">${esc(row.buyLabel)}</span>`;

  return `
    <label class="grocery-compact-row ${isDone ? "done" : ""} ${isCovered ? "is-covered" : ""}">
      <span class="grocery-compact-left">
        <input type="checkbox" ${isDone ? "checked" : ""} onchange="toggleGroceryCheck('${esc(row.id)}', this.checked)" />
        <span class="item-title">${esc(row.name)}</span>
      </span>
      ${qtyHtml}
    </label>
  `;
}

function renderSingleGroceryRow(row, isDone, indent = false) {
  const units = MEASURE_UNITS.filter(u => UNIT_META[u].family === row.primaryFamily);
  const unitOptions = units.length ? units : MEASURE_UNITS;
  const badge = row.buyBase <= 0.001
    ? `<span style="font-size:12px; font-weight:700; color:var(--p1-deep);">Covered by pantry</span>`
    : `<span style="font-size:13px; font-weight:800; color:var(--p1-deep);" class="num">Buy: ${esc(row.buyLabel)}</span>`;
  const breakdown = row.recipeBreakdown?.length
    ? `<div style="font-size:11px; color:var(--text-muted); margin-top:2px;">${esc(row.recipeBreakdown.join(" • "))}</div>`
    : "";

  return `
    <div class="grocery-row ${isDone ? "done" : ""}" style="${indent ? "padding-left:10px;" : ""}">
      <label class="grocery-check-label">
        <input type="checkbox" ${isDone ? "checked" : ""} onchange="toggleGroceryCheck('${esc(row.id)}', this.checked)" />
        <div>
          <div class="item-title" style="font-weight:700;">${esc(row.name)}</div>
          ${badge}
          ${breakdown}
        </div>
      </label>
      <div class="pantry-pill no-print">
        <span>Have</span>
        <input type="number" class="num" min="0" step="any" value="${row.onHandQty || ""}" placeholder="0" onchange="setOnHandQty('${esc(row.id)}', this.value, '${row.onHandUnit}')" />
        <select onchange="setOnHandUnit('${esc(row.id)}', this.value)">
          ${unitOptions.map(u => `<option value="${u}" ${row.onHandUnit === u ? "selected" : ""}>${u}</option>`).join("")}
        </select>
      </div>
    </div>
  `;
}

export function renderGrocery() {
  renderScopeBar("grocery-scope-bar");
  const viewMode = app.groceryPrefs?.viewMode === "compact" ? "compact" : "detailed";
  document.querySelectorAll("#grocery-view-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === viewMode);
  });

  const scopeKey = getActiveBatchRange().key;
  const checks = getScopedMap(app.checkedByScope, scopeKey);
  const items = computeGroceryItems();

  if (!items.length) {
    document.getElementById("grocery-empty").classList.remove("hidden");
    document.getElementById("grocery-content").classList.add("hidden");
    return;
  }

  document.getElementById("grocery-empty").classList.add("hidden");
  document.getElementById("grocery-content").classList.remove("hidden");

  const { startIso, endIso } = getActiveBatchRange();
  const scopeDates = getDatesInRange(startIso, endIso);
  let mealSlots = 0;
  scopeDates.forEach(iso => {
    const dayRec = app.days?.[iso] || {};
    MEAL_SLOTS.forEach(s => {
      ["p1", "p2"].forEach(pk => {
        getPersonSlotList(dayRec[s], pk, s).forEach(e => {
          if (e?.recipeId) {
            mealSlots++;
            mealSlots += (e.sides || []).filter(sd => sd?.recipeId).length;
          }
        });
      });
    });
  });

  const byAisle = buildGroupedGroceryByAisle(items);
  let totalRows = 0;
  let coveredCount = 0;

  const aislesHtml = AISLES.filter(a => byAisle[a]?.length).map(a => {
    const groups = byAisle[a];

    if (viewMode === "compact") {
      let aisleItemCount = 0;
      const rowsHtml = groups.map(g => {
        if (g.isMerged && g.mergedRow) {
          totalRows++;
          aisleItemCount++;
          if (g.mergedRow.buyBase <= 0.001) coveredCount++;
          return renderCompactGroceryRow(g.mergedRow, Boolean(checks[g.mergedRow.id]));
        }
        return g.items.map(it => {
          totalRows++;
          aisleItemCount++;
          if (it.buyBase <= 0.001) coveredCount++;
          return renderCompactGroceryRow(it, Boolean(checks[it.id]));
        }).join("");
      }).join("");

      return `
        <div class="aisle-card aisle-card-compact">
          <div class="aisle-header">
            <h4>${esc(a)}</h4>
            <span class="num" style="font-size:11.5px; color:var(--text-muted); font-weight:700;">${aisleItemCount} item${aisleItemCount === 1 ? "" : "s"}</span>
          </div>
          <div class="grocery-compact-list">
            ${rowsHtml}
          </div>
        </div>
      `;
    }

    const groupsHtml = groups.map(g => {
      if (!g.isMulti) {
        const it = g.items[0];
        totalRows++;
        if (it.buyBase <= 0.001) coveredCount++;
        return renderSingleGroceryRow(it, Boolean(checks[it.id]), false);
      }

      if (g.isMerged && g.mergedRow) {
        totalRows++;
        if (g.mergedRow.buyBase <= 0.001) coveredCount++;
        const subSummary = g.items.map(it => `${it.name} (${it.buyLabel})`).join(" • ");
        return `
          <div class="grocery-group-box">
            <div class="grocery-group-header">
              <strong style="font-size:13px; color:var(--text-primary);">${esc(g.title)} (${g.items.length} merged)</strong>
              <div style="display:flex; gap:6px;">
                <button type="button" class="btn btn-xs" onclick="toggleGroceryGroupMerge('${esc(g.groupId)}')">Expand</button>
                <button type="button" class="btn btn-xs" onclick="openGroceryGroupEditor('${esc(g.groupId)}')">Edit</button>
              </div>
            </div>
            ${renderSingleGroceryRow(g.mergedRow, Boolean(checks[g.mergedRow.id]), false)}
            <div style="font-size:11.5px; color:var(--text-muted); padding-top:6px;">Includes: ${esc(subSummary)}</div>
          </div>
        `;
      }

      // Adjacent rows under a shared group header (default)
      const itemIds = g.items.map(it => it.id);
      const allChecked = itemIds.every(id => Boolean(checks[id]));
      g.items.forEach(it => {
        totalRows++;
        if (it.buyBase <= 0.001) coveredCount++;
      });

      return `
        <div class="grocery-group-box">
          <div class="grocery-group-header">
            <label style="display:inline-flex; align-items:center; gap:8px; cursor:pointer; font-size:13px; font-weight:800; color:var(--text-secondary);">
              <input type="checkbox" style="width:17px; height:17px; accent-color:var(--accent-blue);" ${allChecked ? "checked" : ""}
                onchange="toggleGroupCheckAll('${esc(g.groupId)}', '${esc(JSON.stringify(itemIds))}', this.checked)" />
              <span>${esc(g.title)} (${g.items.length} items)</span>
            </label>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-xs btn-tint-blue" onclick="toggleGroceryGroupMerge('${esc(g.groupId)}')">Merge</button>
              <button type="button" class="btn btn-xs" onclick="openGroceryGroupEditor('${esc(g.groupId)}')">Edit</button>
            </div>
          </div>
          ${g.items.map(it => renderSingleGroceryRow(it, Boolean(checks[it.id]), true)).join("")}
        </div>
      `;
    }).join("");

    return `
      <div class="aisle-card">
        <div class="aisle-header">
          <h4>${esc(a)}</h4>
          <span class="num" style="font-size:11.5px; color:var(--text-muted); font-weight:700;">${groups.length} group(s)</span>
        </div>
        ${groupsHtml}
      </div>
    `;
  }).join("");

  document.getElementById("kpi-meals").textContent = String(mealSlots);
  document.getElementById("kpi-items").textContent = String(totalRows);
  document.getElementById("kpi-buy").textContent = `${totalRows - coveredCount} / ${coveredCount}`;
  document.getElementById("grocery-aisles").innerHTML = aislesHtml;
}

window.copyGroceryList = function() {
  const items = computeGroceryItems();
  if (!items.length) return toast("Nothing to copy", true);
  const byAisle = buildGroupedGroceryByAisle(items);
  const lines = [];
  AISLES.filter(a => byAisle[a]?.length).forEach(a => {
    lines.push(`=== ${a.toUpperCase()} ===`);
    byAisle[a].forEach(g => {
      if (g.isMerged && g.mergedRow) {
        lines.push(`- ${g.mergedRow.name}: ${g.mergedRow.buyLabel}`);
      } else {
        g.items.forEach(it => lines.push(`- ${it.name}: ${it.buyLabel}`));
      }
    });
  });
  navigator.clipboard?.writeText(lines.join("\n")).then(() => toast("Copied grocery list"));
};

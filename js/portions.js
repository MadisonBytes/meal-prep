import { GROCERY_FILLER_WORDS, MEAL_SLOTS, PREP_STAGES } from "./config.js";
import { esc, toast } from "./utils.js";
import { app, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { batchDemandForScope, readoutFor, toNorm } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, formatRecipeIngredientAmount, getPrepStageMeta, renderPortionLabelsHtml, renderStagesViewHtml, shortStageLabel } from "./stages.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE
   - View 1: Per-Recipe Breakdown (Always expanded: Name & Steps)
   - View 2: Master Gantt Chart (Smart Batching, Grouping, Drag & Sync)
   ===================================================================== */
let selectedMasterKey = null;
let filterRecipeId = null;
let lastMasterEdges = [];
let resizeSyncBound = false;

function formatShortSlashDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  if (!y || !m || !d) return String(iso || "");
  return `${m.padStart(2, "0")}/${d.padStart(2, "0")}/${y.slice(-2)}`;
}

const RECIPE_ACCENTS = [
  "#007aff", "#10b981", "#8b5cf6", "#f97316", "#ec4899", "#0d9488", "#eab308", "#ef4444"
];

function ensurePrepPrefs() {
  if (!app.prepPrefs || typeof app.prepPrefs !== "object") {
    app.prepPrefs = {
      viewMode: "per_recipe",
      groupBy: "smart",
      batchSimilar: true,
      showLines: "all",
      zoom: "fit",
      hideDone: false,
      checkedByScope: {},
      overridesByScope: {},
      checkedLabelsByScope: {},
      splitBatchesByScope: {}
    };
  }
  if (!["smart", "station", "recipe", "timeline"].includes(app.prepPrefs.groupBy)) app.prepPrefs.groupBy = "smart";
  if (typeof app.prepPrefs.batchSimilar !== "boolean") app.prepPrefs.batchSimilar = true;
  if (!["all", "selected", "off"].includes(app.prepPrefs.showLines)) app.prepPrefs.showLines = "all";
  if (!["fit", "1x", "2x"].includes(app.prepPrefs.zoom)) app.prepPrefs.zoom = "fit";
  if (typeof app.prepPrefs.hideDone !== "boolean") app.prepPrefs.hideDone = false;
  if (!app.prepPrefs.checkedByScope) app.prepPrefs.checkedByScope = {};
  if (!app.prepPrefs.overridesByScope) app.prepPrefs.overridesByScope = {};
  if (!app.prepPrefs.checkedLabelsByScope) app.prepPrefs.checkedLabelsByScope = {};
  if (!app.prepPrefs.splitBatchesByScope) app.prepPrefs.splitBatchesByScope = {};
  return app.prepPrefs;
}

function getScopeMap(rootObj, scopeKey) {
  if (!rootObj[scopeKey] || typeof rootObj[scopeKey] !== "object") rootObj[scopeKey] = {};
  return rootObj[scopeKey];
}

function getPrepViewMode() {
  return ensurePrepPrefs().viewMode === "master_gantt" ? "master_gantt" : "per_recipe";
}

window.setPrepViewMode = function(mode) {
  const prefs = ensurePrepPrefs();
  prefs.viewMode = mode === "master_gantt" ? "master_gantt" : "per_recipe";
  persist(false);
  renderPortions();
};

window.setMasterGroupBy = function(mode) {
  const prefs = ensurePrepPrefs();
  prefs.groupBy = ["smart", "station", "recipe", "timeline"].includes(mode) ? mode : "smart";
  persist(false);
  renderPortions();
};

window.toggleMasterBatchSimilar = function() {
  const prefs = ensurePrepPrefs();
  prefs.batchSimilar = !prefs.batchSimilar;
  selectedMasterKey = null;
  persist(false);
  renderPortions();
};

window.cycleMasterLinesMode = function() {
  const prefs = ensurePrepPrefs();
  const order = ["all", "selected", "off"];
  const idx = order.indexOf(prefs.showLines);
  prefs.showLines = order[(idx + 1) % order.length];
  persist(false);
  renderPortions();
};

window.setMasterZoom = function(zoom) {
  const prefs = ensurePrepPrefs();
  prefs.zoom = ["fit", "1x", "2x"].includes(zoom) ? zoom : "fit";
  persist(false);
  renderPortions();
};

window.toggleMasterHideDone = function() {
  const prefs = ensurePrepPrefs();
  prefs.hideDone = !prefs.hideDone;
  persist(false);
  renderPortions();
};

window.toggleMasterRecipeFilter = function(recipeId) {
  filterRecipeId = filterRecipeId === recipeId ? null : recipeId;
  renderPortions();
};

window.splitMasterBatch = function(batchKey) {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.splitBatchesByScope, scopeKey);
  map[batchKey] = true;
  if (selectedMasterKey === batchKey) selectedMasterKey = null;
  persist();
  renderPortions();
  toast("Split batched step into separate recipe rows");
};

window.recombineMasterBatch = function(batchKey) {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.splitBatchesByScope, scopeKey);
  delete map[batchKey];
  selectedMasterKey = batchKey;
  persist();
  renderPortions();
  toast("Combined into a shared batch step");
};

window.togglePortionLabelCheck = function(scopeKey, labelKey, recipeId = "") {
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedLabelsByScope, scopeKey);
  const nextChecked = !map[labelKey];
  if (nextChecked) map[labelKey] = true;
  else delete map[labelKey];

  if (recipeId) {
    const batches = batchDemandForScope();
    const batch = batches.find(b => b.recipe.id === recipeId);
    if (batch) {
      const labels = buildBatchPortionLabels(batch);
      const checkedStages = getScopeMap(prefs.checkedByScope, scopeKey);
      const finalKey = `${recipeId}::__portion_label__`;
      if (labels.length > 0 && labels.every(l => Boolean(map[l.labelKey]))) {
        checkedStages[finalKey] = true;
      } else if (!nextChecked) {
        delete checkedStages[finalKey];
      }
    }
  }

  persist();
  renderPortions();
};

export function renderStagesListHtml(stages, ingredients = [], mult = 1, idPrefix = "stages") {
  return renderStagesViewHtml({ idPrefix, stages, ingredients, mult, defaultView: "list", recipeUnitsOnly: true });
}

/* =====================================================================
   BUILD PER-BATCH STAGES WITH FINAL "PORTION & LABEL" STAGE
   ===================================================================== */
function buildBatchPortionLabels(batch) {
  const r = batch.recipe;
  const srv = r.servings > 0 ? r.servings : 1;
  const slotOrder = new Map(MEAL_SLOTS.map((s, i) => [s, i]));
  const sorted = [...(batch.containers || [])].sort((a, b) => {
    if (a.pk !== b.pk) return a.pk.localeCompare(b.pk);
    if (a.dateIso !== b.dateIso) return a.dateIso.localeCompare(b.dateIso);
    const sa = slotOrder.get(a.slot) ?? 99;
    const sb = slotOrder.get(b.slot) ?? 99;
    return sa - sb;
  });

  return sorted.map((c, idx) => {
    const grams = r.totalWeightGrams > 0
      ? Math.round(r.totalWeightGrams * (c.portions / srv))
      : 0;
    const oz = grams > 0 ? Number((grams / 28.3495).toFixed(1)) : 0;
    return {
      labelKey: `${r.id}__${c.dateIso}__${c.slot}__${c.pk}__${idx}`,
      person: displayPersonName(c.pk),
      pk: c.pk,
      dateIso: c.dateIso,
      dateLabel: formatShortSlashDate(c.dateIso),
      slot: c.slot,
      isSide: Boolean(c.isSide),
      portions: Number((Number(c.portions) || 0).toFixed(2)),
      weightGrams: grams,
      weightOz: oz
    };
  });
}

function buildBatchStagesWithPortionLabel(batch) {
  const r = batch.recipe;
  const baseStages = Array.isArray(r.stages) ? r.stages.map(st => ({ ...st })) : [];
  const portionLabels = buildBatchPortionLabels(batch);

  const dependedIds = new Set();
  baseStages.forEach(st => {
    (Array.isArray(st.dependsOn) ? st.dependsOn : []).forEach(d => dependedIds.add(d));
  });
  const leafIds = baseStages.filter(st => !dependedIds.has(st.id)).map(st => st.id);

  const p1n = displayPersonName("p1");
  const p2n = displayPersonName("p2");
  const splitParts = [];
  if (batch.p1Count > 0) splitParts.push(`${batch.p1Count} ${p1n}`);
  if (batch.p2Count > 0) splitParts.push(`${batch.p2Count} ${p2n}`);
  const count = portionLabels.length;

  const finalStage = {
    id: "__portion_label__",
    station: "portion_label",
    instruction: `Weigh & label ${count} container${count === 1 ? "" : "s"}${splitParts.length ? ` (${splitParts.join(", ")})` : ""}.`,
    durationMin: Math.max(3, Math.min(20, Math.ceil(count * 1.5))),
    delayMin: 0,
    dependsOn: leafIds,
    ingredientIds: [],
    portionLabels
  };

  return {
    stages: [...baseStages, finalStage],
    portionLabels
  };
}

/* =====================================================================
   VIEW 1: PER-RECIPE BREAKDOWN
   ===================================================================== */
function renderPerRecipeView(batches, scopeKey) {
  return batches.map(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);

    return `
      <div class="prep-guide-card">
        <div class="prep-card-header">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:4px;">
              <span class="cat-pill">${esc(r.category)}</span>
              <span class="cat-pill num">${mult}× batch (${Number(batchTotalSrv.toFixed(2))} srv${Math.abs(batchTotalSrv - b.totalSrv) > 0.02 ? ` • ${Number(b.totalSrv.toFixed(2))} scheduled` : ""})</span>
              <span class="cat-pill num">⏱ ${formatDurationMin(sched.totalMin)}</span>
            </div>
            <h3 style="margin:0; font-size:19px; font-weight:800;">${esc(r.name)}</h3>
          </div>
          <div class="prep-card-header-actions no-print">
            <button type="button" class="btn btn-sm btn-tint-blue" onclick="openRecipeDetail('${esc(r.id)}')">Full Details</button>
          </div>
        </div>

        <div class="prep-expanded-details">
          <div class="prep-sub-block">
            <div class="prep-sub-title">Steps</div>
            ${renderStagesViewHtml({ idPrefix: `prep_${r.id}`, stages, ingredients: r.ingredients, mult, defaultView: "list", scopeKey, recipeId: r.id, recipeUnitsOnly: true, syncGroup: "prep_guide" })}
          </div>
        </div>
      </div>
    `;
  }).join("");
}

/* =====================================================================
   SMART CROSS-RECIPE STAGE BATCHING (e.g., SHARED RICE / CHICKEN / VEG)
   ===================================================================== */
const BATCH_MODIFIER_WORDS = new Set([
  ...GROCERY_FILLER_WORDS,
  "jasmine", "basmati", "arborio", "long", "short", "medium", "grain", "instant", "quick", "minute",
  "breast", "thigh", "tenderloin", "drumstick", "wing", "fillet", "filet", "steak", "loin", "chop",
  "floret", "crown", "stalk", "rib", "clove", "head", "bunch", "wedge", "cube", "strip", "chunk",
  "penne", "rotini", "spaghetti", "fusilli", "rigatoni", "macaroni", "elbow", "farfalle", "linguine",
  "fettuccine", "orzo", "noodle", "rolled", "steel", "cut", "old", "fashioned",
  "russet", "yukon", "gold", "roma", "cherry", "grape", "english", "persian", "italian", "mexican"
]);

const SEASONING_RE = /\b(water|salt|pepper|olive oil|avocado oil|oil|butter|ghee|garlic powder|onion powder|paprika|cumin|oregano|thyme|basil|parsley|cilantro|chili powder|cayenne|cinnamon|soy sauce|tamari|vinegar|lemon juice|lime juice|honey|maple|sugar|seasoning|spice|broth|stock)\b/i;
const ASSEMBLY_RE = /\b(combine|assemble|portion|divide|pack|plate|serve|top each|fold in|toss with|layer)\b/i;

function singularizeWord(w) {
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("oes") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("es") && w.length > 4 && !w.endsWith("cheese") && !w.endsWith("rice")) return w.slice(0, -2);
  if (w.endsWith("s") && w.length > 3 && !w.endsWith("ss") && !w.endsWith("ous")) return w.slice(0, -1);
  return w;
}

function canonicalFoodKey(rawName) {
  let s = String(rawName || "").toLowerCase().trim();
  s = s.replace(/\([^)]*\)/g, " ");
  s = s.replace(/[^a-z0-9\s-]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const tokens = s.split(/\s+/).map(singularizeWord).filter(Boolean);
  const core = tokens.filter(t => t.length > 1 && !BATCH_MODIFIER_WORDS.has(t));
  if (core.length) return core[core.length - 1];
  const fallback = tokens.filter(t => t.length > 1 && !GROCERY_FILLER_WORDS.has(t));
  return fallback.length ? fallback[fallback.length - 1] : tokens[tokens.length - 1] || "";
}

function isSeasoningIngredient(ing) {
  if (!ing) return true;
  if (ing.aisle === "Sauces & Spices") return true;
  return SEASONING_RE.test(String(ing.name || ""));
}

function titleCase(s) {
  return String(s || "").replace(/\b\w/g, c => c.toUpperCase());
}

function extractStageBatchSignature(item) {
  if (!item || item.station === "portion_label") return null;
  if (item.station === "mix" && ASSEMBLY_RE.test(String(item.instruction || ""))) return null;

  const ingMap = new Map((item.ingredients || []).filter(Boolean).map(i => [i.id, i]));
  const linked = (item.ingredientIds || []).map(id => ingMap.get(id)).filter(Boolean);
  const primaries = linked.filter(ing => !isSeasoningIngredient(ing));

  let foodKey = "";
  if (primaries.length > 0) {
    const keys = [...new Set(primaries.map(i => canonicalFoodKey(i.name)).filter(Boolean))];
    if (keys.length === 1) {
      foodKey = keys[0];
    } else {
      return null; // Multi-food stage (e.g. stir-fry chicken + veggies + rice) — keep separate
    }
  } else if (linked.length === 0) {
    // Fallback: detect obvious single-staple instructions when ingredients weren't tagged
    const instr = String(item.instruction || "").toLowerCase();
    if (ASSEMBLY_RE.test(instr)) return null;
    const staples = ["rice", "quinoa", "pasta", "oat", "broccoli", "potato", "chicken", "turkey", "beef", "salmon", "egg", "bean", "lentil", "onion", "carrot", "pepper"];
    const found = staples.filter(st => new RegExp(`\\b${st}s?\\b`, "i").test(instr));
    if (found.length === 1) foodKey = found[0];
  }

  if (!foodKey) return null;
  return {
    batchKey: `batch::${item.station}::${foodKey}`,
    foodKey,
    foodLabel: titleCase(foodKey)
  };
}

function combineBatchedIngredients(constituents) {
  const byFamily = new Map();
  const perRecipeParts = [];

  constituents.forEach(c => {
    const ingMap = new Map((c.ingredients || []).filter(Boolean).map(i => [i.id, i]));
    const linked = (c.ingredientIds || []).map(id => ingMap.get(id)).filter(Boolean);
    linked.forEach(ing => {
      const scaledQty = (Number(ing.qty) || 0) * (Number(c.batchMult) || 1);
      const amtStr = formatRecipeIngredientAmount(ing, c.batchMult);
      const foodKey = canonicalFoodKey(ing.name) || ing.name.toLowerCase();
      perRecipeParts.push({
        recipeName: c.recipeName,
        recipeColor: c.recipeColor,
        ingName: ing.name,
        amtStr,
        isSeasoning: isSeasoningIngredient(ing)
      });

      if (scaledQty > 0 && !isSeasoningIngredient(ing)) {
        const norm = toNorm(scaledQty, ing.unit);
        const famKey = `${foodKey}::${norm.family}`;
        if (!byFamily.has(famKey)) {
          byFamily.set(famKey, {
            foodLabel: titleCase(foodKey),
            family: norm.family,
            amount: 0,
            sameUnit: ing.unit,
            rawQtySum: 0,
            sampleName: ing.name
          });
        }
        const entry = byFamily.get(famKey);
        entry.amount += norm.amount;
        if (entry.sameUnit === ing.unit) {
          entry.rawQtySum += scaledQty;
        } else {
          entry.sameUnit = null;
        }
      }
    });
  });

  const totals = Array.from(byFamily.values()).map(t => {
    const label = t.sameUnit
      ? `${Number(t.rawQtySum.toFixed(2))} ${t.sameUnit}`
      : readoutFor(t.family, t.amount, t.sampleName);
    return { foodLabel: t.foodLabel, totalLabel: label };
  });

  return { totals, perRecipeParts };
}

/* =====================================================================
   VIEW 2: MASTER GANTT CHART (MODEL + GROUPING + CONNECTOR SYNC)
   ===================================================================== */
function chooseMasterTickInterval(totalMin) {
  if (totalMin <= 20) return 5;
  if (totalMin <= 50) return 10;
  if (totalMin <= 90) return 15;
  if (totalMin <= 180) return 30;
  if (totalMin <= 360) return 60;
  return 120;
}

function buildMasterGanttModel(batches, scopeKey) {
  const prefs = ensurePrepPrefs();
  const checkedMap = getScopeMap(prefs.checkedByScope, scopeKey);
  const overridesMap = getScopeMap(prefs.overridesByScope, scopeKey);
  const splitMap = getScopeMap(prefs.splitBatchesByScope, scopeKey);

  const rawItems = [];
  const recipeInfoById = new Map();
  let seq = 0;

  batches.forEach((b, bIdx) => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const recipeColor = RECIPE_ACCENTS[bIdx % RECIPE_ACCENTS.length];
    recipeInfoById.set(r.id, { id: r.id, name: r.name, color: recipeColor, batchMult: mult, order: bIdx });

    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);

    sched.items.forEach(st => {
      const masterKey = `${r.id}::${st.id}`;
      const rawItem = {
        masterKey,
        recipeId: r.id,
        recipeName: r.name,
        recipeColor,
        batchMult: mult,
        ingredients: r.ingredients || [],
        stageId: st.id,
        stepNum: st.stepNum,
        station: st.station,
        meta: st.meta || getPrepStageMeta(st.station),
        instruction: st.instruction,
        ingredientIds: st.ingredientIds || [],
        portionLabels: st.portionLabels || [],
        defaultStartMin: st.startMin,
        durationMin: st.durationMin,
        rawMasterDeps: (st.dependsOn || []).map(depId => `${r.id}::${depId}`),
        defaultOrder: seq,
        checked: Boolean(checkedMap[masterKey]),
        isBatched: false
      };
      rawItem.batchSig = extractStageBatchSignature(rawItem);
      rawItems.push(rawItem);
      seq++;
    });
  });

  // Group candidate batchable stages by (station, foodKey) across distinct recipes
  const sigGroups = new Map();
  rawItems.forEach(it => {
    if (!it.batchSig) return;
    const bk = it.batchSig.batchKey;
    if (!sigGroups.has(bk)) sigGroups.set(bk, []);
    sigGroups.get(bk).push(it);
  });

  const eligibleBatchKeys = new Set();
  sigGroups.forEach((group, bk) => {
    const distinctRecipes = new Set(group.map(g => g.recipeId));
    if (distinctRecipes.size >= 2) eligibleBatchKeys.add(bk);
  });

  const origKeyToDisplayKey = new Map();
  const displayItems = [];
  const emittedBatches = new Set();
  let timeSavedByBatching = 0;

  rawItems.forEach(it => {
    const bk = it.batchSig?.batchKey;
    const canBatch = Boolean(bk && eligibleBatchKeys.has(bk));
    const shouldBatch = Boolean(canBatch && prefs.batchSimilar && !splitMap[bk]);

    if (shouldBatch) {
      origKeyToDisplayKey.set(it.masterKey, bk);
      if (emittedBatches.has(bk)) return;
      emittedBatches.add(bk);

      const group = sigGroups.get(bk);
      const sumDur = group.reduce((acc, g) => acc + g.durationMin, 0);
      const maxDur = Math.max(...group.map(g => g.durationMin));
      const isManualStation = it.station === "cut" || it.station === "mix";
      const batchedDur = isManualStation
        ? Math.max(maxDur, Math.round(maxDur + (sumDur - maxDur) * 0.45))
        : maxDur;
      timeSavedByBatching += Math.max(0, sumDur - batchedDur);

      const combined = combineBatchedIngredients(group);
      const uniqueRecipes = [];
      const seenR = new Set();
      group.forEach(g => {
        if (!seenR.has(g.recipeId)) {
          seenR.add(g.recipeId);
          uniqueRecipes.push({ id: g.recipeId, name: g.recipeName, color: g.recipeColor, batchMult: g.batchMult });
        }
      });

      const allChecked = group.every(g => g.checked);
      const someChecked = group.some(g => g.checked);
      const totalAmtPreview = combined.totals.map(t => t.totalLabel).join(" + ");

      displayItems.push({
        masterKey: bk,
        isBatched: true,
        batchKey: bk,
        batchFoodLabel: it.batchSig.foodLabel,
        constituents: group,
        constituentKeys: group.map(g => g.masterKey),
        combinedIngredients: combined,
        totalAmtPreview,
        recipeIds: uniqueRecipes.map(u => u.id),
        recipes: uniqueRecipes,
        recipeId: uniqueRecipes[0].id,
        recipeName: uniqueRecipes.map(u => u.name).join(" + "),
        recipeColor: "#007aff",
        station: it.station,
        meta: it.meta,
        instruction: `Batch ${it.meta.label.toLowerCase()} ${it.batchSig.foodLabel.toLowerCase()} for ${uniqueRecipes.length} recipes${totalAmtPreview ? ` (${totalAmtPreview})` : ""}.`,
        durationMin: batchedDur,
        defaultStartMin: Math.max(...group.map(g => g.defaultStartMin)),
        rawMasterDeps: [...new Set(group.flatMap(g => g.rawMasterDeps))],
        defaultOrder: Math.min(...group.map(g => g.defaultOrder)),
        checked: allChecked,
        partialChecked: !allChecked && someChecked,
        portionLabels: []
      });
    } else {
      origKeyToDisplayKey.set(it.masterKey, it.masterKey);
      displayItems.push({
        ...it,
        constituentKeys: [it.masterKey],
        recipeIds: [it.recipeId],
        recipes: [{ id: it.recipeId, name: it.recipeName, color: it.recipeColor, batchMult: it.batchMult }],
        partialChecked: false,
        canRecombineBatchKey: (canBatch && splitMap[bk]) ? bk : null
      });
    }
  });

  // Remap dependencies to display keys and remove self-deps
  displayItems.forEach(it => {
    const mapped = new Set();
    (it.rawMasterDeps || []).forEach(dk => {
      const target = origKeyToDisplayKey.get(dk);
      if (target && target !== it.masterKey) mapped.add(target);
    });
    it.masterDeps = Array.from(mapped);
    it.dependents = [];
  });

  const itemByKey = new Map(displayItems.map(it => [it.masterKey, it]));
  displayItems.forEach(it => {
    it.masterDeps.forEach(dk => {
      itemByKey.get(dk)?.dependents.push(it.masterKey);
    });
  });

  // Compute DAG-respecting default start times (handles batched durations cleanly)
  const resolvedAutoStart = new Map();
  const resolveAutoStart = (key, visiting = new Set()) => {
    if (resolvedAutoStart.has(key)) return resolvedAutoStart.get(key);
    if (visiting.has(key)) return itemByKey.get(key)?.defaultStartMin || 0;
    visiting.add(key);
    const node = itemByKey.get(key);
    if (!node) return 0;
    let earliest = node.defaultStartMin || 0;
    node.masterDeps.forEach(dk => {
      const dep = itemByKey.get(dk);
      if (!dep) return;
      const depStart = resolveAutoStart(dk, visiting);
      const depEnd = depStart + dep.durationMin;
      if (depEnd > earliest) earliest = depEnd;
    });
    resolvedAutoStart.set(key, earliest);
    return earliest;
  };

  displayItems.forEach(it => {
    const autoStart = resolveAutoStart(it.masterKey);
    const ov = overridesMap[it.masterKey] || {};
    const hasCustomStart = Number.isFinite(Number(ov.startMin));
    it.autoStartMin = autoStart;
    it.startMin = hasCustomStart ? Math.max(0, Math.round(Number(ov.startMin))) : autoStart;
    it.endMin = it.startMin + it.durationMin;
    it.hasCustomStart = hasCustomStart;
    it.order = Number.isFinite(Number(ov.order)) ? Number(ov.order) : it.defaultOrder;
  });

  // Detect dependency conflicts (e.g., user dragged a bar before its prerequisite ends)
  displayItems.forEach(it => {
    it.conflictDeps = it.masterDeps.filter(dk => {
      const dep = itemByKey.get(dk);
      return dep && it.startMin < dep.endMin - 0.5;
    });
    it.hasDepConflict = it.conflictDeps.length > 0;
  });

  // Filter items if user clicked a recipe pill or enabled Hide Done
  const visibleItems = displayItems.filter(it => {
    if (filterRecipeId && !it.recipeIds.includes(filterRecipeId)) return false;
    if (prefs.hideDone && it.checked) return false;
    return true;
  });

  // Build grouped sections based on prefs.groupBy
  const sections = buildMasterSections(visibleItems, batches, recipeInfoById, prefs.groupBy);

  // Assign flat row indices in rendered order
  const orderedItems = [];
  sections.forEach(sec => {
    sec.items.forEach(it => {
      it.rowIndex = orderedItems.length;
      orderedItems.push(it);
    });
  });

  const totalMin = Math.max(15, ...displayItems.map(i => i.endMin));
  const step = chooseMasterTickInterval(totalMin);
  const ticks = [0];
  for (let t = step; t < totalMin; t += step) ticks.push(t);
  if (ticks[ticks.length - 1] !== totalMin) ticks.push(totalMin);

  const doneCount = displayItems.filter(i => i.checked).length;
  const batchedCount = displayItems.filter(i => i.isBatched).length;
  const eligibleBatchCount = eligibleBatchKeys.size;
  const hasOverrides = Object.keys(overridesMap).length > 0 || Object.keys(splitMap).length > 0;

  return {
    allItems: displayItems,
    items: orderedItems,
    sections,
    itemByKey,
    totalMin,
    ticks,
    doneCount,
    totalCount: displayItems.length,
    batchedCount,
    eligibleBatchCount,
    timeSavedByBatching,
    hasOverrides
  };
}

function buildMasterSections(items, batches, recipeInfoById, groupBy) {
  if (!items.length) return [];

  if (groupBy === "timeline") {
    const sorted = [...items].sort((a, b) => (a.startMin - b.startMin) || (a.order - b.order) || (a.defaultOrder - b.defaultOrder));
    return [{ id: "all", title: "", icon: "", color: "", items: sorted, hideHeader: true }];
  }

  if (groupBy === "station") {
    const stationRank = new Map(PREP_STAGES.map((s, i) => [s.key, i]));
    const byStation = new Map();
    items.forEach(it => {
      const k = it.station || "mix";
      if (!byStation.has(k)) byStation.set(k, []);
      byStation.get(k).push(it);
    });

    return Array.from(byStation.entries())
      .sort(([ka], [kb]) => {
        const ra = ka === "portion_label" ? 999 : (stationRank.has(ka) ? stationRank.get(ka) : 500);
        const rb = kb === "portion_label" ? 999 : (stationRank.has(kb) ? stationRank.get(kb) : 500);
        return ra - rb || ka.localeCompare(kb);
      })
      .map(([stKey, list]) => {
        const meta = getPrepStageMeta(stKey);
        list.sort((a, b) => (a.startMin - b.startMin) || (a.defaultOrder - b.defaultOrder));
        return {
          id: `st_${stKey}`,
          title: meta.label,
          icon: meta.icon,
          color: meta.color,
          bg: meta.bg,
          text: meta.text,
          items: list
        };
      });
  }

  // "smart" or "recipe": shared batched tasks at top (if any), followed by each recipe
  const sections = [];
  const batchedItems = items.filter(it => it.isBatched).sort((a, b) => (a.startMin - b.startMin) || (a.defaultOrder - b.defaultOrder));
  if (batchedItems.length) {
    sections.push({
      id: "shared_batches",
      title: "Shared Batch Prep",
      subtitle: "Cook once for multiple recipes",
      icon: "⚡",
      color: "#007aff",
      isBatchSection: true,
      items: batchedItems
    });
  }

  batches.forEach(b => {
    const info = recipeInfoById.get(b.recipe.id);
    if (!info) return;
    const rItems = items
      .filter(it => !it.isBatched && it.recipeId === b.recipe.id)
      .sort((a, b2) => (a.defaultOrder - b2.defaultOrder));
    if (!rItems.length) return;
    sections.push({
      id: `rec_${info.id}`,
      title: info.name,
      subtitle: `${info.batchMult}× batch`,
      color: info.color,
      items: rItems
    });
  });

  return sections;
}

/* =====================================================================
   INTERACTIVE HANDLERS (CHECK, NUDGE, DRAG, REORDER)
   ===================================================================== */
window.toggleMasterStageCheck = function(e, masterKey) {
  if (e) e.stopPropagation();
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedByScope, scopeKey);

  if (String(masterKey).startsWith("batch::")) {
    const batches = batchDemandForScope();
    const model = buildMasterGanttModel(batches, scopeKey);
    const item = model.itemByKey.get(masterKey);
    if (item && item.constituentKeys?.length) {
      const nextDone = !item.checked;
      item.constituentKeys.forEach(ck => {
        if (nextDone) map[ck] = true;
        else delete map[ck];
      });
    }
  } else {
    if (map[masterKey]) delete map[masterKey];
    else map[masterKey] = true;
  }

  persist();
  renderPortions();
};

window.uncheckAllMasterStages = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  prefs.checkedByScope[scopeKey] = {};
  prefs.checkedLabelsByScope[scopeKey] = {};
  persist();
  renderPortions();
  toast("Unchecked all prep stages");
};

window.resetMasterStagePositions = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  prefs.overridesByScope[scopeKey] = {};
  prefs.splitBatchesByScope[scopeKey] = {};
  persist();
  renderPortions();
  toast("Reset stage positions & batches");
};

window.selectMasterStage = function(masterKey) {
  selectedMasterKey = selectedMasterKey === masterKey ? null : masterKey;
  renderPortions();
};

window.nudgeMasterStageStart = function(masterKey, deltaMin) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  const model = buildMasterGanttModel(batches, scopeKey);
  const item = model.itemByKey.get(masterKey);
  if (!item) return;

  const prefs = ensurePrepPrefs();
  const ovMap = getScopeMap(prefs.overridesByScope, scopeKey);
  const nextStart = Math.max(0, Math.round(item.startMin + deltaMin));
  ovMap[masterKey] = { ...(ovMap[masterKey] || {}), startMin: nextStart };
  persist();
  renderPortions();
};

window.setMasterStageStart = function(masterKey, val) {
  const num = Math.max(0, Math.round(Number(val) || 0));
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const ovMap = getScopeMap(prefs.overridesByScope, scopeKey);
  ovMap[masterKey] = { ...(ovMap[masterKey] || {}), startMin: num };
  persist();
  renderPortions();
};

window.resetSingleMasterStageStart = function(masterKey) {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const ovMap = getScopeMap(prefs.overridesByScope, scopeKey);
  if (ovMap[masterKey]) {
    delete ovMap[masterKey].startMin;
    if (Object.keys(ovMap[masterKey]).length === 0) delete ovMap[masterKey];
  }
  persist();
  renderPortions();
};

window.moveMasterStageRow = function(masterKey, dir) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  const model = buildMasterGanttModel(batches, scopeKey);
  const idx = model.items.findIndex(i => i.masterKey === masterKey);
  const targetIdx = idx + dir;
  if (idx < 0 || targetIdx < 0 || targetIdx >= model.items.length) return;

  const list = [...model.items];
  const [moved] = list.splice(idx, 1);
  list.splice(targetIdx, 0, moved);

  const prefs = ensurePrepPrefs();
  const ovMap = getScopeMap(prefs.overridesByScope, scopeKey);
  list.forEach((it, newOrder) => {
    ovMap[it.masterKey] = { ...(ovMap[it.masterKey] || {}), order: newOrder };
  });
  persist();
  renderPortions();
};

/* Horizontal pointer-drag on Master Gantt bars */
window.startMasterBarDrag = function(e, masterKey) {
  if (e.button && e.button !== 0) return;
  const bar = e.currentTarget;
  const track = bar?.closest?.(".mg-track");
  if (!bar || !track) return;

  const trackRect = track.getBoundingClientRect();
  if (trackRect.width <= 10) return;

  const totalMin = Math.max(15, Number(track.dataset.totalMin) || 60);
  const origStart = Math.max(0, Number(bar.dataset.startMin) || 0);
  const duration = Math.max(1, Number(bar.dataset.durationMin) || 10);
  const snapStep = totalMin > 120 ? 10 : (totalMin > 40 ? 5 : 1);

  const startX = e.clientX;
  let movedPx = 0;
  let previewStart = origStart;

  bar.classList.add("is-dragging");
  try { bar.setPointerCapture(e.pointerId); } catch (_) {}

  const onMove = (ev) => {
    const dx = ev.clientX - startX;
    movedPx = Math.max(movedPx, Math.abs(dx));
    if (movedPx < 5) return;
    const deltaMin = (dx / trackRect.width) * totalMin;
    const snapped = Math.max(0, Math.round((origStart + deltaMin) / snapStep) * snapStep);
    previewStart = snapped;
    const leftPct = Math.min(96, (previewStart / totalMin) * 100);
    bar.style.left = `${leftPct.toFixed(2)}%`;
    const tip = bar.querySelector(".mg-bar-drag-time");
    if (tip) {
      tip.textContent = `${formatDurationMin(previewStart)}–${formatDurationMin(previewStart + duration)}`;
      tip.classList.remove("hidden");
    }
    syncMasterGanttConnectors();
  };

  const onUp = (ev) => {
    bar.classList.remove("is-dragging");
    try { bar.releasePointerCapture(ev.pointerId); } catch (_) {}
    bar.removeEventListener("pointermove", onMove);
    bar.removeEventListener("pointerup", onUp);
    bar.removeEventListener("pointercancel", onUp);

    if (movedPx < 5) {
      window.selectMasterStage(masterKey);
      return;
    }

    if (previewStart !== origStart) {
      const scopeKey = getActiveBatchRange().key;
      const prefs = ensurePrepPrefs();
      const ovMap = getScopeMap(prefs.overridesByScope, scopeKey);
      ovMap[masterKey] = { ...(ovMap[masterKey] || {}), startMin: previewStart };
      persist();
    }
    renderPortions();
  };

  bar.addEventListener("pointermove", onMove);
  bar.addEventListener("pointerup", onUp);
  bar.addEventListener("pointercancel", onUp);
};

/* =====================================================================
   PIXEL-ACCURATE SVG DEPENDENCY CONNECTOR ROUTER
   ===================================================================== */
function buildConnectorPathPx(x1, y1, x2, y2, barHalfH) {
  const dir = y2 >= y1 ? 1 : -1;
  const r = 5;

  // Case 1: Comfortable horizontal gap -> clean 3-segment rounded elbow
  if (x2 >= x1 + 16) {
    const midX = x1 + Math.min(22, (x2 - x1) / 2);
    if (Math.abs(y2 - y1) < 2) {
      return `M ${x1} ${y1} L ${x2 - 2} ${y2}`;
    }
    const ry = Math.min(r, Math.abs(y2 - y1) / 2);
    return [
      `M ${x1} ${y1}`,
      `L ${midX - r} ${y1}`,
      `Q ${midX} ${y1} ${midX} ${y1 + dir * ry}`,
      `L ${midX} ${y2 - dir * ry}`,
      `Q ${midX} ${y2} ${midX + r} ${y2}`,
      `L ${x2 - 2} ${y2}`
    ].join(" ");
  }

  // Case 2: Back-to-back or overlapping -> classic Finish-to-Start S-bend along row boundary
  const exitX = x1 + 8;
  const entryX = Math.max(4, x2 - 10);
  const laneY = y1 + dir * (barHalfH + 9);
  const ry1 = Math.min(r, Math.abs(laneY - y1) / 2);
  const ry2 = Math.min(r, Math.abs(y2 - laneY) / 2);

  return [
    `M ${x1} ${y1}`,
    `L ${exitX - r} ${y1}`,
    `Q ${exitX} ${y1} ${exitX} ${y1 + dir * ry1}`,
    `L ${exitX} ${laneY - dir * ry1}`,
    `Q ${exitX} ${laneY} ${exitX - r} ${laneY}`,
    `L ${entryX + r} ${laneY}`,
    `Q ${entryX} ${laneY} ${entryX} ${laneY + dir * ry2}`,
    `L ${entryX} ${y2 - dir * ry2}`,
    `Q ${entryX} ${y2} ${entryX + r} ${y2}`,
    `L ${x2 - 2} ${y2}`
  ].join(" ");
}

function syncMasterGanttConnectors() {
  const body = document.querySelector("#portions-content .mg-rows-body");
  const svg = document.querySelector("#portions-content .mg-svg-overlay svg");
  if (!body || !svg) return;

  const prefs = ensurePrepPrefs();
  if (prefs.showLines === "off" || !lastMasterEdges.length) {
    svg.innerHTML = "";
    return;
  }

  const bodyRect = body.getBoundingClientRect();
  const w = Math.max(1, Math.round(bodyRect.width));
  const h = Math.max(1, Math.round(bodyRect.height));
  svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
  svg.setAttribute("width", String(w));
  svg.setAttribute("height", String(h));

  const barRects = new Map();
  body.querySelectorAll(".mg-bar[data-master-key]").forEach(el => {
    const r = el.getBoundingClientRect();
    barRects.set(el.dataset.masterKey, {
      left: r.left - bodyRect.left,
      right: r.right - bodyRect.left,
      top: r.top - bodyRect.top,
      bottom: r.bottom - bodyRect.top,
      midY: (r.top + r.bottom) / 2 - bodyRect.top,
      halfH: r.height / 2
    });
  });

  const hasSelection = Boolean(selectedMasterKey);
  const paths = [];

  lastMasterEdges.forEach(edge => {
    const isConnectedToSel = hasSelection && (edge.srcKey === selectedMasterKey || edge.dstKey === selectedMasterKey);
    if (prefs.showLines === "selected" && !isConnectedToSel) return;

    const src = barRects.get(edge.srcKey);
    const dst = barRects.get(edge.dstKey);
    if (!src || !dst) return;

    const x1 = src.right;
    const y1 = src.midY;
    const x2 = dst.left;
    const y2 = dst.midY;
    const d = buildConnectorPathPx(x1, y1, x2, y2, src.halfH || 15);

    const color = edge.isConflict ? "#f59e0b" : edge.color;
    let opacity = edge.bothDone ? 0.2 : 0.55;
    let strokeWidth = 1.6;
    if (hasSelection) {
      if (isConnectedToSel) {
        opacity = 0.95;
        strokeWidth = 2.2;
      } else {
        opacity = 0.12;
        strokeWidth = 1.3;
      }
    }
    const dash = edge.isConflict ? ` stroke-dasharray="4 3"` : "";
    const arrow = `M ${x2 - 6} ${y2 - 3.5} L ${x2 - 1} ${y2} L ${x2 - 6} ${y2 + 3.5} Z`;

    paths.push(`
      <g class="mg-edge-group" opacity="${opacity}">
        <path d="${d}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dash} />
        <path d="${arrow}" fill="${color}" />
      </g>
    `);
  });

  svg.innerHTML = paths.join("");
}

if (!resizeSyncBound && typeof window !== "undefined") {
  resizeSyncBound = true;
  let resizeRaf = 0;
  window.addEventListener("resize", () => {
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => syncMasterGanttConnectors());
  });
}

/* =====================================================================
   INSPECTOR CARD RENDERER (RENDERED INLINE RIGHT BELOW SELECTED ROW)
   ===================================================================== */
function renderMasterInspectorHtml(selItem, model, scopeKey, prefs) {
  const { itemByKey, items } = model;

  const depChips = (selItem.masterDeps || []).map(dk => {
    const d = itemByKey.get(dk);
    if (!d) return "";
    return `<button type="button" class="gantt-rel-chip" onclick="selectMasterStage('${esc(d.masterKey)}')">${d.meta.icon} ${esc(d.isBatched ? `Batch ${d.batchFoodLabel}` : shortStageLabel(d, d.meta))}</button>`;
  }).filter(Boolean).join("");

  const outChips = (selItem.dependents || []).map(dk => {
    const d = itemByKey.get(dk);
    if (!d) return "";
    return `<button type="button" class="gantt-rel-chip" onclick="selectMasterStage('${esc(d.masterKey)}')">${d.meta.icon} ${esc(d.isBatched ? `Batch ${d.batchFoodLabel}` : shortStageLabel(d, d.meta))}</button>`;
  }).filter(Boolean).join("");

  let bodyHtml = "";
  if (selItem.isBatched) {
    const totalsHtml = selItem.combinedIngredients?.totals?.length ? `
      <div class="mg-batch-totals">
        ${selItem.combinedIngredients.totals.map(t => `
          <span class="mg-batch-total-chip">
            <strong>Total ${esc(t.foodLabel)}:</strong>
            <span class="num">${esc(t.totalLabel)}</span>
          </span>
        `).join("")}
      </div>
    ` : "";

    const breakdownHtml = (selItem.constituents || []).map(c => {
      const ingMap = new Map((c.ingredients || []).filter(Boolean).map(i => [i.id, i]));
      const cIngs = (c.ingredientIds || []).map(id => ingMap.get(id)).filter(Boolean);
      const amtList = cIngs.map(ing => {
        const amt = formatRecipeIngredientAmount(ing, c.batchMult);
        return `${esc(ing.name)}${amt ? ` (${esc(amt)})` : ""}`;
      }).join(", ");
      return `
        <div class="mg-batch-sub-row">
          <span class="mg-recipe-dot" style="background:${c.recipeColor};"></span>
          <div style="min-width:0; flex:1;">
            <div class="mg-batch-sub-title">
              <strong>${esc(c.recipeName)}</strong>
              ${amtList ? `<span class="mg-batch-sub-amt num">• ${amtList}</span>` : ""}
            </div>
            ${c.instruction ? `<div class="mg-batch-sub-instr">${esc(c.instruction)}</div>` : ""}
          </div>
        </div>
      `;
    }).join("");

    bodyHtml = `
      ${totalsHtml}
      <div class="mg-batch-sub-list">${breakdownHtml}</div>
    `;
  } else {
    const ingMap = new Map((selItem.ingredients || []).filter(Boolean).map(i => [i.id, i]));
    const stageIngs = (selItem.ingredientIds || []).map(id => ingMap.get(id)).filter(Boolean);
    const ingChipsHtml = stageIngs.length ? `
      <div class="stage-ing-chips">
        ${stageIngs.map(ing => {
          const amt = formatRecipeIngredientAmount(ing, selItem.batchMult);
          return `<span class="stage-ing-chip"><strong>${esc(ing.name)}</strong>${amt ? ` <span class="num stage-ing-amt">${esc(amt)}</span>` : ""}</span>`;
        }).join("")}
      </div>
    ` : "";

    bodyHtml = `
      ${selItem.instruction ? `<div class="stage-step-text">${esc(selItem.instruction)}</div>` : ""}
      ${selItem.portionLabels?.length ? renderPortionLabelsHtml(selItem.portionLabels, scopeKey, selItem.recipeId) : ""}
      ${ingChipsHtml}
    `;
  }

  const headBadgesHtml = selItem.isBatched
    ? `
      <span class="mg-batch-badge">⚡ Batched (${selItem.recipes.length} recipes)</span>
      ${selItem.recipes.map(rc => `<span class="mg-recipe-badge" style="background:${rc.color}1a; color:${rc.color}; border-color:${rc.color}44;">${esc(rc.name)}</span>`).join("")}
    `
    : `<span class="mg-recipe-badge" style="background:${selItem.recipeColor}1a; color:${selItem.recipeColor}; border-color:${selItem.recipeColor}44;">${esc(selItem.recipeName)}</span>`;

  return `
    <div class="mg-inline-inspector-wrap">
      <div class="mg-inspector-card" style="border-left-color:${selItem.isBatched ? "#007aff" : selItem.recipeColor};">
        <div class="mg-inspector-head">
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0;">
            ${headBadgesHtml}
            <span class="stage-station-badge" style="background:${selItem.meta.bg}; color:${selItem.meta.text}; border-color:${selItem.meta.color}33;">
              <span>${selItem.meta.icon}</span><span>${esc(selItem.meta.label)}</span>
            </span>
            <span class="gantt-time-window num">${formatDurationMin(selItem.startMin)} – ${formatDurationMin(selItem.endMin)} (${formatDurationMin(selItem.durationMin)})</span>
            ${selItem.hasDepConflict ? `<span class="mg-conflict-pill">⚠ Starts before prerequisite</span>` : ""}
          </div>
          <button type="button" class="btn btn-xs" onclick="selectMasterStage('${esc(selItem.masterKey)}')" aria-label="Close">✕</button>
        </div>

        ${bodyHtml}

        ${(depChips || outChips) ? `
          <div class="gantt-rel-grid">
            ${depChips ? `<div class="gantt-rel-row"><span class="gantt-rel-lbl">Needs first:</span><div class="gantt-rel-chips">${depChips}</div></div>` : ""}
            ${outChips ? `<div class="gantt-rel-row"><span class="gantt-rel-lbl">Feeds into:</span><div class="gantt-rel-chips">${outChips}</div></div>` : ""}
          </div>
        ` : ""}

        <div class="mg-position-bar">
          <div class="mg-pos-group">
            <span class="mg-pos-lbl">Start Time</span>
            <div class="mg-pos-controls">
              <button type="button" class="btn btn-xs" onclick="nudgeMasterStageStart('${esc(selItem.masterKey)}', -15)">-15m</button>
              <button type="button" class="btn btn-xs" onclick="nudgeMasterStageStart('${esc(selItem.masterKey)}', -5)">-5m</button>
              <input type="number" class="control mg-start-input num" min="0" step="1" value="${selItem.startMin}" onchange="setMasterStageStart('${esc(selItem.masterKey)}', this.value)" aria-label="Start time in minutes" />
              <button type="button" class="btn btn-xs" onclick="nudgeMasterStageStart('${esc(selItem.masterKey)}', 5)">+5m</button>
              <button type="button" class="btn btn-xs" onclick="nudgeMasterStageStart('${esc(selItem.masterKey)}', 15)">+15m</button>
              ${selItem.hasCustomStart ? `<button type="button" class="btn btn-xs" onclick="resetSingleMasterStageStart('${esc(selItem.masterKey)}')" title="Reset to auto time">Reset</button>` : ""}
            </div>
          </div>

          <div class="mg-pos-group">
            <span class="mg-pos-lbl">Actions</span>
            <div class="mg-pos-controls">
              ${prefs.groupBy === "timeline" ? `
                <button type="button" class="btn btn-xs" ${selItem.rowIndex === 0 ? "disabled" : ""} onclick="moveMasterStageRow('${esc(selItem.masterKey)}', -1)">↑ Up</button>
                <button type="button" class="btn btn-xs" ${selItem.rowIndex === items.length - 1 ? "disabled" : ""} onclick="moveMasterStageRow('${esc(selItem.masterKey)}', 1)">↓ Down</button>
              ` : ""}
              ${selItem.isBatched ? `<button type="button" class="btn btn-xs" onclick="splitMasterBatch('${esc(selItem.batchKey)}')">Split Batch</button>` : ""}
              ${selItem.canRecombineBatchKey ? `<button type="button" class="btn btn-xs btn-tint-blue" onclick="recombineMasterBatch('${esc(selItem.canRecombineBatchKey)}')">⚡ Re-batch</button>` : ""}
              <button type="button" class="btn btn-xs ${selItem.checked ? "btn-tint-green" : "btn-blue"}" onclick="toggleMasterStageCheck(event, '${esc(selItem.masterKey)}')">
                ${selItem.checked ? "✓ Done" : (selItem.isBatched ? "Mark All Done" : "Mark Done")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/* =====================================================================
   MASTER GANTT VIEW RENDERER
   ===================================================================== */
function renderMasterGanttView(batches, scopeKey) {
  const prefs = ensurePrepPrefs();
  const model = buildMasterGanttModel(batches, scopeKey);
  const { items, sections, itemByKey, totalMin, ticks, doneCount, totalCount, batchedCount, eligibleBatchCount, timeSavedByBatching } = model;

  if (!totalCount) {
    lastMasterEdges = [];
    return `<div class="ios-card" style="text-align:center; padding:28px; color:var(--text-muted);">No prep stages scheduled yet.</div>`;
  }

  // Record edges for pixel-accurate post-render SVG connector sync
  const visibleKeys = new Set(items.map(i => i.masterKey));
  const edges = [];
  items.forEach(target => {
    target.masterDeps.forEach(depKey => {
      if (!visibleKeys.has(depKey)) return;
      const src = itemByKey.get(depKey);
      if (!src) return;
      edges.push({
        srcKey: src.masterKey,
        dstKey: target.masterKey,
        color: src.isBatched ? target.recipeColor : src.recipeColor,
        bothDone: src.checked && target.checked,
        isConflict: target.startMin < src.endMin - 0.5
      });
    });
  });
  lastMasterEdges = edges;

  const pctDone = Math.round((doneCount / totalCount) * 100);

  const axisHtml = ticks.map((t, i) => {
    const pct = (t / totalMin) * 100;
    const alignClass = i === 0 ? "is-first" : (i === ticks.length - 1 ? "is-last" : "");
    return `<span class="gantt-tick-label ${alignClass} num" style="left:${pct.toFixed(2)}%;">${esc(formatDurationMin(t))}</span>`;
  }).join("");

  const gridLinesHtml = ticks.map(t => {
    const pct = (t / totalMin) * 100;
    return `<span class="gantt-grid-line" style="left:${pct.toFixed(2)}%;"></span>`;
  }).join("");

  const legendHtml = batches.map((b, bIdx) => {
    const c = RECIPE_ACCENTS[bIdx % RECIPE_ACCENTS.length];
    const active = filterRecipeId === b.recipe.id;
    const dimmed = Boolean(filterRecipeId && !active);
    return `
      <button type="button" class="mg-legend-pill ${active ? "is-active" : ""} ${dimmed ? "is-dimmed" : ""}" onclick="toggleMasterRecipeFilter('${esc(b.recipe.id)}')" title="Filter by ${esc(b.recipe.name)}">
        <span class="mg-recipe-dot" style="background:${c};"></span>
        <span>${esc(b.recipe.name)}</span>
      </button>
    `;
  }).join("");

  const zoomMinTrackPx = prefs.zoom === "2x"
    ? Math.max(760, Math.round(totalMin * 12))
    : (prefs.zoom === "1x" ? Math.max(460, Math.round(totalMin * 6)) : 0);
  const trackMinStyle = zoomMinTrackPx > 0 ? `min-width:${zoomMinTrackPx}px;` : "";

  const linesLabel = prefs.showLines === "all" ? "Lines: On" : (prefs.showLines === "selected" ? "Lines: Focus" : "Lines: Off");

  const sectionsHtml = sections.length ? sections.map(sec => {
    const secDone = sec.items.filter(i => i.checked).length;
    const headerHtml = sec.hideHeader ? "" : `
      <div class="mg-section-header ${sec.isBatchSection ? "is-batch-section" : ""}">
        <div class="mg-section-label">
          ${sec.icon
            ? `<span class="mg-section-icon">${sec.icon}</span>`
            : `<span class="mg-recipe-dot" style="background:${sec.color};"></span>`}
          <span class="mg-section-title">${esc(sec.title)}</span>
          ${sec.subtitle ? `<span class="mg-section-sub">${esc(sec.subtitle)}</span>` : ""}
          <span class="mg-section-count num">${secDone}/${sec.items.length}</span>
        </div>
        <div class="mg-section-track-spacer" style="${trackMinStyle}"></div>
      </div>
    `;

    const rowsHtml = sec.items.map(it => {
      const leftPct = (it.startMin / totalMin) * 100;
      const rawWidthPct = (it.durationMin / totalMin) * 100;
      const widthPct = Math.max(4.5, Math.min(100 - leftPct, rawWidthPct));
      const isSel = selectedMasterKey === it.masterKey;
      const shortTxt = it.isBatched
        ? `${it.meta.label} ${it.batchFoodLabel}${it.totalAmtPreview ? ` • ${it.totalAmtPreview}` : ""}`
        : shortStageLabel(it, it.meta);
      const barLabelInside = widthPct >= 14 || (zoomMinTrackPx > 0 && (rawWidthPct / 100) * zoomMinTrackPx >= 64);

      const dotsHtml = it.isBatched
        ? `<span class="mg-multi-dots">${it.recipes.map(rc => `<span class="mg-recipe-dot" style="background:${rc.color};" title="${esc(rc.name)}"></span>`).join("")}</span>`
        : `<span class="mg-recipe-dot" style="background:${it.recipeColor};" title="${esc(it.recipeName)}"></span>`;

      const barBg = it.isBatched ? "#eff6ff" : it.meta.bg;
      const barBorder = it.hasDepConflict ? "#f59e0b" : (it.isBatched ? "#3b82f6" : it.meta.color);
      const barText = it.isBatched ? "#1d4ed8" : it.meta.text;
      const accentBg = it.isBatched
        ? `linear-gradient(180deg, ${it.recipes.map(rc => rc.color).join(", ")})`
        : it.recipeColor;

      return `
        <div class="mg-row ${it.checked ? "is-done" : ""} ${isSel ? "is-selected" : ""} ${it.isBatched ? "is-batched" : ""}" data-master-key="${esc(it.masterKey)}">
          <div class="mg-row-label" onclick="selectMasterStage('${esc(it.masterKey)}')">
            <button type="button" class="mg-check-btn ${it.checked ? "checked" : ""} ${it.partialChecked ? "partial" : ""}" onclick="toggleMasterStageCheck(event, '${esc(it.masterKey)}')" aria-label="${it.checked ? "Uncheck" : "Check off"} ${esc(it.meta.label)}">
              ${it.checked ? "✓" : (it.partialChecked ? "–" : "")}
            </button>
            <div class="mg-label-text">
              <div class="mg-label-top">
                ${dotsHtml}
                <span class="mg-stage-name" title="${esc(shortTxt)}">${it.meta.icon} ${esc(it.isBatched ? `Batch ${it.batchFoodLabel}` : shortTxt)}</span>
                ${it.isBatched ? `<span class="mg-batch-pill num">×${it.recipes.length}</span>` : ""}
                ${it.hasDepConflict ? `<span class="mg-warn-dot" title="Starts before prerequisite ends">⚠</span>` : ""}
                ${it.hasCustomStart ? `<span class="mg-moved-dot" title="Custom start time">•</span>` : ""}
              </div>
              <div class="mg-label-sub" title="${esc(it.recipeName)} — ${esc(it.instruction)}">
                ${it.isBatched
                  ? `${esc(it.totalAmtPreview || `${it.recipes.length} recipes`)} • ${esc(it.meta.label)}`
                  : `${esc(it.meta.label)}${prefs.groupBy !== "recipe" && prefs.groupBy !== "smart" ? ` • ${esc(it.recipeName)}` : ""}`}
              </div>
            </div>
          </div>
          <div class="mg-track" data-total-min="${totalMin}" style="${trackMinStyle}">
            ${gridLinesHtml}
            <div class="mg-bar ${it.checked ? "is-done" : ""} ${it.hasDepConflict ? "is-conflict" : ""}"
                 data-master-key="${esc(it.masterKey)}"
                 data-start-min="${it.startMin}"
                 data-duration-min="${it.durationMin}"
                 onpointerdown="startMasterBarDrag(event, '${esc(it.masterKey)}')"
                 style="left:${leftPct.toFixed(2)}%; width:${widthPct.toFixed(2)}%; background:${barBg}; border-color:${barBorder}; color:${barText};"
                 title="${esc(it.recipeName)} • ${esc(it.meta.label)} (${formatDurationMin(it.startMin)}–${formatDurationMin(it.endMin)}) — drag to move">
              <span class="gantt-bar-accent" style="background:${accentBg};"></span>
              ${barLabelInside ? `<span class="gantt-bar-text num">${it.isBatched ? "⚡ " : `${it.meta.icon} `}${formatDurationMin(it.durationMin)}</span>` : ""}
              <span class="mg-bar-drag-time hidden num"></span>
            </div>
            ${!barLabelInside ? `<span class="gantt-bar-outside-lbl num" style="left:calc(${(leftPct + widthPct).toFixed(2)}% + 5px); color:${barText};">${formatDurationMin(it.durationMin)}</span>` : ""}
          </div>
        </div>
        ${isSel ? renderMasterInspectorHtml(it, model, scopeKey, prefs) : ""}
      `;
    }).join("");

    return headerHtml + rowsHtml;
  }).join("") : `
    <div style="padding:24px; text-align:center; color:var(--text-muted); font-size:13px;">
      All matching stages are hidden. ${filterRecipeId ? `<button type="button" class="btn btn-xs" onclick="toggleMasterRecipeFilter('${esc(filterRecipeId)}')">Show All Recipes</button>` : ""}
      ${prefs.hideDone ? `<button type="button" class="btn btn-xs" onclick="toggleMasterHideDone()">Show Done</button>` : ""}
    </div>
  `;

  return `
    <div class="ios-card mg-card">
      <div class="mg-top-bar">
        <div class="mg-progress-info">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              <strong class="num" style="font-size:14.5px;">Master Prep Timeline • ⏱ ${formatDurationMin(totalMin)}</strong>
              ${batchedCount > 0 ? `<span class="mg-saved-batch-pill num">⚡ ${batchedCount} batched${timeSavedByBatching > 0 ? ` (−${formatDurationMin(timeSavedByBatching)})` : ""}</span>` : ""}
            </div>
            <span class="mg-done-pill num ${doneCount === totalCount ? "all-done" : ""}">${doneCount} / ${totalCount} done (${pctDone}%)</span>
          </div>
          <div class="mg-progress-track">
            <div class="mg-progress-fill" style="width:${pctDone}%;"></div>
          </div>
        </div>

        <div class="mg-controls-row">
          <div class="ios-segmented mg-group-seg" role="tablist" aria-label="Group stages by">
            <button type="button" class="ios-seg-btn ${prefs.groupBy === "smart" ? "active" : ""}" onclick="setMasterGroupBy('smart')">Smart</button>
            <button type="button" class="ios-seg-btn ${prefs.groupBy === "station" ? "active" : ""}" onclick="setMasterGroupBy('station')">Station</button>
            <button type="button" class="ios-seg-btn ${prefs.groupBy === "recipe" ? "active" : ""}" onclick="setMasterGroupBy('recipe')">Recipe</button>
            <button type="button" class="ios-seg-btn ${prefs.groupBy === "timeline" ? "active" : ""}" onclick="setMasterGroupBy('timeline')">Time</button>
          </div>

          <div class="mg-tool-chips">
            <button type="button" class="mg-chip-btn ${prefs.batchSimilar ? "is-on" : ""}" onclick="toggleMasterBatchSimilar()" title="Auto-combine shared prep steps like rice or chicken across recipes">
              ⚡ Batch Similar${eligibleBatchCount > 0 ? ` (${eligibleBatchCount})` : ""}
            </button>
            <button type="button" class="mg-chip-btn ${prefs.showLines !== "off" ? "is-on" : ""}" onclick="cycleMasterLinesMode()" title="Cycle dependency connector lines">
              ${linesLabel}
            </button>
            <button type="button" class="mg-chip-btn ${prefs.hideDone ? "is-on" : ""}" onclick="toggleMasterHideDone()">
              ${prefs.hideDone ? "Showing Active" : "Hide Done"}
            </button>
            <div class="mg-zoom-group" role="group" aria-label="Timeline zoom">
              <button type="button" class="mg-zoom-btn ${prefs.zoom === "fit" ? "active" : ""}" onclick="setMasterZoom('fit')">Fit</button>
              <button type="button" class="mg-zoom-btn ${prefs.zoom === "1x" ? "active" : ""}" onclick="setMasterZoom('1x')">1×</button>
              <button type="button" class="mg-zoom-btn ${prefs.zoom === "2x" ? "active" : ""}" onclick="setMasterZoom('2x')">2×</button>
            </div>
          </div>
        </div>

        <div class="mg-legend-row">
          ${legendHtml}
          ${filterRecipeId ? `<button type="button" class="mg-legend-clear" onclick="toggleMasterRecipeFilter('${esc(filterRecipeId)}')">Clear filter ✕</button>` : ""}
        </div>
      </div>

      <div class="mg-scroll-shell">
        <div class="gantt-board mg-board ${zoomMinTrackPx > 0 ? "is-zoomed" : ""}">
          <div class="gantt-header-row mg-header-row">
            <div class="gantt-corner-lbl mg-corner-lbl">Prep Stage</div>
            <div class="gantt-axis mg-axis" style="${trackMinStyle}">${axisHtml}</div>
          </div>
          <div class="gantt-rows-body mg-rows-body">
            ${sectionsHtml}
            <div class="mg-svg-overlay" aria-hidden="true">
              <svg width="100%" height="100%"></svg>
            </div>
          </div>
        </div>
      </div>

      <div class="gantt-tap-hint">Tap any row to inspect, split/combine batches, or nudge timing • Drag any bar left/right to reschedule</div>
    </div>
  `;
}

/* =====================================================================
   MAIN PREP GUIDE RENDERER
   ===================================================================== */
export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  const mode = getPrepViewMode();
  const scopeKey = getActiveBatchRange().key;

  document.querySelectorAll("#portions-view-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  const uncheckAllBtn = document.getElementById("portions-uncheck-all-btn");
  const resetPosBtn = document.getElementById("portions-reset-pos-btn");

  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    uncheckAllBtn?.classList.add("hidden");
    resetPosBtn?.classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  const contentEl = document.getElementById("portions-content");
  contentEl.classList.remove("hidden");

  uncheckAllBtn?.classList.remove("hidden");

  if (mode === "master_gantt") {
    resetPosBtn?.classList.remove("hidden");
    contentEl.innerHTML = renderMasterGanttView(batches, scopeKey);
    requestAnimationFrame(() => syncMasterGanttConnectors());
  } else {
    resetPosBtn?.classList.add("hidden");
    contentEl.innerHTML = renderPerRecipeView(batches, scopeKey);
  }
}

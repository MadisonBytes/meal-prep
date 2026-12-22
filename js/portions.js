import { GROCERY_FILLER_WORDS, MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { app, getActiveSession, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { batchDemandForScope } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, formatRecipeIngredientAmount, getPrepStageMeta, renderSingleStickyNoteHtml, renderStageStickyNotesHtml, renderStagesViewHtml } from "./stages.js";
import { refreshOpenRecipeDetail } from "./recipes.js";
import { buildStickyNotesPdfBlob } from "./prep-pdf.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE
   - View 1: Per Recipe (Sticky notes per recipe)
   - View 2: Batched (Groups sticky notes that can be batched together)
   ===================================================================== */

function formatShortSlashDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  if (!y || !m || !d) return String(iso || "");
  return `${m.padStart(2, "0")}/${d.padStart(2, "0")}/${y.slice(-2)}`;
}

function ensurePrepPrefs() {
  if (!app.prepPrefs || typeof app.prepPrefs !== "object") {
    app.prepPrefs = {
      viewMode: "per_recipe",
      checkedByScope: {},
      checkedLabelsByScope: {}
    };
  }
  if (!["per_recipe", "batched"].includes(app.prepPrefs.viewMode)) {
    app.prepPrefs.viewMode = "per_recipe";
  }
  if (!app.prepPrefs.checkedByScope) app.prepPrefs.checkedByScope = {};
  if (!app.prepPrefs.checkedLabelsByScope) app.prepPrefs.checkedLabelsByScope = {};
  return app.prepPrefs;
}

function getScopeMap(rootObj, scopeKey) {
  if (!rootObj[scopeKey] || typeof rootObj[scopeKey] !== "object") rootObj[scopeKey] = {};
  return rootObj[scopeKey];
}

function getPrepViewMode() {
  return ensurePrepPrefs().viewMode === "batched" ? "batched" : "per_recipe";
}

window.setPrepViewMode = function(mode) {
  const prefs = ensurePrepPrefs();
  prefs.viewMode = mode === "batched" ? "batched" : "per_recipe";
  persist(false);
  renderPortions();
};

export function renderStagesListHtml(stages, ingredients = [], mult = 1) {
  return renderStagesViewHtml({ stages, ingredients, mult });
}

/* =====================================================================
   BUILD PER-BATCH STAGES WITH FINAL "PORTION & LABEL" STAGE
   ===================================================================== */
export function buildBatchPortionLabels(batch) {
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

export function buildBatchStagesWithPortionLabel(batch) {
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

export function formatLeftoversPillHtml(batchTotalSrv, scheduledSrv) {
  const rawLeftover = Math.max(0, (Number(batchTotalSrv) || 0) - (Number(scheduledSrv) || 0));
  const leftover = rawLeftover > 0.02 ? Number(rawLeftover.toFixed(2)) : 0;
  const label = leftover > 0 ? `${leftover} leftover srv` : "0 leftovers";
  return `<span class="cat-pill num ${leftover > 0 ? "prep-leftover-pill" : ""}">${label}</span>`;
}

export function getPrepContextForRecipe(recipeId) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  const batch = batches.find(b => b.recipe.id === recipeId);
  if (!batch) return null;

  const r = batch.recipe;
  const srv = r.servings > 0 ? r.servings : 1;
  const mult = batch.batchMult || Math.max(1, Math.ceil((batch.totalSrv / srv) - 1e-6));
  const batchTotalSrv = mult * srv;
  const rawLeftover = Math.max(0, batchTotalSrv - batch.totalSrv);
  const leftoverSrv = rawLeftover > 0.02 ? Number(rawLeftover.toFixed(2)) : 0;
  const { stages, portionLabels } = buildBatchStagesWithPortionLabel(batch);
  const sched = computeStageSchedule(stages);
  const checkedStages = ensurePrepPrefs().checkedByScope[scopeKey] || {};
  const doneCount = sched.items.filter(it => Boolean(checkedStages[`${r.id}::${it.id}`])).length;

  return {
    scopeKey,
    mult,
    batchTotalSrv,
    scheduledSrv: batch.totalSrv,
    leftoverSrv,
    stages,
    portionLabels,
    totalMin: sched.totalMin,
    doneCount,
    totalSteps: sched.items.length
  };
}

/* =====================================================================
   INTERACTIVE CHECK HANDLERS (SYNCED BETWEEN PREP GUIDE & FULL DETAILS)
   ===================================================================== */
window.toggleMasterStageCheck = function(e, masterKey) {
  if (e) e.stopPropagation();
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedByScope, scopeKey);

  if (map[masterKey]) delete map[masterKey];
  else map[masterKey] = true;

  persist();
  renderPortions();
  refreshOpenRecipeDetail();
};

window.toggleBatchGroupCheck = function(keysCsv) {
  const keys = String(keysCsv || "").split("||").filter(Boolean);
  if (!keys.length) return;
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedByScope, scopeKey);
  const allDone = keys.every(k => Boolean(map[k]));
  keys.forEach(k => {
    if (allDone) delete map[k];
    else map[k] = true;
  });
  persist();
  renderPortions();
  refreshOpenRecipeDetail();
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
  refreshOpenRecipeDetail();
};

window.uncheckAllMasterStages = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  prefs.checkedByScope[scopeKey] = {};
  prefs.checkedLabelsByScope[scopeKey] = {};
  persist();
  renderPortions();
  refreshOpenRecipeDetail();
  toast("Unchecked all prep steps");
};

/* =====================================================================
   SMART CROSS-RECIPE STICKY NOTE BATCHING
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

function extractStageBatchSignature(item, ingredients) {
  if (!item || item.station === "portion_label") return null;
  if (item.station === "mix" && ASSEMBLY_RE.test(String(item.instruction || ""))) return null;

  const ingMap = new Map((ingredients || []).filter(Boolean).map(i => [i.id, i]));
  const linked = (item.ingredientIds || []).map(id => ingMap.get(id)).filter(Boolean);
  const primaries = linked.filter(ing => !isSeasoningIngredient(ing));

  let foodKey = "";
  if (primaries.length > 0) {
    const keys = [...new Set(primaries.map(i => canonicalFoodKey(i.name)).filter(Boolean))];
    if (keys.length === 1) {
      foodKey = keys[0];
    } else {
      return null;
    }
  } else if (linked.length === 0) {
    const instr = String(item.instruction || "").toLowerCase();
    if (ASSEMBLY_RE.test(instr)) return null;
    const staples = ["rice", "quinoa", "pasta", "oat", "broccoli", "potato", "chicken", "turkey", "beef", "salmon", "egg", "bean", "lentil", "onion", "carrot", "pepper"];
    const found = staples.filter(st => new RegExp(`\\b${st}s?\\b`, "i").test(instr));
    if (found.length === 1) foodKey = found[0];
  }

  if (!foodKey) return null;
  return {
    batchKey: `${item.station}::${foodKey}`,
    station: item.station,
    foodKey,
    foodLabel: titleCase(foodKey)
  };
}

function summarizeBatchQuantities(entries) {
  const byUnit = new Map();
  entries.forEach(entry => {
    const linked = (entry.item.ingredientIds || [])
      .map(id => entry.ingMap.get(id))
      .filter(ing => ing && !isSeasoningIngredient(ing));
    linked.forEach(ing => {
      const scaledQty = (Number(ing.qty) || 0) * (Number(entry.mult) || 1);
      if (!(scaledQty > 0)) return;
      const unit = String(ing.unit || "").trim();
      byUnit.set(unit, (byUnit.get(unit) || 0) + scaledQty);
    });
  });

  if (!byUnit.size) return "";
  return Array.from(byUnit.entries())
    .map(([unit, sum]) => {
      const rounded = Number(sum.toFixed(2));
      return unit ? `${rounded} ${unit}` : `${rounded}`;
    })
    .join(" + ");
}

/* =====================================================================
   VIEW 1: PER-RECIPE STICKY NOTES
   ===================================================================== */
function renderPerRecipeView(batches, scopeKey) {
  const checkedStages = ensurePrepPrefs().checkedByScope[scopeKey] || {};

  return batches.map(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const doneCount = sched.items.filter(it => Boolean(checkedStages[`${r.id}::${it.id}`])).length;
    const allDone = sched.items.length > 0 && doneCount === sched.items.length;

    return `
      <div class="prep-guide-card ${allDone ? "is-all-done" : ""}">
        <div class="prep-card-header">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:4px;">
              <span class="cat-pill">${esc(r.category)}</span>
              <span class="cat-pill num">${mult}× batch (${Number(batchTotalSrv.toFixed(2))} srv${Math.abs(batchTotalSrv - b.totalSrv) > 0.02 ? ` • ${Number(b.totalSrv.toFixed(2))} scheduled` : ""})</span>
              ${formatLeftoversPillHtml(batchTotalSrv, b.totalSrv)}
              <span class="cat-pill num">⏱ ${formatDurationMin(sched.totalMin)}</span>
              <span class="cat-pill num ${allDone ? "prep-done-pill" : ""}">${doneCount}/${sched.items.length} done</span>
            </div>
            <h3 style="margin:0; font-size:19px; font-weight:800;">${esc(r.name)}</h3>
          </div>
          <div class="prep-card-header-actions no-print">
            <button type="button" class="btn btn-sm btn-tint-blue" onclick="openRecipeDetail('${esc(r.id)}', { fromPrepGuide: true })">Full Details</button>
          </div>
        </div>

        <div class="prep-sticky-section">
          ${renderStageStickyNotesHtml({ stages, ingredients: r.ingredients, scopeKey, recipeId: r.id, recipeName: r.name, showRecipeName: false })}
        </div>
      </div>
    `;
  }).join("");
}

/* =====================================================================
   VIEW 2: SMART BATCHED STICKY NOTES
   ===================================================================== */
function renderBatchedView(batches, scopeKey) {
  const checkedStages = ensurePrepPrefs().checkedByScope[scopeKey] || {};
  const checkedLabels = ensurePrepPrefs().checkedLabelsByScope[scopeKey] || {};

  const allEntries = [];
  const batchInfoByRecipeId = new Map();

  batches.forEach(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const ingMap = new Map((r.ingredients || []).filter(Boolean).map(i => [i.id, i]));

    batchInfoByRecipeId.set(r.id, { batch: b, recipe: r, mult, batchTotalSrv, totalMin: sched.totalMin });

    sched.items.forEach(item => {
      const sig = extractStageBatchSignature(item, r.ingredients);
      allEntries.push({
        masterKey: `${r.id}::${item.id}`,
        recipeId: r.id,
        recipeName: r.name,
        mult,
        item,
        ingMap,
        sig
      });
    });
  });

  // Group entries by (station, foodKey) across >= 2 distinct recipes
  const bySig = new Map();
  allEntries.forEach(entry => {
    if (!entry.sig) return;
    const k = entry.sig.batchKey;
    if (!bySig.has(k)) bySig.set(k, []);
    bySig.get(k).push(entry);
  });

  const batchGroups = [];
  const batchedMasterKeys = new Set();

  bySig.forEach((entries, batchKey) => {
    const distinctRecipes = new Set(entries.map(e => e.recipeId));
    if (distinctRecipes.size < 2) return;
    entries.forEach(e => batchedMasterKeys.add(e.masterKey));
    const meta = getPrepStageMeta(entries[0].sig.station);
    batchGroups.push({
      batchKey,
      foodLabel: entries[0].sig.foodLabel,
      meta,
      recipeCount: distinctRecipes.size,
      totalQtyText: summarizeBatchQuantities(entries),
      entries
    });
  });

  // Remaining unbatched notes grouped by recipe
  const remainingByRecipe = [];
  batches.forEach(b => {
    const rEntries = allEntries.filter(e => e.recipeId === b.recipe.id && !batchedMasterKeys.has(e.masterKey));
    if (rEntries.length) {
      remainingByRecipe.push({
        info: batchInfoByRecipeId.get(b.recipe.id),
        entries: rEntries
      });
    }
  });

  const batchGroupsHtml = batchGroups.length
    ? `
      <div class="prep-batch-section">
        <div class="prep-batch-section-title">⚡ Batch Together (${batchGroups.length})</div>
        <div class="stack" style="gap:12px;">
          ${batchGroups.map(grp => {
            const keys = grp.entries.map(e => e.masterKey);
            const doneCount = keys.filter(k => Boolean(checkedStages[k])).length;
            const allDone = doneCount === keys.length;
            return `
              <div class="prep-guide-card prep-batch-group ${allDone ? "is-all-done" : ""}" style="border-left: 4px solid ${grp.meta.color};">
                <div class="prep-batch-group-head">
                  <div style="min-width:0; flex:1;">
                    <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:3px;">
                      <span class="stage-station-badge" style="background:${grp.meta.bg}; color:${grp.meta.text}; border-color:${grp.meta.color}33;">
                        <span>${grp.meta.icon}</span><span>${esc(grp.meta.label)}</span>
                      </span>
                      <span class="cat-pill num">${grp.recipeCount} recipes</span>
                      ${grp.totalQtyText ? `<span class="cat-pill num prep-batch-qty-pill">Total: ${esc(grp.totalQtyText)}</span>` : ""}
                      <span class="cat-pill num ${allDone ? "prep-done-pill" : ""}">${doneCount}/${keys.length} done</span>
                    </div>
                    <h3 style="margin:0; font-size:17px; font-weight:800;">Batch ${esc(grp.foodLabel)}</h3>
                  </div>
                  <button type="button" class="btn btn-xs ${allDone ? "btn-tint-green" : "btn-tint-blue"} no-print" onclick="toggleBatchGroupCheck('${esc(keys.join("||"))}')">
                    ${allDone ? "✓ All Done" : "Check All"}
                  </button>
                </div>

                <div class="sticky-notes-grid">
                  ${grp.entries.map(entry => renderSingleStickyNoteHtml({
                    item: entry.item,
                    ingMap: entry.ingMap,
                    scopeKey,
                    recipeId: entry.recipeId,
                    recipeName: entry.recipeName,
                    showRecipeName: true,
                    checkedStages,
                    checkedLabels
                  })).join("")}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    `
    : `
      <div class="ios-card prep-batch-empty no-print">
        No shared ingredients/actions to batch across recipes in this session yet — showing individual sticky notes below.
      </div>
    `;

  const remainingHtml = remainingByRecipe.length
    ? `
      <div class="prep-batch-section">
        ${batchGroups.length ? `<div class="prep-batch-section-title">Individual Steps</div>` : ""}
        <div class="stack" style="gap:12px;">
          ${remainingByRecipe.map(({ info, entries }) => {
            const r = info.recipe;
            const doneCount = entries.filter(e => Boolean(checkedStages[e.masterKey])).length;
            const allDone = doneCount === entries.length;
            return `
              <div class="prep-guide-card ${allDone ? "is-all-done" : ""}">
                <div class="prep-card-header">
                  <div style="min-width:0; flex:1;">
                    <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:4px;">
                      <span class="cat-pill">${esc(r.category)}</span>
                      <span class="cat-pill num">${info.mult}× batch (${Number(info.batchTotalSrv.toFixed(2))} srv)</span>
                      ${formatLeftoversPillHtml(info.batchTotalSrv, info.batch.totalSrv)}
                      <span class="cat-pill num ${allDone ? "prep-done-pill" : ""}">${doneCount}/${entries.length} done</span>
                    </div>
                    <h3 style="margin:0; font-size:18px; font-weight:800;">${esc(r.name)}</h3>
                  </div>
                  <div class="prep-card-header-actions no-print">
                    <button type="button" class="btn btn-sm btn-tint-blue" onclick="openRecipeDetail('${esc(r.id)}', { fromPrepGuide: true })">Full Details</button>
                  </div>
                </div>

                <div class="prep-sticky-section">
                  <div class="sticky-notes-grid">
                    ${entries.map(entry => renderSingleStickyNoteHtml({
                      item: entry.item,
                      ingMap: entry.ingMap,
                      scopeKey,
                      recipeId: entry.recipeId,
                      recipeName: entry.recipeName,
                      showRecipeName: false,
                      checkedStages,
                      checkedLabels
                    })).join("")}
                  </div>
                </div>
              </div>
            `;
          }).join("")}
        </div>
      </div>
    `
    : "";

  return `${batchGroupsHtml}${remainingHtml}`;
}

/* =====================================================================
   MAIN PREP GUIDE RENDERER
   ===================================================================== */
export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  const mode = getPrepViewMode();
  const scopeKey = getActiveBatchRange().key;
  const uncheckAllBtn = document.getElementById("portions-uncheck-all-btn");

  document.querySelectorAll("#portions-view-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    uncheckAllBtn?.classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  const contentEl = document.getElementById("portions-content");
  contentEl.classList.remove("hidden");
  uncheckAllBtn?.classList.remove("hidden");

  if (mode === "batched") {
    contentEl.innerHTML = renderBatchedView(batches, scopeKey);
  } else {
    contentEl.innerHTML = renderPerRecipeView(batches, scopeKey);
  }
}

/* =====================================================================
   SHAREABLE STICKY-NOTES-ONLY PDF EXPORT (FOR PREP GUIDE PRINT)
   ===================================================================== */
function buildStickyNotePdfItem(item, ingMap, mult, recipeName) {
  const meta = item.meta || getPrepStageMeta(item.station);
  const linkedIngs = (Array.isArray(item.ingredientIds) ? item.ingredientIds : [])
    .map(id => ingMap.get(id))
    .filter(Boolean);

  const formattedIngs = linkedIngs.map(ing => {
    const amt = formatRecipeIngredientAmount(ing, mult);
    return amt ? `${ing.name} (${amt})` : ing.name;
  });

  const rawInstr = String(item.instruction || "").trim().replace(/^\d+[.)]\s*/, "");
  let fullStep = rawInstr;
  let ingredientsText = "";

  if (fullStep) {
    if (formattedIngs.length) {
      ingredientsText = formattedIngs.join(", ");
    }
  } else if (formattedIngs.length) {
    fullStep = formattedIngs.join(", ");
  } else {
    fullStep = meta.label;
  }

  return {
    stepNum: item.stepNum,
    stationLabel: meta.label,
    color: meta.color,
    bg: meta.bg,
    text: meta.text,
    durationText: formatDurationMin(item.durationMin),
    fullStep,
    ingredientsText,
    recipeName
  };
}

function collectPrepStickyNotesForPdf() {
  const batches = batchDemandForScope();
  if (!batches.length) return [];

  const mode = getPrepViewMode();
  const allEntries = [];

  batches.forEach(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const ingMap = new Map((r.ingredients || []).filter(Boolean).map(i => [i.id, i]));

    sched.items.forEach(item => {
      allEntries.push({
        masterKey: `${r.id}::${item.id}`,
        recipeId: r.id,
        recipeName: r.name,
        mult,
        item,
        ingMap,
        sig: mode === "batched" ? extractStageBatchSignature(item, r.ingredients) : null
      });
    });
  });

  if (mode !== "batched") {
    return allEntries.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
  }

  const bySig = new Map();
  allEntries.forEach(entry => {
    if (!entry.sig) return;
    const k = entry.sig.batchKey;
    if (!bySig.has(k)) bySig.set(k, []);
    bySig.get(k).push(entry);
  });

  const ordered = [];
  const batchedMasterKeys = new Set();

  bySig.forEach(entries => {
    const distinctRecipes = new Set(entries.map(e => e.recipeId));
    if (distinctRecipes.size < 2) return;
    entries.forEach(e => {
      batchedMasterKeys.add(e.masterKey);
      ordered.push(e);
    });
  });

  allEntries.forEach(e => {
    if (!batchedMasterKeys.has(e.masterKey)) ordered.push(e);
  });

  return ordered.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
}

window.exportPrepGuidePdf = async function() {
  const notes = collectPrepStickyNotesForPdf();
  if (!notes.length) {
    toast("No sticky notes to print in this session", true);
    return;
  }

  const session = getActiveSession();
  const slug = String(session?.name || "prep-guide")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "prep-guide";
  const filename = `prep-sticky-notes-${slug}.pdf`;
  const pdfBlob = buildStickyNotesPdfBlob(notes);

  // 1. Native Share Sheet with real PDF file (iOS Safari / PWA, Android, macOS, etc.)
  if (typeof navigator.share === "function" && typeof File === "function") {
    try {
      const pdfFile = new File([pdfBlob], filename, { type: "application/pdf" });
      if (typeof navigator.canShare === "function" && navigator.canShare({ files: [pdfFile] })) {
        await navigator.share({
          title: "Prep Guide Sticky Notes",
          files: [pdfFile]
        });
        return;
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
    }
  }

  // 2. Desktop / fallback: save the shareable PDF and open preview tab for quick printing
  const url = URL.createObjectURL(pdfBlob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.open(url, "_blank");
    toast("Sticky notes PDF ready");
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
};

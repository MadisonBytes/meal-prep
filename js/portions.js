import { MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { app, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { batchDemandForScope } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, renderStageStickyNotesHtml, renderStagesViewHtml } from "./stages.js";
import { refreshOpenRecipeDetail } from "./recipes.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE (PER-RECIPE STICKY NOTES BREAKDOWN)
   ===================================================================== */

function formatShortSlashDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  if (!y || !m || !d) return String(iso || "");
  return `${m.padStart(2, "0")}/${d.padStart(2, "0")}/${y.slice(-2)}`;
}

function ensurePrepPrefs() {
  if (!app.prepPrefs || typeof app.prepPrefs !== "object") {
    app.prepPrefs = {
      checkedByScope: {},
      checkedLabelsByScope: {}
    };
  }
  if (!app.prepPrefs.checkedByScope) app.prepPrefs.checkedByScope = {};
  if (!app.prepPrefs.checkedLabelsByScope) app.prepPrefs.checkedLabelsByScope = {};
  return app.prepPrefs;
}

function getScopeMap(rootObj, scopeKey) {
  if (!rootObj[scopeKey] || typeof rootObj[scopeKey] !== "object") rootObj[scopeKey] = {};
  return rootObj[scopeKey];
}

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

export function getPrepContextForRecipe(recipeId) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  const batch = batches.find(b => b.recipe.id === recipeId);
  if (!batch) return null;

  const r = batch.recipe;
  const srv = r.servings > 0 ? r.servings : 1;
  const mult = batch.batchMult || Math.max(1, Math.ceil((batch.totalSrv / srv) - 1e-6));
  const batchTotalSrv = mult * srv;
  const { stages, portionLabels } = buildBatchStagesWithPortionLabel(batch);
  const sched = computeStageSchedule(stages);
  const checkedStages = ensurePrepPrefs().checkedByScope[scopeKey] || {};
  const doneCount = sched.items.filter(it => Boolean(checkedStages[`${r.id}::${it.id}`])).length;

  return {
    scopeKey,
    mult,
    batchTotalSrv,
    scheduledSrv: batch.totalSrv,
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
   PER-RECIPE STICKY NOTES RENDERER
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
          ${renderStageStickyNotesHtml({ stages, ingredients: r.ingredients, scopeKey, recipeId: r.id })}
        </div>
      </div>
    `;
  }).join("");
}

/* =====================================================================
   MAIN PREP GUIDE RENDERER
   ===================================================================== */
export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  const scopeKey = getActiveBatchRange().key;
  const uncheckAllBtn = document.getElementById("portions-uncheck-all-btn");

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
  contentEl.innerHTML = renderPerRecipeView(batches, scopeKey);
}

import { MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { app, getActiveSession, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { batchDemandForScope } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, formatPortionWeightSummaryLines, formatRecipeIngredientAmount, getPrepStageMeta, renderSingleStickyNoteHtml, renderStageStickyNotesHtml, renderStagesViewHtml } from "./stages.js";
import { refreshOpenRecipeDetail } from "./recipes.js";
import { buildStickyNotesPdfBlob } from "./prep-pdf.js";
import { resolveBatchedKitchenPlan, serializeWavesToCustomLayout } from "./batch-waves.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE
   - View 1: Per Recipe (Sticky notes per recipe)
   - View 2: Batched (Guided & customizable waves/sections of sticky notes)
   ===================================================================== */

let batchedEditMode = false;
let movingNoteMasterKey = null;
let draggingNoteMasterKey = null;

function formatShortSlashDate(iso) {
  const [y, m, d] = String(iso || "").split("-");
  if (!y || !m || !d) return String(iso || "");
  return `${m.padStart(2, "0")}/${d.padStart(2, "0")}/${y.slice(-2)}`;
}

function ensurePrepPrefs() {
  if (!app.prepPrefs || typeof app.prepPrefs !== "object") {
    app.prepPrefs = {
      viewMode: "per_recipe",
      showRecipeStickyNotes: false,
      checkedByScope: {},
      checkedLabelsByScope: {},
      customWavesByScope: {}
    };
  }
  if (!["per_recipe", "batched"].includes(app.prepPrefs.viewMode)) {
    app.prepPrefs.viewMode = "per_recipe";
  }
  if (typeof app.prepPrefs.showRecipeStickyNotes !== "boolean") {
    app.prepPrefs.showRecipeStickyNotes = false;
  }
  if (!app.prepPrefs.checkedByScope) app.prepPrefs.checkedByScope = {};
  if (!app.prepPrefs.checkedLabelsByScope) app.prepPrefs.checkedLabelsByScope = {};
  if (!app.prepPrefs.customWavesByScope) app.prepPrefs.customWavesByScope = {};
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
  movingNoteMasterKey = null;
  draggingNoteMasterKey = null;
  persist(false);
  renderPortions();
};

window.setBatchedEditMode = function(isEdit) {
  batchedEditMode = Boolean(isEdit);
  movingNoteMasterKey = null;
  draggingNoteMasterKey = null;
  renderPortions();
};

window.togglePrepStickyNotes = function() {
  const prefs = ensurePrepPrefs();
  prefs.showRecipeStickyNotes = !prefs.showRecipeStickyNotes;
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

  const enriched = (batch.containers || []).map(c => {
    const portions = Number((Number(c.portions) || 0).toFixed(2));
    const grams = r.totalWeightGrams > 0
      ? Math.round(r.totalWeightGrams * (c.portions / srv))
      : 0;
    const oz = grams > 0 ? Number((grams / 28.3495).toFixed(1)) : 0;
    return { c, portions, grams, oz };
  });

  enriched.sort((a, b) => {
    if (a.grams !== b.grams) return b.grams - a.grams;
    if (Math.abs(a.portions - b.portions) > 0.005) return b.portions - a.portions;
    if (a.c.pk !== b.c.pk) return a.c.pk.localeCompare(b.c.pk);
    if (a.c.dateIso !== b.c.dateIso) return a.c.dateIso.localeCompare(b.c.dateIso);
    const sa = slotOrder.get(a.c.slot) ?? 99;
    const sb = slotOrder.get(b.c.slot) ?? 99;
    return sa - sb;
  });

  return enriched.map(({ c, portions, grams, oz }, idx) => ({
    labelKey: `${r.id}__${c.dateIso}__${c.slot}__${c.pk}__${idx}`,
    person: displayPersonName(c.pk),
    pk: c.pk,
    dateIso: c.dateIso,
    dateLabel: formatShortSlashDate(c.dateIso),
    slot: c.slot,
    isSide: Boolean(c.isSide),
    portions,
    weightGrams: grams,
    weightOz: oz
  }));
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
   VIEW 1: RECIPES SUMMARY CARDS
   ===================================================================== */
const PREP_CATEGORY_ORDER = {
  Breakfast: 0,
  Lunch: 1,
  Dinner: 2,
  Snack: 3
};

function getPrepCategoryRank(batch) {
  const cat = batch?.recipe?.category;
  if (cat && Object.prototype.hasOwnProperty.call(PREP_CATEGORY_ORDER, cat)) {
    return PREP_CATEGORY_ORDER[cat];
  }
  const slot = (batch?.containers || []).find(c => !c.isSide)?.slot;
  if (slot && Object.prototype.hasOwnProperty.call(PREP_CATEGORY_ORDER, slot)) {
    return PREP_CATEGORY_ORDER[slot];
  }
  return 4;
}

function sortPrepRecipeBatches(batches) {
  if (!Array.isArray(batches) || batches.length <= 1) return batches || [];

  const mains = [];
  const sides = [];

  batches.forEach(b => {
    const isSideBatch =
      b.recipe.category === "Side" ||
      (Array.isArray(b.containers) && b.containers.length > 0 && b.containers.every(c => c.isSide));
    if (isSideBatch) sides.push(b);
    else mains.push(b);
  });

  // Stable sort mains: Breakfast -> Lunch -> Dinner -> Snack -> other
  mains.sort((a, b) => getPrepCategoryRank(a) - getPrepCategoryRank(b));

  const mainIndexById = new Map(mains.map((m, idx) => [m.recipe.id, idx]));
  const mainById = new Map(mains.map(m => [m.recipe.id, m]));
  const sidesByParentId = new Map();
  const orphanSides = [];

  sides.forEach(sb => {
    const parentCounts = new Map();
    (sb.containers || []).forEach(c => {
      if (c.isSide && c.parentRecipeId && mainById.has(c.parentRecipeId)) {
        parentCounts.set(c.parentRecipeId, (parentCounts.get(c.parentRecipeId) || 0) + 1);
      }
    });

    let matchedParentId = null;

    if (parentCounts.size > 0) {
      matchedParentId = Array.from(parentCounts.entries())
        .sort((a, b) => {
          const aDinner = mainById.get(a[0])?.recipe?.category === "Dinner" ? 1 : 0;
          const bDinner = mainById.get(b[0])?.recipe?.category === "Dinner" ? 1 : 0;
          if (aDinner !== bDinner) return bDinner - aDinner;
          if (a[1] !== b[1]) return b[1] - a[1];
          return (mainIndexById.get(a[0]) ?? 999) - (mainIndexById.get(b[0]) ?? 999);
        })[0][0];
    } else {
      // Fallback: match via recipe.suggestedSideIds (preferring Dinner mains)
      const dinnerMatch = mains.find(
        m => m.recipe.category === "Dinner" && Array.isArray(m.recipe.suggestedSideIds) && m.recipe.suggestedSideIds.includes(sb.recipe.id)
      );
      const anyMatch = dinnerMatch || mains.find(
        m => Array.isArray(m.recipe.suggestedSideIds) && m.recipe.suggestedSideIds.includes(sb.recipe.id)
      );
      if (anyMatch) matchedParentId = anyMatch.recipe.id;
    }

    if (matchedParentId) {
      if (!sidesByParentId.has(matchedParentId)) sidesByParentId.set(matchedParentId, []);
      sidesByParentId.get(matchedParentId).push(sb);
    } else {
      orphanSides.push(sb);
    }
  });

  const ordered = [];
  let orphansInserted = false;

  mains.forEach(m => {
    const rank = getPrepCategoryRank(m);
    if (!orphansInserted && rank > PREP_CATEGORY_ORDER.Dinner && orphanSides.length) {
      ordered.push(...orphanSides);
      orphansInserted = true;
    }
    ordered.push(m);
    const attached = sidesByParentId.get(m.recipe.id);
    if (attached && attached.length) {
      ordered.push(...attached);
    }
  });

  if (!orphansInserted && orphanSides.length) {
    ordered.push(...orphanSides);
  }

  return ordered;
}

function renderPerRecipeView(batches, scopeKey) {
  const prefs = ensurePrepPrefs();
  const checkedStages = prefs.checkedByScope[scopeKey] || {};
  const showStickyNotes = Boolean(prefs.showRecipeStickyNotes);
  const sortedBatches = sortPrepRecipeBatches(batches);

  return sortedBatches.map(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;
    const rawLeftover = Math.max(0, batchTotalSrv - b.totalSrv);
    const leftoverSrv = rawLeftover > 0.02 ? Number(rawLeftover.toFixed(2)) : 0;
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const totalSteps = sched.items.length;
    const doneCount = sched.items.filter(it => Boolean(checkedStages[`${r.id}::${it.id}`])).length;
    const allDone = totalSteps > 0 && doneCount === totalSteps;
    const pct = totalSteps > 0 ? Math.round((doneCount / totalSteps) * 100) : 0;

    const initials = r.name.split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0]).join("").toUpperCase() || "MP";
    const batchText = `${mult}× batch (${Number(batchTotalSrv.toFixed(2))} srv)`;
    const leftoverText = leftoverSrv > 0 ? `${leftoverSrv} leftover srv` : "None";
    const timeText = formatDurationMin(sched.totalMin);

    return `
      <div
        class="prep-guide-card prep-recipe-card ${allDone ? "is-all-done" : ""}"
        role="button"
        tabindex="0"
        onclick="openRecipeDetail('${esc(r.id)}', { fromPrepGuide: true })"
        onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openRecipeDetail('${esc(r.id)}', { fromPrepGuide: true });}"
      >
        <div class="prep-recipe-top">
          <div class="prep-recipe-thumb ${r.imageUrl ? "has-photo" : ""}" aria-hidden="true">
            ${r.imageUrl ? `<img src="${esc(r.imageUrl)}" alt="" onerror="this.closest('.prep-recipe-thumb').classList.remove('has-photo'); this.remove();" />` : ""}
            <span>${esc(initials)}</span>
          </div>
          <div class="prep-recipe-title-col">
            <div class="prep-recipe-eyebrow">
              <span class="prep-recipe-cat-tag">${esc(r.category)}</span>
              <span class="prep-recipe-step-tag num ${allDone ? "is-done" : ""}">${allDone ? "✓ " : ""}${doneCount}/${totalSteps} done</span>
            </div>
            <h3 class="prep-recipe-title">${esc(r.name)}</h3>
          </div>
          <span class="prep-details-pill no-print">Details ›</span>
        </div>

        <ul class="prep-recipe-bullets num">
          <li>
            <span class="prep-bullet-dot"></span>
            <span class="prep-bullet-lbl">Batch</span>
            <span class="prep-bullet-val">${esc(batchText)}</span>
          </li>
          <li class="${leftoverSrv > 0 ? "is-leftover" : ""}">
            <span class="prep-bullet-dot"></span>
            <span class="prep-bullet-lbl">Leftovers</span>
            <span class="prep-bullet-val">${esc(leftoverText)}</span>
          </li>
          <li>
            <span class="prep-bullet-dot"></span>
            <span class="prep-bullet-lbl">Prep Time</span>
            <span class="prep-bullet-val">⏱ ${esc(timeText)}</span>
          </li>
        </ul>

        <div class="prep-recipe-progress" aria-hidden="true">
          <div class="prep-recipe-progress-fill ${allDone ? "is-done" : ""}" style="width:${pct}%;"></div>
        </div>

        ${showStickyNotes ? `
          <div class="prep-sticky-section" onclick="event.stopPropagation()">
            ${renderStageStickyNotesHtml({ stages, ingredients: r.ingredients, mult, scopeKey, recipeId: r.id, recipeName: r.name, showRecipeName: false })}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
}

/* =====================================================================
   BATCHED WAVES EDITING HANDLERS (ADD / REMOVE / REORDER / MOVE NOTES)
   ===================================================================== */
function mutateCustomBatchedLayout(mutator) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  if (!batches.length) return;
  const prefs = ensurePrepPrefs();
  const resolved = resolveBatchedKitchenPlan(
    batches,
    buildBatchStagesWithPortionLabel,
    prefs.customWavesByScope[scopeKey],
    app.autofillRules?.prepBatching
  );
  const layout = serializeWavesToCustomLayout(resolved.waves);

  const ok = mutator(layout);
  if (ok === false) return;

  prefs.customWavesByScope[scopeKey] = layout;
  persist();
  renderPortions();
}

function makeEditId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

window.batchedAddWave = function(insertIndex = null) {
  let addedAt = 0;
  mutateCustomBatchedLayout(layout => {
    const newWave = {
      id: makeEditId("wave"),
      sections: [{ id: makeEditId("sec"), stationKey: "mix", entryKeys: [] }]
    };
    const hasIdx = insertIndex !== null && insertIndex !== undefined && Number.isFinite(Number(insertIndex));
    if (hasIdx) {
      const clamped = Math.max(0, Math.min(layout.waves.length, Math.round(Number(insertIndex))));
      layout.waves.splice(clamped, 0, newWave);
      addedAt = clamped + 1;
    } else {
      layout.waves.push(newWave);
      addedAt = layout.waves.length;
    }
  });
  toast(`Added Wave ${addedAt}`);
};

window.batchedRemoveWave = function(waveId) {
  let movedToNum = 0;
  mutateCustomBatchedLayout(layout => {
    const idx = layout.waves.findIndex(w => w.id === waveId);
    if (idx === -1) return false;
    const wave = layout.waves[idx];
    const orphanKeys = wave.sections.flatMap(s => s.entryKeys);

    if (orphanKeys.length > 0) {
      if (layout.waves.length <= 1) {
        toast("Can't remove the only wave with sticky notes", true);
        return false;
      }
      const targetIdx = idx > 0 ? idx - 1 : 1;
      const targetWave = layout.waves[targetIdx];
      if (!targetWave.sections.length) {
        targetWave.sections.push({ id: makeEditId("sec"), stationKey: "mix", entryKeys: [] });
      }
      targetWave.sections[targetWave.sections.length - 1].entryKeys.push(...orphanKeys);
      movedToNum = targetIdx > idx ? idx + 1 : targetIdx + 1;
    } else if (layout.waves.length <= 1) {
      toast("Keep at least one wave", true);
      return false;
    }

    layout.waves.splice(idx, 1);
    return true;
  });
  if (movedToNum > 0) {
    toast(`Wave removed — notes moved to Wave ${movedToNum}`);
  }
};

window.batchedMoveWave = function(waveId, delta) {
  mutateCustomBatchedLayout(layout => {
    const idx = layout.waves.findIndex(w => w.id === waveId);
    const nextIdx = idx + Number(delta || 0);
    if (idx === -1 || nextIdx < 0 || nextIdx >= layout.waves.length) return false;
    const [moved] = layout.waves.splice(idx, 1);
    layout.waves.splice(nextIdx, 0, moved);
    return true;
  });
};

window.batchedAddSection = function(waveId) {
  mutateCustomBatchedLayout(layout => {
    const wave = layout.waves.find(w => w.id === waveId);
    if (!wave) return false;
    wave.sections.push({ id: makeEditId("sec"), stationKey: "mix", entryKeys: [] });
    return true;
  });
};

window.batchedRemoveSection = function(waveId, sectionId) {
  let movedNotes = false;
  mutateCustomBatchedLayout(layout => {
    const wave = layout.waves.find(w => w.id === waveId);
    if (!wave) return false;
    const sIdx = wave.sections.findIndex(s => s.id === sectionId);
    if (sIdx === -1) return false;
    const sec = wave.sections[sIdx];
    const orphanKeys = [...sec.entryKeys];

    if (orphanKeys.length > 0) {
      let fallback = wave.sections.find((s, i) => i !== sIdx);
      if (!fallback) {
        for (const otherWave of layout.waves) {
          if (otherWave.id === waveId) continue;
          if (otherWave.sections.length) {
            fallback = otherWave.sections[otherWave.sections.length - 1];
            break;
          }
        }
      }
      if (!fallback) {
        toast("Can't remove the only section with sticky notes", true);
        return false;
      }
      fallback.entryKeys.push(...orphanKeys);
      movedNotes = true;
    }

    wave.sections.splice(sIdx, 1);
    return true;
  });
  if (movedNotes) {
    toast("Section removed — notes moved to another section");
  }
};

window.batchedMoveSection = function(waveId, sectionId, delta) {
  mutateCustomBatchedLayout(layout => {
    const wave = layout.waves.find(w => w.id === waveId);
    if (!wave) return false;
    const idx = wave.sections.findIndex(s => s.id === sectionId);
    const nextIdx = idx + Number(delta || 0);
    if (idx === -1 || nextIdx < 0 || nextIdx >= wave.sections.length) return false;
    const [moved] = wave.sections.splice(idx, 1);
    wave.sections.splice(nextIdx, 0, moved);
    return true;
  });
};

function moveStickyNoteInLayout(masterKey, targetWaveId, targetSectionId, beforeMasterKey = null) {
  if (!masterKey) return;
  mutateCustomBatchedLayout(layout => {
    const targetWave = layout.waves.find(w => w.id === targetWaveId);
    const targetSec = targetWave?.sections.find(s => s.id === targetSectionId);
    if (!targetSec) return false;

    let found = false;
    layout.waves.forEach(w => {
      w.sections.forEach(s => {
        const i = s.entryKeys.indexOf(masterKey);
        if (i !== -1) {
          s.entryKeys.splice(i, 1);
          found = true;
        }
      });
    });
    if (!found) return false;

    if (beforeMasterKey) {
      const insertIdx = targetSec.entryKeys.indexOf(beforeMasterKey);
      if (insertIdx !== -1) {
        targetSec.entryKeys.splice(insertIdx, 0, masterKey);
        return true;
      }
    }
    targetSec.entryKeys.push(masterKey);
    return true;
  });
}

window.batchedSelectNoteForMove = function(e, masterKey) {
  if (e) e.stopPropagation();
  if (!batchedEditMode) return;
  movingNoteMasterKey = movingNoteMasterKey === masterKey ? null : masterKey;
  renderPortions();
};

window.batchedCancelNoteMove = function() {
  movingNoteMasterKey = null;
  renderPortions();
};

window.batchedMoveSelectedNoteTo = function(waveId, sectionId) {
  if (!movingNoteMasterKey) return;
  const key = movingNoteMasterKey;
  movingNoteMasterKey = null;
  moveStickyNoteInLayout(key, waveId, sectionId);
  toast("Moved sticky note");
};

window.batchedNoteDragStart = function(e, masterKey) {
  draggingNoteMasterKey = masterKey;
  if (e?.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", masterKey); } catch (_) {}
  }
  e?.currentTarget?.classList?.add("is-dragging");
};

window.batchedNoteDragEnd = function(e) {
  draggingNoteMasterKey = null;
  e?.currentTarget?.classList?.remove("is-dragging");
  document.querySelectorAll(".prep-batch-group.is-drop-target").forEach(el => el.classList.remove("is-drop-target"));
};

window.batchedSectionDragOver = function(e) {
  if (!batchedEditMode) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
  e.currentTarget?.classList?.add("is-drop-target");
};

window.batchedSectionDragLeave = function(e) {
  const el = e.currentTarget;
  if (el && !el.contains(e.relatedTarget)) {
    el.classList.remove("is-drop-target");
  }
};

window.batchedSectionDrop = function(e, waveId, sectionId) {
  if (!batchedEditMode) return;
  e.preventDefault();
  e.currentTarget?.classList?.remove("is-drop-target");
  const key = draggingNoteMasterKey || e.dataTransfer?.getData("text/plain");
  draggingNoteMasterKey = null;
  movingNoteMasterKey = null;
  if (key) moveStickyNoteInLayout(key, waveId, sectionId);
};

window.batchedNoteDragOver = function(e) {
  if (!batchedEditMode) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
};

window.batchedNoteDrop = function(e, waveId, sectionId, targetMasterKey) {
  if (!batchedEditMode) return;
  e.preventDefault();
  e.stopPropagation();
  document.querySelectorAll(".prep-batch-group.is-drop-target").forEach(el => el.classList.remove("is-drop-target"));
  const key = draggingNoteMasterKey || e.dataTransfer?.getData("text/plain");
  draggingNoteMasterKey = null;
  movingNoteMasterKey = null;
  if (key && key !== targetMasterKey) {
    moveStickyNoteInLayout(key, waveId, sectionId, targetMasterKey);
  }
};

window.batchedResetCustomWaves = function() {
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  delete prefs.customWavesByScope[scopeKey];
  movingNoteMasterKey = null;
  draggingNoteMasterKey = null;
  persist();
  renderPortions();
  toast("Reset to automatic waves");
};

/* =====================================================================
   VIEW 2: GUIDED KITCHEN WAVES (BATCHED VIEW — PREVIEW & EDIT MODES)
   ===================================================================== */
function renderBatchedView(batches, scopeKey) {
  const prefs = ensurePrepPrefs();
  const checkedStages = prefs.checkedByScope[scopeKey] || {};
  const checkedLabels = prefs.checkedLabelsByScope[scopeKey] || {};
  const customLayout = prefs.customWavesByScope[scopeKey] || null;
  const { waves: rawWaves, summary, isCustom } = resolveBatchedKitchenPlan(
    batches,
    buildBatchStagesWithPortionLabel,
    customLayout,
    app.autofillRules?.prepBatching
  );

  // In Preview mode, hide completely empty sections/waves so the view stays clean
  const waves = batchedEditMode
    ? rawWaves
    : rawWaves
        .map(w => ({ ...w, groups: w.groups.filter(g => g.entries.length > 0) }))
        .filter(w => w.groups.length > 0)
        .map((w, idx, arr) => ({ ...w, waveNum: idx + 1, totalWaves: arr.length }));

  if (!waves.length && !batchedEditMode) {
    return `
      <div class="ios-card prep-batch-empty no-print">
        No prep steps found for this meal plan yet.
      </div>
    `;
  }

  const allEntries = waves.flatMap(w => w.groups.flatMap(g => g.entries));
  const allKeys = allEntries.map(e => e.masterKey);
  const totalDone = allKeys.filter(k => Boolean(checkedStages[k])).length;
  const allComplete = allKeys.length > 0 && totalDone === allKeys.length;
  const selectedEntry = movingNoteMasterKey
    ? allEntries.find(e => e.masterKey === movingNoteMasterKey)
    : null;
  if (movingNoteMasterKey && !selectedEntry) movingNoteMasterKey = null;

  const renderInsertWaveDivider = (insertIdx, label = "+ Insert Wave") => `
    <div class="prep-insert-wave-divider no-print">
      <span class="prep-insert-wave-line" aria-hidden="true"></span>
      <button type="button" class="prep-insert-wave-btn" onclick="batchedAddWave(${insertIdx})">${label}</button>
      <span class="prep-insert-wave-line" aria-hidden="true"></span>
    </div>
  `;

  const rollupHtml = `
    <div class="ios-card prep-wave-rollup no-print">
      <div class="prep-wave-rollup-main">
        <div class="prep-wave-rollup-kicker">PREDICTED KITCHEN TIME</div>
        <div class="prep-wave-rollup-time num">
          <span>⏱ ~${formatDurationMin(summary.totalKitchenMin)}</span>
          ${summary.slowCookerMin > 0 ? `<span class="prep-wave-rollup-slow">+ 🍲 ${formatDurationMin(summary.slowCookerMin)} slow cooker</span>` : ""}
        </div>
      </div>
      <div class="prep-wave-rollup-pills">
        ${summary.cooksCount >= 2 ? `<span class="cat-pill num">👥 2 cooks</span>` : ""}
        <span class="cat-pill num">${waves.length} wave${waves.length === 1 ? "" : "s"}</span>
        <span class="cat-pill num">${summary.recipeCount} recipe${summary.recipeCount === 1 ? "" : "s"}</span>
        ${summary.timeSavedMin >= 5 ? `<span class="cat-pill num prep-wave-saved-pill">⚡ Saves ~${formatDurationMin(summary.timeSavedMin)}</span>` : ""}
        ${!batchedEditMode ? `<span class="cat-pill num ${allComplete ? "prep-done-pill" : ""}">${totalDone}/${allKeys.length} done</span>` : ""}
      </div>
    </div>
  `;

  const editBannerHtml = batchedEditMode ? `
    <div class="ios-card prep-edit-banner no-print ${selectedEntry ? "is-moving" : ""}">
      <div class="prep-edit-banner-text">
        ${selectedEntry
          ? `<strong>Moving:</strong> ${esc(selectedEntry.item.meta?.icon || "")} ${esc(selectedEntry.recipeName)} (Step #${selectedEntry.item.stepNum}) — tap <strong>Move Here</strong> on any section.`
          : `Drag sticky notes between sections or tap a note to move it. Insert, reorder, or remove waves and sections below.`}
      </div>
      <div class="prep-edit-banner-actions">
        ${selectedEntry ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedCancelNoteMove()">Cancel Move</button>` : ""}
        ${isCustom ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedResetCustomWaves()">Reset Auto</button>` : ""}
      </div>
    </div>
  ` : "";

  const topInsertWaveHtml = batchedEditMode ? renderInsertWaveDivider(0, "+ Add Wave Here") : "";

  const wavesHtml = waves.map((wave, wIdx) => {
    const waveKeys = wave.groups.flatMap(g => g.entries.map(e => e.masterKey));
    const waveDone = waveKeys.filter(k => Boolean(checkedStages[k])).length;
    const waveAllDone = !batchedEditMode && waveKeys.length > 0 && waveDone === waveKeys.length;

    const waveBlock = `
      <div class="prep-batch-section prep-wave-section ${waveAllDone ? "is-wave-done" : ""} ${batchedEditMode ? "is-edit-mode" : ""}">
        <div class="prep-wave-header no-print">
          <div class="prep-wave-eyebrow-row">
            <span class="prep-wave-num-pill num">Wave ${wave.waveNum}</span>
            ${wave.estMin > 0 ? `<span class="cat-pill num">⏱ ~${formatDurationMin(wave.estMin)}</span>` : (batchedEditMode ? `<span class="cat-pill num">⏱ 0m</span>` : "")}
          </div>
          ${batchedEditMode ? `
            <div class="prep-wave-edit-controls">
              <button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedMoveWave('${esc(wave.id)}', -1)" ${wIdx === 0 ? "disabled" : ""} title="Move wave up" aria-label="Move wave up">↑</button>
              <button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedMoveWave('${esc(wave.id)}', 1)" ${wIdx === waves.length - 1 ? "disabled" : ""} title="Move wave down" aria-label="Move wave down">↓</button>
              <button type="button" class="btn btn-xs btn-tint-blue" onclick="batchedAddSection('${esc(wave.id)}')">+ Section</button>
              <button type="button" class="btn btn-xs btn-danger-tint" onclick="batchedRemoveWave('${esc(wave.id)}')" title="Remove wave" aria-label="Remove wave">✕</button>
            </div>
          ` : ""}
        </div>

        <div class="stack" style="gap:10px;">
          ${wave.groups.length ? wave.groups.map((grp, gIdx) => {
            const keys = grp.entries.map(e => e.masterKey);
            const doneCount = keys.filter(k => Boolean(checkedStages[k])).length;
            const allDone = !batchedEditMode && keys.length > 0 && doneCount === keys.length;
            const containsSelected = Boolean(movingNoteMasterKey && keys.includes(movingNoteMasterKey));
            const showMoveHere = Boolean(batchedEditMode && movingNoteMasterKey && !containsSelected);

            const dropAttrs = batchedEditMode
              ? `ondragover="batchedSectionDragOver(event)" ondragleave="batchedSectionDragLeave(event)" ondrop="batchedSectionDrop(event, '${esc(wave.id)}', '${esc(grp.id)}')"`
              : "";

            return `
              <div class="prep-guide-card prep-batch-group ${allDone ? "is-all-done" : ""} ${batchedEditMode ? "is-edit-mode" : ""}" ${dropAttrs}>
                <div class="prep-batch-group-head">
                  <div class="prep-batch-chips-row">
                    <span class="prep-section-num-pill num">Section ${gIdx + 1}</span>
                    ${grp.estMin > 0 ? `<span class="cat-pill num">⏱ ~${formatDurationMin(grp.estMin)}</span>` : (batchedEditMode ? `<span class="cat-pill num">⏱ 0m</span>` : "")}
                    <span class="cat-pill num">${grp.recipeCount} recipe${grp.recipeCount === 1 ? "" : "s"}</span>
                    ${grp.totalQtyText ? `<span class="cat-pill num prep-batch-qty-pill">Total: ${esc(grp.totalQtyText)}</span>` : ""}
                    ${!batchedEditMode ? `<span class="cat-pill num ${allDone ? "prep-done-pill" : ""}">${doneCount}/${keys.length} done</span>` : ""}
                  </div>
                  ${batchedEditMode ? `
                    <div class="prep-section-edit-controls no-print">
                      ${showMoveHere ? `<button type="button" class="btn btn-xs btn-blue prep-move-here-btn" onclick="batchedMoveSelectedNoteTo('${esc(wave.id)}', '${esc(grp.id)}')">+ Move Here</button>` : ""}
                      <button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedMoveSection('${esc(wave.id)}', '${esc(grp.id)}', -1)" ${gIdx === 0 ? "disabled" : ""} title="Move section up" aria-label="Move section up">↑</button>
                      <button type="button" class="btn btn-xs btn-ghost-pill" onclick="batchedMoveSection('${esc(wave.id)}', '${esc(grp.id)}', 1)" ${gIdx === wave.groups.length - 1 ? "disabled" : ""} title="Move section down" aria-label="Move section down">↓</button>
                      <button type="button" class="btn btn-xs btn-danger-tint" onclick="batchedRemoveSection('${esc(wave.id)}', '${esc(grp.id)}')" title="Remove section" aria-label="Remove section">✕</button>
                    </div>
                  ` : ""}
                </div>

                ${grp.entries.length ? `
                  <div class="sticky-notes-grid">
                    ${grp.entries.map(entry => renderSingleStickyNoteHtml({
                      item: entry.item,
                      ingMap: entry.ingMap,
                      mult: entry.mult,
                      scopeKey,
                      recipeId: entry.recipeId,
                      recipeName: entry.recipeName,
                      showRecipeName: true,
                      checkedStages,
                      checkedLabels,
                      editable: batchedEditMode,
                      isSelected: batchedEditMode && entry.masterKey === movingNoteMasterKey,
                      waveId: wave.id,
                      sectionId: grp.id
                    })).join("")}
                  </div>
                ` : `
                  <div class="prep-empty-drop-hint">
                    ${showMoveHere
                      ? `<button type="button" class="btn btn-xs btn-blue" onclick="batchedMoveSelectedNoteTo('${esc(wave.id)}', '${esc(grp.id)}')">+ Move Selected Note Here</button>`
                      : `Drop sticky notes here`}
                  </div>
                `}
              </div>
            `;
          }).join("") : `
            <div class="prep-empty-wave-hint">
              <span>No sections in this wave yet.</span>
              <button type="button" class="btn btn-xs btn-tint-blue" onclick="batchedAddSection('${esc(wave.id)}')">+ Add Section</button>
            </div>
          `}
        </div>
      </div>
    `;

    const afterDivider = batchedEditMode
      ? renderInsertWaveDivider(wIdx + 1, wIdx === waves.length - 1 ? "+ Add Wave Here" : "+ Insert Wave")
      : "";

    return `${waveBlock}${afterDivider}`;
  }).join("");

  return `${rollupHtml}${editBannerHtml}${topInsertWaveHtml}${wavesHtml}`;
}

/* =====================================================================
   MAIN PREP GUIDE RENDERER
   ===================================================================== */
export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  const mode = getPrepViewMode();
  const prefs = ensurePrepPrefs();
  const scopeKey = getActiveBatchRange().key;
  const stickyToggleBtn = document.getElementById("portions-sticky-toggle-btn");
  const batchedModeSeg = document.getElementById("portions-batched-mode-seg");

  document.querySelectorAll("#portions-view-seg .ios-seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });

  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    stickyToggleBtn?.classList.add("hidden");
    batchedModeSeg?.classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  const contentEl = document.getElementById("portions-content");
  contentEl.classList.remove("hidden");

  if (stickyToggleBtn) {
    if (mode === "per_recipe") {
      const showing = Boolean(prefs.showRecipeStickyNotes);
      stickyToggleBtn.classList.remove("hidden");
      stickyToggleBtn.classList.toggle("is-on", showing);
      stickyToggleBtn.setAttribute("aria-checked", showing ? "true" : "false");
    } else {
      stickyToggleBtn.classList.add("hidden");
    }
  }

  if (batchedModeSeg) {
    if (mode === "batched") {
      batchedModeSeg.classList.remove("hidden");
      batchedModeSeg.querySelectorAll(".ios-seg-btn").forEach(btn => {
        const want = batchedEditMode ? "edit" : "preview";
        btn.classList.toggle("active", btn.dataset.edit === want);
      });
    } else {
      batchedModeSeg.classList.add("hidden");
    }
  }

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

  if (item.station === "portion_label") {
    const labels = Array.isArray(item.portionLabels) ? item.portionLabels : [];
    const total = labels.length;
    fullStep = `Weigh & label ${total} container${total === 1 ? "" : "s"}`;
    const weightLines = formatPortionWeightSummaryLines(labels);
    if (weightLines.length) {
      ingredientsText = weightLines.join("\n");
    }
  } else if (fullStep) {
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
  if (mode === "batched") {
    const scopeKey = getActiveBatchRange().key;
    const customLayout = ensurePrepPrefs().customWavesByScope[scopeKey] || null;
    const { waves } = resolveBatchedKitchenPlan(
      batches,
      buildBatchStagesWithPortionLabel,
      customLayout,
      app.autofillRules?.prepBatching
    );
    const ordered = waves.flatMap(w => w.groups.flatMap(g => g.entries));
    return ordered.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
  }

  const allEntries = [];
  sortPrepRecipeBatches(batches).forEach(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);
    const ingMap = new Map((r.ingredients || []).filter(Boolean).map(i => [i.id, i]));

    sched.items.forEach(item => {
      allEntries.push({
        recipeName: r.name,
        mult,
        item,
        ingMap
      });
    });
  });

  return allEntries.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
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
        // Share only `files` (no `title`/`text`) so iOS Save to Files doesn't also save a .txt file
        await navigator.share({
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

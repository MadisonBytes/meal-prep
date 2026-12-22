import { MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { app, getActiveSession, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName } from "./calendar.js";
import { batchDemandForScope } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, formatRecipeIngredientAmount, renderSingleStickyNoteHtml, renderStageStickyNotesHtml, renderStagesViewHtml } from "./stages.js";
import { refreshOpenRecipeDetail } from "./recipes.js";
import { buildStickyNotesPdfBlob } from "./prep-pdf.js";
import { buildBatchedKitchenPlan, buildBatchedKitchenWaves } from "./batch-waves.js";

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

  return `${rollupHtml}${wavesHtml}`;
}

/* =====================================================================
   VIEW 2: GUIDED KITCHEN WAVES (BATCHED VIEW)
   ===================================================================== */
function renderBatchedView(batches, scopeKey) {
  const checkedStages = ensurePrepPrefs().checkedByScope[scopeKey] || {};
  const checkedLabels = ensurePrepPrefs().checkedLabelsByScope[scopeKey] || {};
  const { waves, summary } = buildBatchedKitchenPlan(batches, buildBatchStagesWithPortionLabel);

  if (!waves.length) {
    return `
      <div class="ios-card prep-batch-empty no-print">
        No prep steps found for this meal plan yet.
      </div>
    `;
  }

  const allKeys = waves.flatMap(w => w.groups.flatMap(g => g.entries.map(e => e.masterKey)));
  const totalDone = allKeys.filter(k => Boolean(checkedStages[k])).length;
  const allComplete = allKeys.length > 0 && totalDone === allKeys.length;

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
        <span class="cat-pill num">${summary.waveCount} wave${summary.waveCount === 1 ? "" : "s"}</span>
        <span class="cat-pill num">${summary.recipeCount} recipe${summary.recipeCount === 1 ? "" : "s"}</span>
        ${summary.timeSavedMin >= 5 ? `<span class="cat-pill num prep-wave-saved-pill">⚡ Saves ~${formatDurationMin(summary.timeSavedMin)}</span>` : ""}
        <span class="cat-pill num ${allComplete ? "prep-done-pill" : ""}">${totalDone}/${allKeys.length} done</span>
      </div>
    </div>
  `;

  const wavesHtml = waves.map(wave => {
    const waveKeys = wave.groups.flatMap(g => g.entries.map(e => e.masterKey));
    const waveDone = waveKeys.filter(k => Boolean(checkedStages[k])).length;
    const waveAllDone = waveKeys.length > 0 && waveDone === waveKeys.length;

    return `
      <div class="prep-batch-section prep-wave-section ${waveAllDone ? "is-wave-done" : ""}">
        <div class="prep-wave-header no-print">
          <div style="min-width:0; flex:1;">
            <div class="prep-wave-eyebrow-row">
              <span class="prep-wave-num-pill num">Wave ${wave.waveNum}</span>
              ${wave.estMin > 0 ? `<span class="cat-pill num">⏱ ~${formatDurationMin(wave.estMin)}</span>` : ""}
              ${(wave.badges || []).map(b => `<span class="cat-pill prep-wave-cap-pill">${esc(b)}</span>`).join("")}
              <span class="cat-pill num ${waveAllDone ? "prep-done-pill" : ""}">${waveDone}/${waveKeys.length} done</span>
            </div>
            <div class="prep-wave-title">${esc(wave.phaseTitle)}</div>
            ${wave.subtitle ? `<div class="prep-wave-sub">${esc(wave.subtitle)}</div>` : ""}
          </div>
          <button type="button" class="btn btn-xs ${waveAllDone ? "btn-tint-green" : "btn-ghost-pill"}" onclick="toggleBatchGroupCheck('${esc(waveKeys.join("||"))}')">
            ${waveAllDone ? "✓ Wave Done" : "Check Wave"}
          </button>
        </div>

        <div class="stack" style="gap:10px;">
          ${wave.groups.map(grp => {
            const keys = grp.entries.map(e => e.masterKey);
            const doneCount = keys.filter(k => Boolean(checkedStages[k])).length;
            const allDone = keys.length > 0 && doneCount === keys.length;
            return `
              <div class="prep-guide-card prep-batch-group ${allDone ? "is-all-done" : ""}" style="border-left: 4px solid ${grp.meta.color};">
                <div class="prep-batch-group-head">
                  <div style="min-width:0; flex:1;">
                    <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:3px;">
                      <span class="stage-station-badge" style="background:${grp.meta.bg}; color:${grp.meta.text}; border-color:${grp.meta.color}33;">
                        <span>${grp.meta.icon}</span><span>${esc(grp.meta.label)}</span>
                      </span>
                      <span class="cat-pill num">${grp.recipeCount} recipe${grp.recipeCount === 1 ? "" : "s"}</span>
                      ${grp.totalQtyText ? `<span class="cat-pill num prep-batch-qty-pill">Total: ${esc(grp.totalQtyText)}</span>` : ""}
                      <span class="cat-pill num ${allDone ? "prep-done-pill" : ""}">${doneCount}/${keys.length} done</span>
                    </div>
                    <h3 style="margin:0; font-size:17px; font-weight:800;">${esc(grp.title)}</h3>
                    ${grp.subtitle ? `<div class="prep-batch-group-sub">${esc(grp.subtitle)}</div>` : ""}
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
    `;
  }).join("");

  return `${rollupHtml}${wavesHtml}`;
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
  if (mode === "batched") {
    const waves = buildBatchedKitchenWaves(batches, buildBatchStagesWithPortionLabel);
    const ordered = waves.flatMap(w => w.groups.flatMap(g => g.entries));
    return ordered.map(e => buildStickyNotePdfItem(e.item, e.ingMap, e.mult, e.recipeName));
  }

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

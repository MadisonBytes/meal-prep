import { DAY_NAMES, MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { formatHumanDate, getDowIndex } from "./dates.js";
import { app, persist } from "./state.js";
import { getActiveBatchRange, renderScopeBar } from "./navigation.js";
import { displayPersonName, macrosForPortions } from "./calendar.js";
import { batchDemandForScope, readoutFor, toNorm } from "./grocery.js";
import { computeStageSchedule, formatDurationMin, getPrepStageMeta, renderPortionLabelsHtml, renderStagesViewHtml, shortStageLabel } from "./stages.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE
   - View 1: Per-Recipe Breakdown (Name, Directions, Mini Gantt + Portion & Label)
   - View 2: Master Gantt Chart (All stages across meals, checkable & repositionable)
   ===================================================================== */
const collapsedPrepIds = new Set();
let selectedMasterKey = null;

const RECIPE_ACCENTS = [
  "#007aff", "#10b981", "#8b5cf6", "#f97316", "#ec4899", "#0d9488", "#eab308", "#ef4444"
];

function ensurePrepPrefs() {
  if (!app.prepPrefs || typeof app.prepPrefs !== "object") {
    app.prepPrefs = { viewMode: "per_recipe", checkedByScope: {}, overridesByScope: {}, checkedLabelsByScope: {} };
  }
  if (!app.prepPrefs.checkedByScope) app.prepPrefs.checkedByScope = {};
  if (!app.prepPrefs.overridesByScope) app.prepPrefs.overridesByScope = {};
  if (!app.prepPrefs.checkedLabelsByScope) app.prepPrefs.checkedLabelsByScope = {};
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

window.togglePrepCard = function(recipeId) {
  if (collapsedPrepIds.has(recipeId)) collapsedPrepIds.delete(recipeId);
  else collapsedPrepIds.add(recipeId);
  renderPortions();
};

window.toggleAllPrepCards = function() {
  const batches = batchDemandForScope();
  const anyCollapsed = batches.some(b => collapsedPrepIds.has(b.recipe.id));
  collapsedPrepIds.clear();
  if (!anyCollapsed) {
    batches.forEach(b => collapsedPrepIds.add(b.recipe.id));
  }
  renderPortions();
};

window.togglePortionLabelCheck = function(scopeKey, labelKey) {
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedLabelsByScope, scopeKey);
  if (map[labelKey]) delete map[labelKey];
  else map[labelKey] = true;
  persist();
  renderPortions();
};

export function renderStagesListHtml(stages, ingredients = [], mult = 1, idPrefix = "stages") {
  return renderStagesViewHtml({ idPrefix, stages, ingredients, mult, defaultView: "gantt" });
}

/* =====================================================================
   BUILD PER-BATCH STAGES WITH FINAL "PORTION & LABEL" STAGE
   ===================================================================== */
function buildBatchPortionLabels(batch) {
  const r = batch.recipe;
  const srv = r.servings > 0 ? r.servings : 1;
  const slotOrder = new Map(MEAL_SLOTS.map((s, i) => [s, i]));
  const sorted = [...(batch.containers || [])].sort((a, b) => {
    if (a.dateIso !== b.dateIso) return a.dateIso.localeCompare(b.dateIso);
    const sa = slotOrder.get(a.slot) ?? 99;
    const sb = slotOrder.get(b.slot) ?? 99;
    if (sa !== sb) return sa - sb;
    return a.pk.localeCompare(b.pk);
  });

  return sorted.map((c, idx) => {
    const grams = r.totalWeightGrams > 0
      ? Math.round(r.totalWeightGrams * (c.portions / srv))
      : 0;
    const oz = grams > 0 ? Number((grams / 28.3495).toFixed(1)) : 0;
    const dow = DAY_NAMES[getDowIndex(c.dateIso)]?.slice(0, 3) || "";
    return {
      labelKey: `${r.id}__${c.dateIso}__${c.slot}__${c.pk}__${idx}`,
      person: displayPersonName(c.pk),
      pk: c.pk,
      dateIso: c.dateIso,
      dateLabel: `${dow}, ${formatHumanDate(c.dateIso)}`,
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

  // Find leaf stages (stages not depended on by any other stage) so Portion & Label happens after all cooking finishes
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
  const p1n = displayPersonName("p1");
  const p2n = displayPersonName("p2");

  return batches.map(b => {
    const r = b.recipe;
    const isExpanded = !collapsedPrepIds.has(r.id);
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;
    const { stages, portionLabels } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);

    const batchIngHtml = (r.ingredients || []).map(ing => {
      const norm = toNorm((Number(ing.qty) || 0) * mult, ing.unit);
      return `<li><strong>${esc(ing.name)}:</strong> <span class="num">${esc(readoutFor(norm.family, norm.amount, ing.name))}</span></li>`;
    }).join("");

    const renderPersonSplit = (pk, label, personSrv, containerCount) => {
      const m = macrosForPortions(r.id, personSrv);
      const perContainerWeight = (r.totalWeightGrams > 0 && containerCount > 0)
        ? Math.round(((r.totalWeightGrams * (personSrv / srv)) / containerCount))
        : 0;

      return `
        <div class="portion-person-card ${pk}">
          <div style="display:flex; justify-content:space-between; align-items:baseline;">
            <strong style="font-size:15px;">${esc(label)}</strong>
            <span class="cat-pill num">${containerCount} container${containerCount === 1 ? "" : "s"}</span>
          </div>
          <div class="num" style="font-size:13px; font-weight:700; color:var(--text-secondary);">
            ${Number(personSrv.toFixed(2))} total srv • ${Math.round(m.calories)} kcal • ${Math.round(m.protein)}g P
          </div>
          ${perContainerWeight > 0 ? `
            <div class="num" style="font-size:12px; color:var(--text-muted);">
              Avg per container: ~${perContainerWeight} g (${Number((perContainerWeight / 28.3495).toFixed(1))} oz)
            </div>
          ` : ""}
        </div>
      `;
    };

    return `
      <div class="prep-guide-card ${isExpanded ? "is-expanded" : "is-collapsed"}">
        <div class="prep-card-header" onclick="togglePrepCard('${esc(r.id)}')" role="button" tabindex="0" aria-expanded="${isExpanded}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();togglePrepCard('${esc(r.id)}');}">
          <div style="min-width:0; flex:1;">
            <div style="display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-bottom:4px;">
              <span class="cat-pill">${esc(r.category)}</span>
              <span class="cat-pill num">${mult}× batch (${Number(batchTotalSrv.toFixed(2))} srv${Math.abs(batchTotalSrv - b.totalSrv) > 0.02 ? ` • ${Number(b.totalSrv.toFixed(2))} scheduled` : ""})</span>
              <span class="cat-pill num">⏱ ${formatDurationMin(sched.totalMin)}</span>
            </div>
            <h3 style="margin:0; font-size:19px; font-weight:800;">${esc(r.name)}</h3>
          </div>
          <div class="prep-card-header-actions no-print">
            <button type="button" class="btn btn-sm btn-tint-blue" onclick="event.stopPropagation(); openRecipeDetail('${esc(r.id)}')">Full Recipe</button>
            <span class="prep-chevron ${isExpanded ? "open" : ""}" aria-hidden="true">▾</span>
          </div>
        </div>

        <div class="portion-person-grid">
          ${renderPersonSplit("p1", p1n, b.p1Srv, b.p1Count)}
          ${renderPersonSplit("p2", p2n, b.p2Srv, b.p2Count)}
        </div>

        ${isExpanded ? `
          <div class="prep-expanded-details">
            <div class="prep-sub-block">
              <div class="prep-sub-title">Total Batch Ingredients to Cook</div>
              <ul class="batch-ing-list">${batchIngHtml || "<li>No ingredients listed.</li>"}</ul>
            </div>

            ${r.steps ? `
              <div class="prep-sub-block">
                <div class="prep-sub-title">Directions</div>
                <div style="font-size:13.5px; white-space:pre-line; line-height:1.5; color:var(--text-primary);">${esc(r.steps)}</div>
              </div>
            ` : ""}

            <div class="prep-sub-block">
              <div class="prep-sub-title">Mini Gantt Chart &amp; Steps (Incl. Final Portion &amp; Label)</div>
              ${renderStagesViewHtml({ idPrefix: `prep_${r.id}`, stages, ingredients: r.ingredients, mult, defaultView: "gantt", scopeKey })}
            </div>

            ${portionLabels.length ? `
              <div class="prep-sub-block">
                <div class="prep-sub-title">🏷️ Final Stage: Weigh &amp; Label Containers (${portionLabels.length})</div>
                ${renderPortionLabelsHtml(portionLabels, scopeKey)}
              </div>
            ` : ""}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");
}

/* =====================================================================
   VIEW 2: MASTER GANTT CHART (ALL MEALS, CHECKABLE & REPOSITIONABLE)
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

  const items = [];
  let seq = 0;

  batches.forEach((b, bIdx) => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const recipeColor = RECIPE_ACCENTS[bIdx % RECIPE_ACCENTS.length];
    const { stages } = buildBatchStagesWithPortionLabel(b);
    const sched = computeStageSchedule(stages);

    sched.items.forEach(st => {
      const masterKey = `${r.id}::${st.id}`;
      const ov = overridesMap[masterKey] || {};
      const startMin = Number.isFinite(Number(ov.startMin)) ? Math.max(0, Math.round(Number(ov.startMin))) : st.startMin;
      const durationMin = st.durationMin;
      const order = Number.isFinite(Number(ov.order)) ? Number(ov.order) : seq;
      items.push({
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
        startMin,
        durationMin,
        endMin: startMin + durationMin,
        masterDeps: (st.dependsOn || []).map(depId => `${r.id}::${depId}`),
        defaultOrder: seq,
        order,
        checked: Boolean(checkedMap[masterKey]),
        hasCustomStart: Number.isFinite(Number(ov.startMin))
      });
      seq++;
    });
  });

  items.sort((a, b) => (a.order - b.order) || (a.defaultOrder - b.defaultOrder));
  items.forEach((it, idx) => { it.rowIndex = idx; });

  const totalMin = Math.max(15, ...items.map(i => i.endMin));
  const step = chooseMasterTickInterval(totalMin);
  const ticks = [0];
  for (let t = step; t < totalMin; t += step) ticks.push(t);
  if (ticks[ticks.length - 1] !== totalMin) ticks.push(totalMin);

  const doneCount = items.filter(i => i.checked).length;
  const hasOverrides = Object.keys(overridesMap).length > 0;

  return { items, totalMin, ticks, doneCount, hasOverrides };
}

window.toggleMasterStageCheck = function(e, masterKey) {
  if (e) e.stopPropagation();
  const scopeKey = getActiveBatchRange().key;
  const prefs = ensurePrepPrefs();
  const map = getScopeMap(prefs.checkedByScope, scopeKey);
  if (map[masterKey]) delete map[masterKey];
  else map[masterKey] = true;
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
  persist();
  renderPortions();
  toast("Reset stage positions");
};

window.selectMasterStage = function(masterKey) {
  selectedMasterKey = selectedMasterKey === masterKey ? null : masterKey;
  renderPortions();
};

window.nudgeMasterStageStart = function(masterKey, deltaMin) {
  const scopeKey = getActiveBatchRange().key;
  const batches = batchDemandForScope();
  const model = buildMasterGanttModel(batches, scopeKey);
  const item = model.items.find(i => i.masterKey === masterKey);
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

function renderMasterGanttView(batches, scopeKey) {
  const model = buildMasterGanttModel(batches, scopeKey);
  const { items, totalMin, ticks, doneCount } = model;
  if (!items.length) {
    return `<div class="ios-card" style="text-align:center; padding:28px; color:var(--text-muted);">No prep stages scheduled yet.</div>`;
  }

  const pctDone = Math.round((doneCount / items.length) * 100);
  const itemByKey = new Map(items.map(it => [it.masterKey, it]));

  const ROW_H = 50;
  const SVG_H = items.length * ROW_H;

  // Build SVG dependency connectors for same-recipe dependencies
  const connectorPaths = [];
  items.forEach((target, targetIdx) => {
    target.masterDeps.forEach(depKey => {
      const src = itemByKey.get(depKey);
      if (!src) return;
      const srcIdx = src.rowIndex;
      const x1 = Math.max(8, Math.min(992, (src.endMin / totalMin) * 1000));
      const y1 = srcIdx * ROW_H + ROW_H / 2;
      const x2 = Math.max(8, Math.min(992, (target.startMin / totalMin) * 1000));
      const y2 = targetIdx * ROW_H + ROW_H / 2;
      const midX = x2 > x1 + 14 ? (x1 + x2) / 2 : x1 + 10;
      const goingDown = y2 >= y1;
      const curve = goingDown ? 6 : -6;
      const path = (Math.abs(x2 - x1) < 12)
        ? `M ${x1} ${y1} L ${x1 + 8} ${y1} Q ${x1 + 14} ${y1} ${x1 + 14} ${y1 + curve} L ${x1 + 14} ${y2 - curve} Q ${x1 + 14} ${y2} ${x1 + 8} ${y2} L ${x2} ${y2}`
        : `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`;
      const strokeOpacity = (src.checked && target.checked) ? "0.22" : "0.52";
      connectorPaths.push(`
        <path d="${path}" fill="none" stroke="${src.recipeColor}" stroke-opacity="${strokeOpacity}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="${x2}" cy="${y2}" r="3" fill="${src.recipeColor}" fill-opacity="${strokeOpacity}" />
      `);
    });
  });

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
    return `<span class="mg-legend-pill"><span class="mg-recipe-dot" style="background:${c};"></span>${esc(b.recipe.name)}</span>`;
  }).join("");

  const rowsHtml = items.map(it => {
    const leftPct = (it.startMin / totalMin) * 100;
    const rawWidthPct = (it.durationMin / totalMin) * 100;
    const widthPct = Math.max(5.5, Math.min(100 - leftPct, rawWidthPct));
    const isSel = selectedMasterKey === it.masterKey;
    const shortTxt = shortStageLabel(it, it.meta);
    const barLabelInside = widthPct >= 18;

    return `
      <div class="mg-row ${it.checked ? "is-done" : ""} ${isSel ? "is-selected" : ""}" data-master-key="${esc(it.masterKey)}">
        <div class="mg-row-label" onclick="selectMasterStage('${esc(it.masterKey)}')">
          <button type="button" class="mg-check-btn ${it.checked ? "checked" : ""}" onclick="toggleMasterStageCheck(event, '${esc(it.masterKey)}')" aria-label="${it.checked ? "Uncheck" : "Check off"} ${esc(it.meta.label)}">
            ${it.checked ? "✓" : ""}
          </button>
          <div class="mg-label-text">
            <div class="mg-label-top">
              <span class="mg-recipe-dot" style="background:${it.recipeColor};" title="${esc(it.recipeName)}"></span>
              <span class="mg-stage-name">${it.meta.icon} ${esc(it.meta.label)}</span>
              ${it.hasCustomStart ? `<span class="mg-moved-dot" title="Custom start time">•</span>` : ""}
            </div>
            <div class="mg-label-sub" title="${esc(it.recipeName)} — ${esc(it.instruction)}">${esc(it.recipeName)}: ${esc(shortTxt)}</div>
          </div>
        </div>
        <div class="mg-track" data-total-min="${totalMin}">
          ${gridLinesHtml}
          <div class="mg-bar ${it.checked ? "is-done" : ""}"
               data-start-min="${it.startMin}"
               data-duration-min="${it.durationMin}"
               onpointerdown="startMasterBarDrag(event, '${esc(it.masterKey)}')"
               style="left:${leftPct.toFixed(2)}%; width:${widthPct.toFixed(2)}%; background:${it.meta.bg}; border-color:${it.meta.color}; color:${it.meta.text};"
               title="${esc(it.recipeName)} • ${esc(it.meta.label)} (${formatDurationMin(it.startMin)}–${formatDurationMin(it.endMin)}) — drag to move">
            <span class="gantt-bar-accent" style="background:${it.recipeColor};"></span>
            ${barLabelInside ? `<span class="gantt-bar-text num">${it.meta.icon} ${formatDurationMin(it.durationMin)}</span>` : ""}
            <span class="mg-bar-drag-time hidden num"></span>
          </div>
          ${!barLabelInside ? `<span class="gantt-bar-outside-lbl num" style="left:calc(${(leftPct + widthPct).toFixed(2)}% + 4px); color:${it.meta.text};">${formatDurationMin(it.durationMin)}</span>` : ""}
        </div>
      </div>
    `;
  }).join("");

  const selItem = selectedMasterKey ? itemByKey.get(selectedMasterKey) : null;
  let inspectorHtml = "";
  if (selItem) {
    const ingMap = new Map((selItem.ingredients || []).filter(Boolean).map(i => [i.id, i]));
    const stageIngs = (selItem.ingredientIds || []).map(id => ingMap.get(id)).filter(Boolean);
    const ingChipsHtml = stageIngs.length ? `
      <div class="stage-ing-chips">
        ${stageIngs.map(ing => {
          const norm = toNorm((Number(ing.qty) || 0) * selItem.batchMult, ing.unit);
          const amt = (Number(ing.qty) > 0) ? readoutFor(norm.family, norm.amount, ing.name) : "";
          return `<span class="stage-ing-chip"><strong>${esc(ing.name)}</strong>${amt ? ` <span class="num stage-ing-amt">${esc(amt)}</span>` : ""}</span>`;
        }).join("")}
      </div>
    ` : "";

    inspectorHtml = `
      <div class="mg-inspector-card" style="border-left-color:${selItem.recipeColor};">
        <div class="mg-inspector-head">
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0;">
            <span class="mg-recipe-badge" style="background:${selItem.recipeColor}1a; color:${selItem.recipeColor}; border-color:${selItem.recipeColor}44;">${esc(selItem.recipeName)}</span>
            <span class="stage-station-badge" style="background:${selItem.meta.bg}; color:${selItem.meta.text}; border-color:${selItem.meta.color}33;">
              <span>${selItem.meta.icon}</span><span>${esc(selItem.meta.label)}</span>
            </span>
            <span class="gantt-time-window num">${formatDurationMin(selItem.startMin)} – ${formatDurationMin(selItem.endMin)} (${formatDurationMin(selItem.durationMin)})</span>
          </div>
          <button type="button" class="btn btn-xs" onclick="selectMasterStage('${esc(selItem.masterKey)}')" aria-label="Close">✕</button>
        </div>

        ${selItem.instruction ? `<div class="stage-step-text">${esc(selItem.instruction)}</div>` : ""}
        ${selItem.portionLabels?.length ? renderPortionLabelsHtml(selItem.portionLabels, scopeKey) : ""}
        ${ingChipsHtml}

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
            <span class="mg-pos-lbl">Row &amp; Status</span>
            <div class="mg-pos-controls">
              <button type="button" class="btn btn-xs" ${selItem.rowIndex === 0 ? "disabled" : ""} onclick="moveMasterStageRow('${esc(selItem.masterKey)}', -1)">↑ Up</button>
              <button type="button" class="btn btn-xs" ${selItem.rowIndex === items.length - 1 ? "disabled" : ""} onclick="moveMasterStageRow('${esc(selItem.masterKey)}', 1)">↓ Down</button>
              <button type="button" class="btn btn-xs ${selItem.checked ? "btn-tint-green" : "btn-blue"}" onclick="toggleMasterStageCheck(event, '${esc(selItem.masterKey)}')">
                ${selItem.checked ? "✓ Done" : "Mark Done"}
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="ios-card mg-card">
      <div class="mg-top-bar">
        <div class="mg-progress-info">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <strong class="num" style="font-size:14.5px;">Master Prep Timeline • ⏱ ${formatDurationMin(totalMin)}</strong>
            <span class="mg-done-pill num ${doneCount === items.length ? "all-done" : ""}">${doneCount} / ${items.length} done (${pctDone}%)</span>
          </div>
          <div class="mg-progress-track">
            <div class="mg-progress-fill" style="width:${pctDone}%;"></div>
          </div>
        </div>
        <div class="mg-legend-row">${legendHtml}</div>
      </div>

      <div class="gantt-board mg-board">
        <div class="gantt-header-row mg-header-row">
          <div class="gantt-corner-lbl mg-corner-lbl">Prep Stage</div>
          <div class="gantt-axis">${axisHtml}</div>
        </div>
        <div class="gantt-rows-body">
          ${rowsHtml}
          ${connectorPaths.length ? `
            <div class="gantt-svg-overlay mg-svg-overlay" aria-hidden="true">
              <svg viewBox="0 0 1000 ${SVG_H}" preserveAspectRatio="none" width="100%" height="${SVG_H}">
                ${connectorPaths.join("")}
              </svg>
            </div>
          ` : ""}
        </div>
      </div>

      <div class="gantt-tap-hint">${selItem ? "Drag any bar left/right to reschedule, or adjust below" : "Check off stages as you go • Drag any bar to shift its time • Tap a row to reorder or view labels"}</div>
      ${inspectorHtml}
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

  const toggleAllBtn = document.getElementById("portions-toggle-all-btn");
  const uncheckAllBtn = document.getElementById("portions-uncheck-all-btn");
  const resetPosBtn = document.getElementById("portions-reset-pos-btn");

  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    toggleAllBtn?.classList.add("hidden");
    uncheckAllBtn?.classList.add("hidden");
    resetPosBtn?.classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  const contentEl = document.getElementById("portions-content");
  contentEl.classList.remove("hidden");

  if (mode === "master_gantt") {
    toggleAllBtn?.classList.add("hidden");
    uncheckAllBtn?.classList.remove("hidden");
    resetPosBtn?.classList.remove("hidden");
    contentEl.innerHTML = renderMasterGanttView(batches, scopeKey);
  } else {
    uncheckAllBtn?.classList.add("hidden");
    resetPosBtn?.classList.add("hidden");
    if (toggleAllBtn) {
      toggleAllBtn.classList.remove("hidden");
      const anyCollapsed = batches.some(b => collapsedPrepIds.has(b.recipe.id));
      toggleAllBtn.textContent = anyCollapsed ? "Expand All" : "Collapse All";
    }
    contentEl.innerHTML = renderPerRecipeView(batches, scopeKey);
  }
}

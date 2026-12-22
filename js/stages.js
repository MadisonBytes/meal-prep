import { PREP_STAGES, PREP_STAGE_MAP } from "./config.js";
import { esc } from "./utils.js";
import { app } from "./state.js";
export { normalizeCustomStages } from "./models.js";

/* =====================================================================
   PREP STAGES REGISTRY (BUILT-IN + USER CUSTOM STAGES)
   ===================================================================== */

export function getCustomStages() {
  return Array.isArray(app?.customStages) ? app.customStages : [];
}

export function getAllPrepStages() {
  return [...PREP_STAGES, ...getCustomStages()];
}

export const PORTION_LABEL_META = {
  key: "portion_label",
  label: "Portion & Label",
  icon: "🏷️",
  color: "#059669",
  bg: "#d1fae5",
  text: "#065f46"
};

export function getPrepStageMeta(key) {
  if (key === "portion_label") return PORTION_LABEL_META;
  if (PREP_STAGE_MAP[key]) return PREP_STAGE_MAP[key];
  const custom = getCustomStages().find(s => s.key === key);
  if (custom) return custom;
  if (key && String(key).startsWith("custom_")) {
    const niceName = String(key).replace(/^custom_/, "").replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());
    return { key, label: niceName || "Custom", icon: "✨", color: "#64748b", bg: "#f1f5f9", text: "#334155", custom: true };
  }
  return PREP_STAGE_MAP.mix;
}

/* =====================================================================
   DURATION FORMATTING & STAGE SCHEDULE (DAG WITH PARALLELISM)
   ===================================================================== */
export function formatDurationMin(rawMin) {
  const m = Math.max(0, Math.round(Number(rawMin) || 0));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
}

export function shortStageLabel(st, fallbackMeta, maxLen = 34) {
  const txt = String(st?.instruction || "").trim();
  if (!txt) return fallbackMeta?.label || "Stage";
  const cleaned = txt.replace(/^\d+[.)]\s*/, "");
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trim()}…` : cleaned;
}

/**
 * Checks whether adding `candidateDepId` as a dependency of `stageId` would create a cycle.
 */
export function wouldCreateCycle(stages, stageId, candidateDepId) {
  if (!stageId || !candidateDepId || stageId === candidateDepId) return true;
  const byId = new Map(stages.map(s => [s.id, s]));
  const visited = new Set();
  const stack = [candidateDepId];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === stageId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const node = byId.get(cur);
    if (node && Array.isArray(node.dependsOn)) {
      node.dependsOn.forEach(d => stack.push(d));
    }
  }
  return false;
}

/**
 * Computes start/end times, parallel overlaps, and dependencies for a recipe's stages.
 */
export function computeStageSchedule(rawStages) {
  const stages = Array.isArray(rawStages) ? rawStages.filter(Boolean) : [];
  if (!stages.length) {
    return { items: [], totalMin: 0, sumDurationMin: 0, timeSavedMin: 0, hasParallel: false, hasDependencies: false };
  }

  const normalized = stages.map((st, idx) => ({
    ...st,
    id: String(st.id || `stg_${idx}`),
    index: idx,
    stepNum: idx + 1,
    durationMin: Math.max(1, Math.round(Number(st.durationMin) || 10)),
    delayMin: Math.max(0, Math.round(Number(st.delayMin) || 0)),
    rawDependsOn: Array.isArray(st.dependsOn) ? st.dependsOn.map(String) : []
  }));

  const byId = new Map(normalized.map(s => [s.id, s]));

  // Sanitize dependsOn to valid IDs without cycles
  const safeDeps = new Map();
  normalized.forEach(s => {
    const deps = [];
    s.rawDependsOn.forEach(depId => {
      if (depId === s.id || !byId.has(depId) || deps.includes(depId)) return;
      const stack = [depId];
      const visited = new Set();
      let cyclic = false;
      while (stack.length) {
        const cur = stack.pop();
        if (cur === s.id) { cyclic = true; break; }
        if (visited.has(cur)) continue;
        visited.add(cur);
        const curDeps = safeDeps.get(cur) || [];
        curDeps.forEach(d => stack.push(d));
      }
      if (!cyclic) deps.push(depId);
    });
    safeDeps.set(s.id, deps);
  });

  // Memoized earliest start/end calculation
  const timing = new Map();
  const resolveTime = (id) => {
    if (timing.has(id)) return timing.get(id);
    const node = byId.get(id);
    const deps = safeDeps.get(id) || [];
    let earliestStart = 0;
    deps.forEach(depId => {
      const depTime = resolveTime(depId);
      if (depTime.endMin > earliestStart) earliestStart = depTime.endMin;
    });
    const startMin = Math.max(0, earliestStart + node.delayMin);
    const endMin = startMin + node.durationMin;
    const res = { startMin, endMin };
    timing.set(id, res);
    return res;
  };

  normalized.forEach(s => resolveTime(s.id));

  // Build dependents map (who waits for me)
  const dependentsMap = new Map(normalized.map(s => [s.id, []]));
  normalized.forEach(s => {
    const deps = safeDeps.get(s.id) || [];
    deps.forEach(depId => {
      dependentsMap.get(depId)?.push(s.id);
    });
  });

  const items = normalized.map(s => {
    const t = timing.get(s.id);
    const deps = safeDeps.get(s.id) || [];
    const dependents = dependentsMap.get(s.id) || [];
    return {
      ...s,
      meta: getPrepStageMeta(s.station),
      dependsOn: deps,
      dependents,
      startMin: t.startMin,
      endMin: t.endMin,
      parallelWith: []
    };
  });

  // Compute overlapping parallel stages
  let hasParallel = false;
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const a = items[i], b = items[j];
      if (a.startMin < b.endMin && b.startMin < a.endMin) {
        a.parallelWith.push(b.id);
        b.parallelWith.push(a.id);
        hasParallel = true;
      }
    }
  }

  const totalMin = Math.max(1, ...items.map(i => i.endMin));
  const sumDurationMin = items.reduce((acc, i) => acc + i.durationMin, 0);
  const timeSavedMin = Math.max(0, sumDurationMin - totalMin);
  const hasDependencies = items.some(i => i.dependsOn.length > 0);

  return { items, totalMin, sumDurationMin, timeSavedMin, hasParallel, hasDependencies };
}

/* =====================================================================
   INGREDIENT AMOUNT FORMATTER (RECIPE UNITS ONLY)
   ===================================================================== */
export function formatRecipeIngredientAmount(ing, scale = 1) {
  const rawQty = Number(ing?.qty) || 0;
  if (!(rawQty > 0)) return "";
  const mult = Number(scale) > 0 ? Number(scale) : 1;
  const qty = Number((rawQty * mult).toFixed(2));
  const unit = String(ing?.unit || "").trim();
  return unit ? `${qty} ${unit}` : `${qty}`;
}

function renderIngredientChipsHtml(ingredientIds, ingMap, scale) {
  const stageIngs = (Array.isArray(ingredientIds) ? ingredientIds : [])
    .map(id => ingMap.get(id))
    .filter(Boolean);
  if (!stageIngs.length) return "";
  return `
    <div class="stage-ing-chips">
      ${stageIngs.map(ing => {
        const amt = formatRecipeIngredientAmount(ing, scale);
        return `<span class="stage-ing-chip"><strong>${esc(ing.name)}</strong>${amt ? ` <span class="num stage-ing-amt">${esc(amt)}</span>` : ""}</span>`;
      }).join("")}
    </div>
  `;
}

export function renderPortionLabelsHtml(portionLabels, scopeKey = "", recipeId = "") {
  if (!Array.isArray(portionLabels) || !portionLabels.length) return "";
  const checkedMap = (scopeKey && app?.prepPrefs?.checkedLabelsByScope?.[scopeKey]) || {};

  // Group containers by person (preserving order)
  const groups = [];
  const groupByPk = new Map();
  portionLabels.forEach(lbl => {
    const key = lbl.pk || lbl.person || "other";
    if (!groupByPk.has(key)) {
      const grp = { pk: lbl.pk || "", person: lbl.person || "", items: [] };
      groupByPk.set(key, grp);
      groups.push(grp);
    }
    groupByPk.get(key).items.push(lbl);
  });

  const formatWeightParts = (lbl) => {
    const main = lbl.weightGrams > 0
      ? `~${lbl.weightGrams} g (${lbl.weightOz} oz)`
      : `${lbl.portions} srv`;
    const sub = lbl.weightGrams > 0 ? ` • ${lbl.portions} srv` : "";
    return { main, sub };
  };

  return `
    <div class="portion-label-groups">
      ${groups.map(grp => {
        const first = grp.items[0];
        const uniformPortions = grp.items.every(it =>
          Math.abs((Number(it.portions) || 0) - (Number(first?.portions) || 0)) < 0.005
        );
        const headerWeight = uniformPortions && first ? formatWeightParts(first) : null;

        return `
          <div class="portion-person-group">
            <div class="portion-person-group-head">
              <span class="p-dot ${esc(grp.pk)}"></span>
              <span>${esc(grp.person)}</span>
              <span class="portion-group-count num">${grp.items.length}</span>
              ${headerWeight ? `<span class="portion-group-weight num">${esc(headerWeight.main)}<span>${esc(headerWeight.sub)}</span></span>` : ""}
            </div>
            ${uniformPortions ? `
              <div class="portion-date-chips">
                ${grp.items.map(lbl => {
                  const isDone = Boolean(scopeKey && checkedMap[lbl.labelKey]);
                  return `
                    <div class="portion-date-chip ${lbl.pk} ${isDone ? "is-done" : ""}" ${scopeKey ? `onclick="event.stopPropagation(); togglePortionLabelCheck('${esc(scopeKey)}', '${esc(lbl.labelKey)}', '${esc(recipeId)}')"` : ""}>
                      ${scopeKey ? `<span class="portion-label-check" aria-hidden="true">${isDone ? "✓" : ""}</span>` : ""}
                      <span class="portion-label-date num">${esc(lbl.dateLabel)}</span>
                    </div>
                  `;
                }).join("")}
              </div>
            ` : `
              <div class="portion-label-list">
                ${grp.items.map(lbl => {
                  const isDone = Boolean(scopeKey && checkedMap[lbl.labelKey]);
                  const w = formatWeightParts(lbl);
                  return `
                    <div class="portion-label-row ${lbl.pk} ${isDone ? "is-done" : ""}" ${scopeKey ? `onclick="event.stopPropagation(); togglePortionLabelCheck('${esc(scopeKey)}', '${esc(lbl.labelKey)}', '${esc(recipeId)}')"` : ""}>
                      ${scopeKey ? `<span class="portion-label-check" aria-hidden="true">${isDone ? "✓" : ""}</span>` : ""}
                      <div class="portion-label-main">
                        <div class="portion-label-top">
                          <span class="portion-label-date num">${esc(lbl.dateLabel)}</span>
                          <span class="portion-label-slot">${esc(lbl.slot)}${lbl.isSide ? " (Side)" : ""}</span>
                        </div>
                      </div>
                      <div class="portion-label-weight num">
                        <strong>${esc(w.main)}</strong><span>${esc(w.sub)}</span>
                      </div>
                    </div>
                  `;
                }).join("")}
              </div>
            `}
          </div>
        `;
      }).join("")}
    </div>
  `;
}

/* =====================================================================
   STICKY NOTES VIEW (PREP GUIDE PER-RECIPE SHORT NOTATION)
   ===================================================================== */
function stickyNoteNotation(item, ingMap, checkedLabelsMap) {
  if (item.station === "portion_label") {
    const labels = Array.isArray(item.portionLabels) ? item.portionLabels : [];
    const total = labels.length;
    const done = labels.filter(l => Boolean(checkedLabelsMap[l.labelKey])).length;
    const baseText = item.instruction
      ? item.instruction.replace(/^Weigh\s*&\s*label\s*/i, "").replace(/\.$/, "")
      : `${total} container${total === 1 ? "" : "s"}`;
    return done > 0 && done < total ? `${baseText} (${done}/${total})` : baseText;
  }

  const instr = String(item.instruction || "").trim().replace(/^\d+[.)]\s*/, "");
  if (instr) return instr;

  const names = (Array.isArray(item.ingredientIds) ? item.ingredientIds : [])
    .map(id => ingMap.get(id)?.name)
    .filter(Boolean);
  if (names.length) return names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");

  return item.meta.label;
}

export function renderSingleStickyNoteHtml({ item, ingMap, scopeKey = "", recipeId = "", recipeName = "", showRecipeName = false, checkedStages = {}, checkedLabels = {} }) {
  const checkable = Boolean(scopeKey && recipeId);
  const masterKey = checkable ? `${recipeId}::${item.id}` : "";
  const isDone = checkable && Boolean(checkedStages[masterKey]);
  const noteText = stickyNoteNotation(item, ingMap || new Map(), checkedLabels);
  const meta = item.meta || getPrepStageMeta(item.station);

  return `
    <button
      type="button"
      class="sticky-note ${isDone ? "is-done" : ""}"
      style="--sn-bg:${meta.bg}; --sn-color:${meta.color}; --sn-text:${meta.text};"
      ${checkable ? `onclick="toggleMasterStageCheck(event, '${esc(masterKey)}')"` : ""}
      aria-pressed="${isDone ? "true" : "false"}"
      title="${esc(item.instruction || meta.label)}"
    >
      <div class="sticky-note-top">
        <span class="sticky-note-action">
          <span class="sticky-note-num num">${item.stepNum}</span>
          <span>${meta.icon}</span>
          <span class="sticky-note-label">${esc(meta.label)}</span>
        </span>
        ${checkable ? `<span class="sticky-note-check ${isDone ? "checked" : ""}" aria-hidden="true">${isDone ? "✓" : ""}</span>` : ""}
      </div>
      <div class="sticky-note-body">${esc(noteText)}</div>
      <div class="sticky-note-foot">
        ${recipeName ? `<span class="sticky-note-recipe ${showRecipeName ? "" : "print-only"}">${esc(recipeName)}</span>` : `<span></span>`}
        <span class="sticky-note-dur num">${formatDurationMin(item.durationMin)}</span>
      </div>
    </button>
  `;
}

export function renderStageStickyNotesHtml({ stages, ingredients = [], scopeKey = "", recipeId = "", recipeName = "", showRecipeName = false }) {
  const sched = computeStageSchedule(stages);
  if (!sched.items.length) return "";

  const ingMap = new Map((Array.isArray(ingredients) ? ingredients : []).filter(Boolean).map(i => [i.id, i]));
  const checkable = Boolean(scopeKey && recipeId);
  const checkedStages = checkable ? (app?.prepPrefs?.checkedByScope?.[scopeKey] || {}) : {};
  const checkedLabels = checkable ? (app?.prepPrefs?.checkedLabelsByScope?.[scopeKey] || {}) : {};

  return `
    <div class="sticky-notes-grid">
      ${sched.items.map(item => renderSingleStickyNoteHtml({
        item,
        ingMap,
        scopeKey,
        recipeId,
        recipeName,
        showRecipeName,
        checkedStages,
        checkedLabels
      })).join("")}
    </div>
  `;
}

/* =====================================================================
   FULL STEP LIST RENDERER (NO GANTT CHART, RECIPE UNITS ONLY)
   ===================================================================== */
export function renderStagesViewHtml({ stages, ingredients = [], mult = 1, scopeKey = "", recipeId = "" }) {
  const sched = computeStageSchedule(stages);
  if (!sched.items.length) return "";

  const ingMap = new Map((Array.isArray(ingredients) ? ingredients : []).filter(Boolean).map(i => [i.id, i]));
  const scale = (Number(mult) > 0) ? Number(mult) : 1;
  const itemById = new Map(sched.items.map(it => [it.id, it]));
  const checkable = Boolean(scopeKey && recipeId);
  const checkedStages = checkable ? (app?.prepPrefs?.checkedByScope?.[scopeKey] || {}) : {};

  return `
    <div class="stage-timeline-list">
      ${sched.items.map(item => {
        const masterKey = checkable ? `${recipeId}::${item.id}` : "";
        const isDone = checkable && Boolean(checkedStages[masterKey]);
        const depBadges = item.dependsOn.map(id => {
          const d = itemById.get(id);
          return d ? `#${d.stepNum} ${d.meta.icon}` : "";
        }).filter(Boolean);
        return `
          <div class="stage-timeline-row ${isDone ? "is-done" : ""}">
            ${checkable
              ? `<button type="button" class="stage-check-btn ${isDone ? "checked" : ""}" onclick="toggleMasterStageCheck(event, '${esc(masterKey)}')" aria-label="${isDone ? "Uncheck" : "Check off"} step ${item.stepNum}">${isDone ? "✓" : ""}</button>`
              : `<span class="stage-step-num num">${item.stepNum}</span>`}
            <div class="stage-step-body">
              <div class="stage-step-head">
                ${checkable ? `<span class="stage-step-num-tag num">#${item.stepNum}</span>` : ""}
                <span class="stage-station-badge" style="background:${item.meta.bg}; color:${item.meta.text}; border-color:${item.meta.color}33;">
                  <span>${item.meta.icon}</span><span>${esc(item.meta.label)}</span>
                </span>
                <span class="stage-time-chip num">${formatDurationMin(item.startMin)}–${formatDurationMin(item.endMin)} • ${formatDurationMin(item.durationMin)}</span>
                ${depBadges.length
                  ? `<span class="stage-dep-pill num">After ${depBadges.join(", ")}</span>`
                  : (item.parallelWith.length ? `<span class="stage-par-pill">⚡ Parallel</span>` : "")}
              </div>
              ${item.instruction ? `<div class="stage-step-text">${esc(item.instruction)}</div>` : ""}
              ${item.portionLabels?.length ? renderPortionLabelsHtml(item.portionLabels, scopeKey, recipeId) : ""}
              ${renderIngredientChipsHtml(item.ingredientIds, ingMap, scale)}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

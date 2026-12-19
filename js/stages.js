import { PREP_STAGES, PREP_STAGE_MAP } from "./config.js";
import { esc } from "./utils.js";
import { app } from "./state.js";
import { readoutFor, toNorm } from "./grocery.js";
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
   DURATION FORMATTING & GANTT SCHEDULER (DAG WITH PARALLELISM)
   ===================================================================== */
export function formatDurationMin(rawMin) {
  const m = Math.max(0, Math.round(Number(rawMin) || 0));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}m` : `${h}h`;
}

export function shortStageLabel(st, fallbackMeta) {
  const txt = String(st?.instruction || "").trim();
  if (!txt) return fallbackMeta?.label || "Stage";
  const cleaned = txt.replace(/^\d+[.)]\s*/, "");
  return cleaned.length > 34 ? `${cleaned.slice(0, 33).trim()}…` : cleaned;
}

function chooseTickInterval(totalMin) {
  if (totalMin <= 20) return 5;
  if (totalMin <= 50) return 10;
  if (totalMin <= 90) return 15;
  if (totalMin <= 180) return 30;
  if (totalMin <= 360) return 60;
  return 120;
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
 * Computes start/end times, parallel overlaps, dependencies, and time ticks for a recipe's stages.
 */
export function computeStageSchedule(rawStages) {
  const stages = Array.isArray(rawStages) ? rawStages.filter(Boolean) : [];
  if (!stages.length) {
    return { items: [], totalMin: 0, sumDurationMin: 0, timeSavedMin: 0, ticks: [0], hasParallel: false, hasDependencies: false };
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
      // Cycle check against already-accepted edges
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

  const step = chooseTickInterval(totalMin);
  const ticks = [0];
  for (let t = step; t < totalMin; t += step) ticks.push(t);
  if (ticks[ticks.length - 1] !== totalMin) ticks.push(totalMin);

  return { items, totalMin, sumDurationMin, timeSavedMin, ticks, hasParallel, hasDependencies };
}

/* =====================================================================
   INTERACTIVE GANTT CHART + STEP LIST RENDERER
   ===================================================================== */
const stageViewModes = new Map();        // idPrefix -> "gantt" | "list"
const stageSyncGroupModes = new Map();   // syncGroup -> "gantt" | "list"
const selectedGanttStageMap = new Map(); // idPrefix -> stageId

export function formatRecipeIngredientAmount(ing, scale = 1) {
  const rawQty = Number(ing?.qty) || 0;
  if (!(rawQty > 0)) return "";
  const mult = Number(scale) > 0 ? Number(scale) : 1;
  const qty = Number((rawQty * mult).toFixed(2));
  const unit = String(ing?.unit || "").trim();
  return unit ? `${qty} ${unit}` : `${qty}`;
}

function findScrollContainer(el) {
  let cur = el?.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    if (/(auto|scroll)/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return window;
}

window.setStageViewMode = function(idPrefix, mode) {
  const nextMode = mode === "list" ? "list" : "gantt";
  stageViewModes.set(idPrefix, nextMode);
  const clickedRoot = document.querySelector(`[data-stage-view-id="${CSS.escape(idPrefix)}"]`);
  if (!clickedRoot) return;

  const syncGroup = clickedRoot.dataset.stageSyncGroup || "";
  let targets = [clickedRoot];
  if (syncGroup) {
    stageSyncGroupModes.set(syncGroup, nextMode);
    targets = Array.from(document.querySelectorAll(`[data-stage-sync-group="${CSS.escape(syncGroup)}"]`));
  }

  const anchorEl = clickedRoot.querySelector(".stage-view-toolbar") || clickedRoot;
  const scrollContainer = findScrollContainer(anchorEl);
  const beforeTop = anchorEl.getBoundingClientRect().top;

  targets.forEach(root => {
    const rid = root.dataset.stageViewId;
    if (rid) stageViewModes.set(rid, nextMode);
    root.querySelectorAll(".gantt-mode-btn").forEach(btn => {
      btn.classList.toggle("active", btn.dataset.mode === nextMode);
    });
    root.querySelector(".gantt-pane")?.classList.toggle("hidden", nextMode === "list");
    root.querySelector(".stage-list-pane")?.classList.toggle("hidden", nextMode !== "list");
  });

  const afterTop = anchorEl.getBoundingClientRect().top;
  const deltaY = afterTop - beforeTop;
  if (Math.abs(deltaY) > 0.5) {
    if (scrollContainer === window) {
      window.scrollTo(window.scrollX, Math.max(0, window.scrollY + deltaY));
    } else {
      scrollContainer.scrollTop = Math.max(0, scrollContainer.scrollTop + deltaY);
    }
  }
};

window.selectGanttStage = function(idPrefix, stageId) {
  const root = document.querySelector(`[data-stage-view-id="${CSS.escape(idPrefix)}"]`);
  if (!root) return;
  const cur = selectedGanttStageMap.get(idPrefix);
  const next = cur === stageId ? null : stageId;
  selectedGanttStageMap.set(idPrefix, next);

  root.querySelectorAll(".gantt-row").forEach(row => {
    const rid = row.dataset.stageId;
    row.classList.toggle("is-selected", Boolean(next && rid === next));
  });
  root.querySelectorAll(".gantt-detail-card").forEach(card => {
    card.classList.toggle("hidden", card.dataset.stageId !== next);
  });
  const hint = root.querySelector(".gantt-tap-hint");
  if (hint) hint.classList.toggle("hidden", Boolean(next));
};

function renderIngredientChipsHtml(ingredientIds, ingMap, scale, recipeUnitsOnly = false) {
  const stageIngs = (Array.isArray(ingredientIds) ? ingredientIds : [])
    .map(id => ingMap.get(id))
    .filter(Boolean);
  if (!stageIngs.length) return "";
  return `
    <div class="stage-ing-chips">
      ${stageIngs.map(ing => {
        let amt = "";
        if (Number(ing.qty) > 0) {
          if (recipeUnitsOnly) {
            amt = formatRecipeIngredientAmount(ing, scale);
          } else {
            const norm = toNorm((Number(ing.qty) || 0) * scale, ing.unit);
            amt = readoutFor(norm.family, norm.amount, ing.name);
          }
        }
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

  return `
    <div class="portion-label-groups">
      ${groups.map(grp => `
        <div class="portion-person-group">
          <div class="portion-person-group-head">
            <span class="p-dot ${esc(grp.pk)}"></span>
            <span>${esc(grp.person)}</span>
            <span class="portion-group-count num">${grp.items.length}</span>
          </div>
          <div class="portion-label-list">
            ${grp.items.map(lbl => {
              const isDone = Boolean(scopeKey && checkedMap[lbl.labelKey]);
              const weightStr = lbl.weightGrams > 0
                ? `~${lbl.weightGrams} g (${lbl.weightOz} oz)`
                : `${lbl.portions} srv`;
              const srvSub = lbl.weightGrams > 0 ? ` • ${lbl.portions} srv` : "";
              return `
                <div class="portion-label-row ${lbl.pk} ${isDone ? "is-done" : ""}" ${scopeKey ? `onclick="event.stopPropagation(); togglePortionLabelCheck('${esc(scopeKey)}', '${esc(lbl.labelKey)}', '${esc(recipeId)}')"` : ""}>
                  ${scopeKey ? `<span class="portion-label-check" aria-hidden="true">${isDone ? "✓" : ""}</span>` : ""}
                  <div class="portion-label-main">
                    <div class="portion-label-top">
                      <strong>${esc(lbl.person)}</strong>
                      <span class="portion-label-date num">${esc(lbl.dateLabel)}</span>
                      <span class="portion-label-slot">${esc(lbl.slot)}${lbl.isSide ? " (Side)" : ""}</span>
                    </div>
                  </div>
                  <div class="portion-label-weight num">
                    <strong>${esc(weightStr)}</strong><span>${esc(srvSub)}</span>
                  </div>
                </div>
              `;
            }).join("")}
          </div>
        </div>
      `).join("")}
    </div>
  `;
}

export function renderGanttChartOnlyHtml({ idPrefix, stages, ingredients = [], mult = 1, compact = false, scopeKey = "", recipeId = "", recipeUnitsOnly = false }) {
  const sched = computeStageSchedule(stages);
  if (!sched.items.length) {
    return `<div class="gantt-empty">Add stages above to see your parallel cooking timeline.</div>`;
  }

  const ingMap = new Map((Array.isArray(ingredients) ? ingredients : []).filter(Boolean).map(i => [i.id, i]));
  const scale = (Number(mult) > 0) ? Number(mult) : 1;
  const itemById = new Map(sched.items.map(it => [it.id, it]));
  const selectedId = compact ? null : (selectedGanttStageMap.get(idPrefix) || null);
  const checkable = Boolean(!compact && scopeKey && recipeId);
  const checkedStages = checkable ? (app?.prepPrefs?.checkedByScope?.[scopeKey] || {}) : {};
  const doneCount = checkable ? sched.items.filter(it => Boolean(checkedStages[`${recipeId}::${it.id}`])).length : 0;

  // Row geometry for SVG dependency connectors (matches CSS .gantt-row height = 44px)
  const ROW_H = compact ? 36 : 44;
  const SVG_H = sched.items.length * ROW_H;

  // Build SVG dependency connector paths in normalized X (0..1000) and pixel Y
  const connectorPaths = [];
  sched.items.forEach((target, targetIdx) => {
    target.dependsOn.forEach(depId => {
      const src = itemById.get(depId);
      if (!src) return;
      const srcIdx = src.index;
      const srcLeftPct = (src.startMin / sched.totalMin) * 100;
      const srcWidthPct = Math.max(4.5, Math.min(100 - srcLeftPct, (src.durationMin / sched.totalMin) * 100));
      const x1 = Math.max(4, Math.min(996, (srcLeftPct + srcWidthPct) * 10));
      const y1 = srcIdx * ROW_H + ROW_H / 2;
      const x2 = Math.max(4, Math.min(996, (target.startMin / sched.totalMin) * 1000));
      const y2 = targetIdx * ROW_H + ROW_H / 2;
      const goingDown = y2 >= y1;
      const dir = goingDown ? 1 : -1;
      let path;
      if (x2 >= x1 + 18) {
        const midX = (x1 + x2) / 2;
        path = `M ${x1} ${y1} L ${midX} ${y1} L ${midX} ${y2} L ${x2} ${y2}`;
      } else {
        const laneY = y1 + dir * (ROW_H / 2);
        const exitX = Math.min(996, x1 + 12);
        const entryX = Math.max(4, x2 - 12);
        path = `M ${x1} ${y1} L ${exitX} ${y1} L ${exitX} ${laneY} L ${entryX} ${laneY} L ${entryX} ${y2} L ${x2} ${y2}`;
      }
      connectorPaths.push(`
        <path d="${path}" fill="none" stroke="${src.meta.color}" stroke-opacity="0.55" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round" />
      `);
    });
  });

  const axisHtml = sched.ticks.map((t, i) => {
    const pct = (t / sched.totalMin) * 100;
    const alignClass = i === 0 ? "is-first" : (i === sched.ticks.length - 1 ? "is-last" : "");
    return `<span class="gantt-tick-label ${alignClass} num" style="left:${pct.toFixed(2)}%;">${esc(formatDurationMin(t))}</span>`;
  }).join("");

  const gridLinesHtml = sched.ticks.map(t => {
    const pct = (t / sched.totalMin) * 100;
    return `<span class="gantt-grid-line" style="left:${pct.toFixed(2)}%;"></span>`;
  }).join("");

  const rowsHtml = sched.items.map(item => {
    const leftPct = (item.startMin / sched.totalMin) * 100;
    const rawWidthPct = (item.durationMin / sched.totalMin) * 100;
    const widthPct = Math.max(4.5, Math.min(100 - leftPct, rawWidthPct));
    const isSel = selectedId === item.id;
    const masterKey = checkable ? `${recipeId}::${item.id}` : "";
    const isDone = checkable && Boolean(checkedStages[masterKey]);
    const depNums = item.dependsOn.map(id => itemById.get(id)?.stepNum).filter(Boolean);
    const shortTxt = shortStageLabel(item, item.meta);
    const barLabelInside = widthPct >= 18;

    return `
      <div class="gantt-row ${compact ? "is-compact" : ""} ${isSel ? "is-selected" : ""} ${isDone ? "is-done" : ""}" data-stage-id="${esc(item.id)}" ${compact ? "" : `onclick="selectGanttStage('${esc(idPrefix)}', '${esc(item.id)}')"`}>
        <div class="gantt-row-label">
          ${checkable
            ? `<button type="button" class="stage-check-btn ${isDone ? "checked" : ""}" onclick="toggleMasterStageCheck(event, '${esc(masterKey)}')" aria-label="${isDone ? "Uncheck" : "Check off"} step ${item.stepNum}">${isDone ? "✓" : ""}</button>`
            : `<span class="gantt-step-dot num" style="background:${item.meta.bg}; color:${item.meta.text}; border-color:${item.meta.color}44;">${item.stepNum}</span>`}
          <div class="gantt-row-text">
            <div class="gantt-row-station">
              ${checkable ? `<span class="stage-step-num-inline num">#${item.stepNum}</span>` : ""}
              <span>${item.meta.icon}</span>
              <span>${esc(item.meta.label)}</span>
              ${depNums.length ? `<span class="gantt-dep-tag num" title="Starts after step ${depNums.join(", ")}">← #${depNums.join(",")}</span>` : (item.parallelWith.length ? `<span class="gantt-par-tag" title="Runs in parallel">⚡</span>` : "")}
            </div>
            <div class="gantt-row-sub">${esc(shortTxt)}</div>
          </div>
        </div>
        <div class="gantt-track">
          ${gridLinesHtml}
          <div class="gantt-bar ${isDone ? "is-done" : ""}" style="left:${leftPct.toFixed(2)}%; width:${widthPct.toFixed(2)}%; background:${item.meta.bg}; border-color:${item.meta.color}; color:${item.meta.text};" title="#${item.stepNum} ${esc(item.meta.label)}: ${formatDurationMin(item.startMin)}–${formatDurationMin(item.endMin)} (${formatDurationMin(item.durationMin)})">
            <span class="gantt-bar-accent" style="background:${item.meta.color};"></span>
            ${barLabelInside ? `<span class="gantt-bar-text num">${item.meta.icon} ${formatDurationMin(item.durationMin)}</span>` : ""}
          </div>
          ${!barLabelInside ? `<span class="gantt-bar-outside-lbl num" style="left:calc(${(leftPct + widthPct).toFixed(2)}% + 4px); color:${item.meta.text};">${formatDurationMin(item.durationMin)}</span>` : ""}
        </div>
      </div>
    `;
  }).join("");

  const detailCardsHtml = compact ? "" : sched.items.map(item => {
    const isSel = selectedId === item.id;
    const masterKey = checkable ? `${recipeId}::${item.id}` : "";
    const isDone = checkable && Boolean(checkedStages[masterKey]);
    const inputsHtml = item.dependsOn.length ? item.dependsOn.map(id => {
      const d = itemById.get(id);
      if (!d) return "";
      return `<button type="button" class="gantt-rel-chip" onclick="selectGanttStage('${esc(idPrefix)}', '${esc(d.id)}')">#${d.stepNum} ${d.meta.icon} ${esc(shortStageLabel(d, d.meta))}</button>`;
    }).join("") : "";

    const outputsHtml = item.dependents.length ? item.dependents.map(id => {
      const d = itemById.get(id);
      if (!d) return "";
      return `<button type="button" class="gantt-rel-chip" onclick="selectGanttStage('${esc(idPrefix)}', '${esc(d.id)}')">#${d.stepNum} ${d.meta.icon} ${esc(shortStageLabel(d, d.meta))}</button>`;
    }).join("") : "";

    const parallelHtml = item.parallelWith.length ? item.parallelWith.map(id => {
      const d = itemById.get(id);
      if (!d) return "";
      return `<button type="button" class="gantt-rel-chip is-parallel" onclick="selectGanttStage('${esc(idPrefix)}', '${esc(d.id)}')">#${d.stepNum} ${d.meta.icon} ${esc(shortStageLabel(d, d.meta))}</button>`;
    }).join("") : "";

    return `
      <div class="gantt-detail-card ${isSel ? "" : "hidden"}" data-stage-id="${esc(item.id)}" style="border-left-color:${item.meta.color};">
        <div class="gantt-detail-head">
          <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
            <span class="stage-step-num num">${item.stepNum}</span>
            <span class="stage-station-badge" style="background:${item.meta.bg}; color:${item.meta.text}; border-color:${item.meta.color}33;">
              <span>${item.meta.icon}</span><span>${esc(item.meta.label)}</span>
            </span>
            <span class="gantt-time-window num">${formatDurationMin(item.startMin)} – ${formatDurationMin(item.endMin)} (${formatDurationMin(item.durationMin)})</span>
          </div>
          <div style="display:flex; align-items:center; gap:6px; flex-shrink:0;">
            ${checkable ? `
              <button type="button" class="btn btn-xs ${isDone ? "btn-tint-green" : "btn-blue"}" onclick="toggleMasterStageCheck(event, '${esc(masterKey)}')">
                ${isDone ? "✓ Done" : "Mark Done"}
              </button>
            ` : ""}
            <button type="button" class="btn btn-xs" onclick="selectGanttStage('${esc(idPrefix)}', '${esc(item.id)}')" aria-label="Close details">✕</button>
          </div>
        </div>
        ${item.instruction ? `<div class="stage-step-text">${esc(item.instruction)}</div>` : ""}
        ${item.portionLabels?.length ? renderPortionLabelsHtml(item.portionLabels, scopeKey, recipeId) : ""}
        ${renderIngredientChipsHtml(item.ingredientIds, ingMap, scale, recipeUnitsOnly)}
        ${(inputsHtml || outputsHtml || parallelHtml) ? `
          <div class="gantt-rel-grid">
            ${inputsHtml ? `<div class="gantt-rel-row"><span class="gantt-rel-lbl">Needs first:</span><div class="gantt-rel-chips">${inputsHtml}</div></div>` : ""}
            ${outputsHtml ? `<div class="gantt-rel-row"><span class="gantt-rel-lbl">Feeds into:</span><div class="gantt-rel-chips">${outputsHtml}</div></div>` : ""}
            ${parallelHtml ? `<div class="gantt-rel-row"><span class="gantt-rel-lbl">In parallel with:</span><div class="gantt-rel-chips">${parallelHtml}</div></div>` : ""}
          </div>
        ` : ""}
      </div>
    `;
  }).join("");

  return `
    <div class="gantt-wrap ${compact ? "is-compact" : ""}">
      <div class="gantt-summary-bar num">
        <span class="gantt-total-pill">⏱ ${formatDurationMin(sched.totalMin)} total</span>
        ${sched.timeSavedMin > 0
          ? `<span class="gantt-saved-pill">⚡ Saves ${formatDurationMin(sched.timeSavedMin)} in parallel</span>`
          : `<span class="gantt-seq-pill">${sched.items.length} step${sched.items.length === 1 ? "" : "s"}</span>`}
        ${checkable ? `<span class="gantt-done-pill ${doneCount === sched.items.length ? "all-done" : ""}">${doneCount}/${sched.items.length} done</span>` : ""}
      </div>

      <div class="gantt-board">
        <div class="gantt-header-row ${compact ? "is-compact" : ""}">
          <div class="gantt-corner-lbl">Stage</div>
          <div class="gantt-axis">${axisHtml}</div>
        </div>
        <div class="gantt-rows-body">
          ${rowsHtml}
          ${connectorPaths.length ? `
            <div class="gantt-svg-overlay ${compact ? "is-compact" : ""}" aria-hidden="true">
              <svg viewBox="0 0 1000 ${SVG_H}" preserveAspectRatio="none" width="100%" height="${SVG_H}">
                ${connectorPaths.join("")}
              </svg>
            </div>
          ` : ""}
        </div>
      </div>

      ${!compact ? `
        <div class="gantt-tap-hint ${selectedId ? "hidden" : ""}">Tap any stage bar to inspect instructions, ingredients &amp; dependencies</div>
        ${detailCardsHtml}
      ` : ""}
    </div>
  `;
}

export function renderStagesViewHtml({ idPrefix, stages, ingredients = [], mult = 1, defaultView = "gantt", scopeKey = "", recipeId = "", recipeUnitsOnly = false, syncGroup = "" }) {
  const sched = computeStageSchedule(stages);
  if (!sched.items.length) return "";

  const activeMode = (syncGroup && stageSyncGroupModes.has(syncGroup))
    ? stageSyncGroupModes.get(syncGroup)
    : (stageViewModes.get(idPrefix) || defaultView);
  const ingMap = new Map((Array.isArray(ingredients) ? ingredients : []).filter(Boolean).map(i => [i.id, i]));
  const scale = (Number(mult) > 0) ? Number(mult) : 1;
  const itemById = new Map(sched.items.map(it => [it.id, it]));
  const checkable = Boolean(scopeKey && recipeId);
  const checkedStages = checkable ? (app?.prepPrefs?.checkedByScope?.[scopeKey] || {}) : {};

  const listHtml = `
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
              ${renderIngredientChipsHtml(item.ingredientIds, ingMap, scale, recipeUnitsOnly)}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;

  return `
    <div class="stage-view-container" data-stage-view-id="${esc(idPrefix)}"${syncGroup ? ` data-stage-sync-group="${esc(syncGroup)}"` : ""}>
      <div class="stage-view-toolbar">
        <div class="ios-segmented stage-view-seg">
          <button type="button" class="ios-seg-btn gantt-mode-btn ${activeMode === "list" ? "active" : ""}" data-mode="list" onclick="setStageViewMode('${esc(idPrefix)}', 'list')">Step List</button>
          <button type="button" class="ios-seg-btn gantt-mode-btn ${activeMode === "gantt" ? "active" : ""}" data-mode="gantt" onclick="setStageViewMode('${esc(idPrefix)}', 'gantt')">Gantt Chart</button>
        </div>
      </div>
      <div class="gantt-pane ${activeMode === "gantt" ? "" : "hidden"}">
        ${renderGanttChartOnlyHtml({ idPrefix, stages, ingredients, mult, compact: false, scopeKey, recipeId, recipeUnitsOnly })}
      </div>
      <div class="stage-list-pane ${activeMode === "list" ? "" : "hidden"}">
        ${listHtml}
      </div>
    </div>
  `;
}

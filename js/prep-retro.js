import { esc, openSheet, toast } from "./utils.js";
import { app, persist } from "./state.js";
import { displayPersonName } from "./calendar.js";
import { normalizeAutofillRules, normalizePrepBatchingRules } from "./models.js";
import { formatDurationMin } from "./stages.js";

/* =====================================================================
   PREP RETROSPECTIVE PAGE (ACTUAL VS PLANNED, WHO DID WHAT & INSIGHTS)
   ===================================================================== */

let activeRetroContext = null;
let selectedRetroRunId = "current";

function formatShortElapsed(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatClock(epochMs) {
  if (!epochMs) return "";
  try {
    return new Date(epochMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  } catch (_) {
    return "";
  }
}

function formatDateLabel(epochMs) {
  if (!epochMs) return "";
  try {
    return new Date(epochMs).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  } catch (_) {
    return "";
  }
}

function computePauseStats(events) {
  let pauseCount = 0;
  let totalPauseMs = 0;
  let pauseStartAt = null;
  (Array.isArray(events) ? events : []).forEach(ev => {
    if (ev.type === "pause") {
      pauseCount++;
      pauseStartAt = ev.at;
    } else if ((ev.type === "resume" || ev.type === "stop") && pauseStartAt) {
      totalPauseMs += Math.max(0, (ev.at || pauseStartAt) - pauseStartAt);
      pauseStartAt = null;
    }
  });
  return { pauseCount, totalPauseMs };
}

function analyzeRun(run, fallbackPlan) {
  const events = Array.isArray(run?.events) ? run.events : [];
  const plannedKitchenMin = Number(run?.plannedKitchenMin ?? fallbackPlan?.summary?.totalKitchenMin ?? 0);
  const plannedBackgroundMin = Number(run?.plannedBackgroundMin ?? fallbackPlan?.summary?.backgroundMin ?? 0);
  const plannedSteps = Array.isArray(run?.plannedSteps) && run.plannedSteps.length
    ? run.plannedSteps
    : (fallbackPlan?.plannedSteps || []);

  const plannedByKey = new Map(plannedSteps.map((st, idx) => [st.masterKey, { ...st, plannedIdx: idx }]));

  // Keep only the latest effective check event per masterKey (ignoring steps later unchecked)
  const effectiveChecks = [];
  const checkedSet = new Set();
  const rawCheckEvents = events.filter(ev => ev.type === "check" || ev.type === "uncheck");
  rawCheckEvents.forEach(ev => {
    if (!ev.masterKey) {
      if (ev.type === "check") effectiveChecks.push(ev);
      return;
    }
    if (ev.type === "check") {
      checkedSet.add(ev.masterKey);
      // Replace any prior check for same key so we use the final check-off time
      const prevIdx = effectiveChecks.findIndex(x => x.masterKey === ev.masterKey);
      if (prevIdx !== -1) effectiveChecks.splice(prevIdx, 1);
      effectiveChecks.push(ev);
    } else if (ev.type === "uncheck") {
      checkedSet.delete(ev.masterKey);
      const prevIdx = effectiveChecks.findIndex(x => x.masterKey === ev.masterKey);
      if (prevIdx !== -1) effectiveChecks.splice(prevIdx, 1);
    }
  });

  // Sort effective checks chronologically
  effectiveChecks.sort((a, b) => (a.elapsedMs || 0) - (b.elapsedMs || 0));

  // Track per-cook last elapsedMs to estimate observed step split durations
  const lastElapsedByActor = new Map();
  let highestSectionSeen = 0;

  const enrichedChecks = effectiveChecks.map((ev, idx) => {
    const plan = ev.masterKey ? plannedByKey.get(ev.masterKey) : null;
    const actorKey = ev.actorPk || "unassigned";
    const prevElapsed = lastElapsedByActor.has(actorKey) ? lastElapsedByActor.get(actorKey) : 0;
    const splitMs = Math.max(0, (Number(ev.elapsedMs) || 0) - prevElapsed);
    lastElapsedByActor.set(actorKey, Number(ev.elapsedMs) || 0);

    const sectionNum = Number(ev.sectionNum || plan?.sectionNum || 0);
    const plannedMin = Number(ev.plannedMin || plan?.durationMin || 0);
    const recipeId = ev.recipeId || plan?.recipeId || "";
    const stageId = ev.stageId || plan?.stageId || "";
    const recipeName = ev.recipeName || plan?.recipeName || "";
    const stationLabel = ev.stationLabel || plan?.stationLabel || "";
    const station = ev.station || plan?.station || "";

    let orderFlag = "on_track";
    if (sectionNum > 0) {
      if (highestSectionSeen > 0 && sectionNum < highestSectionSeen) {
        orderFlag = "later";
      } else if (sectionNum > highestSectionSeen + 1 && highestSectionSeen > 0) {
        orderFlag = "early";
      }
      if (sectionNum > highestSectionSeen) highestSectionSeen = sectionNum;
    }

    return {
      ...ev,
      actualOrder: idx + 1,
      splitMs,
      splitMin: Number((splitMs / 60000).toFixed(1)),
      sectionNum,
      plannedMin,
      recipeId,
      stageId,
      recipeName,
      stationLabel,
      station,
      orderFlag
    };
  });

  // Who did what breakdown
  const actorStats = new Map();
  enrichedChecks.forEach(ch => {
    const key = ch.actorPk === "p1" || ch.actorPk === "p2" ? ch.actorPk : "unassigned";
    if (!actorStats.has(key)) {
      actorStats.set(key, {
        key,
        name: key === "unassigned" ? "Unassigned" : displayPersonName(key),
        count: 0,
        stations: new Map(),
        totalSplitMs: 0
      });
    }
    const rec = actorStats.get(key);
    rec.count++;
    rec.totalSplitMs += ch.splitMs;
    const stLbl = ch.stationLabel || "Step";
    rec.stations.set(stLbl, (rec.stations.get(stLbl) || 0) + 1);
  });

  const actorList = ["p1", "p2", "unassigned"]
    .filter(k => actorStats.has(k))
    .map(k => {
      const rec = actorStats.get(k);
      const topStations = Array.from(rec.stations.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([lbl, cnt]) => `${lbl} (${cnt})`);
      return {
        ...rec,
        pct: enrichedChecks.length > 0 ? Math.round((rec.count / enrichedChecks.length) * 100) : 0,
        avgPaceMs: rec.count > 0 ? Math.round(rec.totalSplitMs / rec.count) : 0,
        topStations
      };
    });

  // Build Smart Suggestions for Next Time
  const suggestions = [];
  const totalActualMin = Math.round((Number(run?.totalElapsedMs) || 0) / 60000);
  const { pauseCount, totalPauseMs } = computePauseStats(events);
  const rules = normalizePrepBatchingRules(app.autofillRules?.prepBatching);

  // 1. Step duration tuning suggestions (compare observed split vs plannedMin)
  const durationCandidates = enrichedChecks
    .filter(ch => ch.recipeId && ch.stageId && ch.stageId !== "__portion_label__" && ch.plannedMin > 0 && ch.splitMin >= 1 && ch.splitMin <= 180)
    .map(ch => {
      const diffMin = Math.round(ch.splitMin - ch.plannedMin);
      const ratio = ch.splitMin / ch.plannedMin;
      return { ch, diffMin, ratio, suggestedMin: Math.max(1, Math.round(ch.splitMin)) };
    });

  const slowerSteps = durationCandidates
    .filter(x => x.ratio >= 1.45 && x.diffMin >= 4)
    .sort((a, b) => b.diffMin - a.diffMin)
    .slice(0, 3);

  slowerSteps.forEach(({ ch, suggestedMin }) => {
    suggestions.push({
      kind: "time_increase",
      icon: "⏱️",
      title: `Add time to ${ch.recipeName || "step"} (${ch.stationLabel || "stage"})`,
      detail: `Planned ${ch.plannedMin}m, took ~${suggestedMin}m. Updating this recipe stage will make future prep estimates more accurate.`,
      action: {
        type: "update_stage_dur",
        label: `Set to ${suggestedMin}m`,
        recipeId: ch.recipeId,
        stageId: ch.stageId,
        newDurationMin: suggestedMin
      }
    });
  });

  const fasterSteps = durationCandidates
    .filter(x => chPlannedAtLeast(x.ch, 8) && x.ratio <= 0.55 && x.diffMin <= -4)
    .sort((a, b) => a.diffMin - b.diffMin)
    .slice(0, 2);

  fasterSteps.forEach(({ ch, suggestedMin }) => {
    suggestions.push({
      kind: "time_decrease",
      icon: "⚡",
      title: `Trim time on ${ch.recipeName || "step"} (${ch.stationLabel || "stage"})`,
      detail: `Planned ${ch.plannedMin}m, finished in ~${suggestedMin}m. You can shorten this step's estimate for next time.`,
      action: {
        type: "update_stage_dur",
        label: `Set to ${suggestedMin}m`,
        recipeId: ch.recipeId,
        stageId: ch.stageId,
        newDurationMin: suggestedMin
      }
    });
  });

  // 2. Out-of-order execution insight
  const earlySections = [...new Set(enrichedChecks.filter(ch => ch.orderFlag === "early").map(ch => ch.sectionNum))];
  const laterSections = [...new Set(enrichedChecks.filter(ch => ch.orderFlag === "later").map(ch => ch.sectionNum))];
  if (earlySections.length || laterSections.length) {
    const jumpedList = earlySections.length
      ? earlySections.map(n => `Section ${n}`).join(", ")
      : laterSections.map(n => `Section ${n}`).join(", ");
    suggestions.push({
      kind: "order",
      icon: "🔀",
      title: "Actual order differed from planned sections",
      detail: `Steps in ${jumpedList} were completed out of planned section order. Next time, try reordering sections in Batched → Edit mode or tweaking your Section Priority rule.`
    });
  }

  // 3. Two cooks detected while setting is 1 Cook
  const hasBothCooks = actorStats.has("p1") && actorStats.has("p2");
  if (hasBothCooks && rules.cooksCount === 1) {
    suggestions.push({
      kind: "cooks",
      icon: "👥",
      title: "Both cooks checked off steps!",
      detail: `${displayPersonName("p1")} and ${displayPersonName("p2")} both logged progress, but Profile is set to 1 Cook. Switching to 2 Cooks will calibrate future time estimates.`,
      action: {
        type: "set_two_cooks",
        label: "Switch to 2 Cooks"
      }
    });
  }

  // 4. Workload balance insight when 2 cooks are active
  if (hasBothCooks && enrichedChecks.length >= 4) {
    const p1Pct = actorList.find(a => a.key === "p1")?.pct || 0;
    const p2Pct = actorList.find(a => a.key === "p2")?.pct || 0;
    const dominant = p1Pct >= 75 ? displayPersonName("p1") : (p2Pct >= 75 ? displayPersonName("p2") : "");
    if (dominant) {
      suggestions.push({
        kind: "balance",
        icon: "⚖️",
        title: `${dominant} handled ${Math.max(p1Pct, p2Pct)}% of steps`,
        detail: `Next prep day, try splitting independent sections (like Produce vs. Proteins, or Stove vs. Portioning) so both cooks finish together.`
      });
    }
  }

  // 5. Overall actual vs planned pace
  if (plannedKitchenMin > 0 && totalActualMin > 0) {
    const delta = totalActualMin - plannedKitchenMin;
    if (delta >= Math.max(10, Math.round(plannedKitchenMin * 0.2))) {
      suggestions.push({
        kind: "pace_slow",
        icon: "🧭",
        title: `Prep ran ${formatDurationMin(delta)} longer than planned`,
        detail: `Actual active time was ${formatDurationMin(totalActualMin)} vs ${formatDurationMin(plannedKitchenMin)} planned. Consider reviewing your Active Burners setting or adding a few minutes to prep stages.`
      });
    } else if (delta <= -Math.max(8, Math.round(plannedKitchenMin * 0.15))) {
      suggestions.push({
        kind: "pace_fast",
        icon: "🎉",
        title: `Finished ${formatDurationMin(Math.abs(delta))} faster than planned!`,
        detail: `Great kitchen flow — actual active time was ${formatDurationMin(totalActualMin)} vs ${formatDurationMin(plannedKitchenMin)} planned.`
      });
    }
  }

  // 6. Break / pause summary
  if (pauseCount > 0 && totalPauseMs >= 60000) {
    suggestions.push({
      kind: "breaks",
      icon: "☕",
      title: `Took ${formatShortElapsed(totalPauseMs)} in breaks (${pauseCount} pause${pauseCount === 1 ? "" : "s"})`,
      detail: `Break time was automatically excluded from your active kitchen clock.`
    });
  }

  if (!suggestions.length && enrichedChecks.length > 0) {
    suggestions.push({
      kind: "ok",
      icon: "✨",
      title: "Right on schedule!",
      detail: "Your actual order and step times lined up closely with the plan. Keep checking off steps as you finish them to build more insights."
    });
  }

  return {
    plannedKitchenMin,
    plannedBackgroundMin,
    totalActualMin,
    pauseCount,
    totalPauseMs,
    enrichedChecks,
    actorList,
    suggestions
  };
}

function chPlannedAtLeast(ch, minVal) {
  return Number(ch?.plannedMin || 0) >= minVal;
}

export function openPrepRetroPage(context) {
  activeRetroContext = context;
  const { timer } = context;
  const hasCurrent = timer && (timer.events?.length > 0 || timer.status === "running" || timer.status === "paused");
  selectedRetroRunId = hasCurrent ? "current" : (timer?.history?.[0]?.id || "current");
  renderPrepRetroBody();
  openSheet("prep-retro-backdrop");
}

window.selectRetroRun = function(runId) {
  selectedRetroRunId = runId;
  if (typeof activeRetroContext?.onRefresh === "function") activeRetroContext.onRefresh();
  renderPrepRetroBody();
};

window.retroApplyStageDuration = function(recipeId, stageId, newDurationMin) {
  const rec = (app.recipes || []).find(r => r.id === recipeId);
  if (!rec || !Array.isArray(rec.stages)) {
    toast("Recipe not found", true);
    return;
  }
  const st = rec.stages.find(s => s.id === stageId);
  if (!st) {
    toast("Prep stage not found", true);
    return;
  }
  st.durationMin = Math.max(1, Math.round(Number(newDurationMin) || st.durationMin));
  persist();
  toast(`Updated ${rec.name} stage to ${st.durationMin}m`);
  if (typeof activeRetroContext?.onRefresh === "function") activeRetroContext.onRefresh();
  renderPrepRetroBody();
};

window.retroSwitchToTwoCooks = function() {
  const rules = normalizeAutofillRules(app.autofillRules);
  rules.prepBatching = normalizePrepBatchingRules({ ...rules.prepBatching, cooksCount: 2 });
  app.autofillRules = rules;
  persist();
  toast("Switched Cooks in Kitchen to 2 Cooks");
  if (typeof activeRetroContext?.onRefresh === "function") activeRetroContext.onRefresh();
  renderPrepRetroBody();
};

export function renderPrepRetroHtml(context) {
  activeRetroContext = context;
  const { timer, getElapsedMs, fallbackPlan } = context;
  const runs = [];

  if (timer && (timer.events?.length > 0 || timer.status === "running" || timer.status === "paused")) {
    runs.push({
      id: "current",
      label: `Current Session (${timer.status === "running" ? "Live" : timer.status === "paused" ? "Paused" : "Finished"})`,
      startedAt: timer.startedAt,
      stoppedAt: timer.stoppedAt,
      totalElapsedMs: getElapsedMs(timer),
      completedSteps: timer.events.filter(e => e.type === "check").length,
      totalSteps: fallbackPlan?.summary?.totalSteps || 0,
      plannedKitchenMin: fallbackPlan?.summary?.totalKitchenMin || 0,
      plannedBackgroundMin: fallbackPlan?.summary?.backgroundMin || 0,
      plannedSteps: fallbackPlan?.plannedSteps || [],
      events: timer.events || []
    });
  }

  (timer?.history || []).forEach(h => {
    runs.push({
      ...h,
      label: `${formatDateLabel(h.stoppedAt || h.startedAt)} · ${formatShortElapsed(h.totalElapsedMs)}`
    });
  });

  if (!runs.length) {
    return `
      <div class="ios-card" style="text-align:center; padding:32px 18px;">
        <div style="font-size:28px; margin-bottom:8px;">📊</div>
        <h3 style="margin:0 0 6px; font-size:17px; font-weight:800;">No Prep Runs Recorded Yet</h3>
        <p style="margin:0; font-size:13px; color:var(--text-muted); max-width:340px; margin-inline:auto;">
          Tap <strong>▶ Start Clock</strong> in Recipes or Batched view and check off sticky notes as you cook. Your History &amp; Retro will track who did what, compare actual vs. planned times, and suggest improvements for next time.
        </p>
      </div>
    `;
  }

  const activeRun = runs.find(r => r.id === selectedRetroRunId) || runs[0];
  selectedRetroRunId = activeRun.id;

  const analysis = analyzeRun(activeRun, fallbackPlan);
  const deltaMin = analysis.plannedKitchenMin > 0
    ? analysis.totalActualMin - analysis.plannedKitchenMin
    : null;
  const deltaBadgeHtml = deltaMin === null
    ? ""
    : (Math.abs(deltaMin) <= 3
      ? `<span class="retro-delta-pill is-ok">🎯 On target</span>`
      : (deltaMin < 0
        ? `<span class="retro-delta-pill is-ok">⚡ ${formatDurationMin(Math.abs(deltaMin))} faster</span>`
        : `<span class="retro-delta-pill is-over">+${formatDurationMin(deltaMin)} over plan</span>`));

  const hasHistory = (timer?.history?.length || 0) > 0;
  const runSelectorHtml = (runs.length > 1 || hasHistory) ? `
    <div class="ios-card retro-run-bar">
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
        <label class="retro-run-lbl" for="retro-run-select">Prep Run</label>
        <select id="retro-run-select" class="control rule-select rule-select-wide" onchange="selectRetroRun(this.value)">
          ${runs.map(r => `<option value="${esc(r.id)}" ${r.id === activeRun.id ? "selected" : ""}>${esc(r.label)}</option>`).join("")}
        </select>
      </div>
      ${hasHistory ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="prepTimerClearHistory()">Clear History</button>` : ""}
    </div>
  ` : "";

  const kpiHtml = `
    <div class="retro-kpi-grid num">
      <div class="ios-card retro-kpi-card">
        <div class="retro-kpi-kicker">ACTUAL ACTIVE TIME</div>
        <div class="retro-kpi-val">${formatShortElapsed(activeRun.totalElapsedMs)}</div>
        <div class="retro-kpi-sub">${deltaBadgeHtml || (analysis.pauseCount > 0 ? `${analysis.pauseCount} pause${analysis.pauseCount === 1 ? "" : "s"}` : "Active clock")}</div>
      </div>
      <div class="ios-card retro-kpi-card">
        <div class="retro-kpi-kicker">PLANNED TIME</div>
        <div class="retro-kpi-val">${analysis.plannedKitchenMin > 0 ? `~${formatDurationMin(analysis.plannedKitchenMin)}` : "—"}</div>
        <div class="retro-kpi-sub">${analysis.plannedBackgroundMin > 0 ? `+ 🍲 ${formatDurationMin(analysis.plannedBackgroundMin)} background` : `${analysis.enrichedChecks.length} step${analysis.enrichedChecks.length === 1 ? "" : "s"} logged`}</div>
      </div>
    </div>
  `;

  const cooksHtml = `
    <div class="ios-card stack" style="gap:10px;">
      <div>
        <h4 class="retro-card-title">Who Did What</h4>
        <p class="retro-card-sub">Set your active cook on each device in Profile to attribute every check-off.</p>
      </div>
      ${analysis.actorList.length ? `
        <div class="retro-cooks-list">
          ${analysis.actorList.map(a => `
            <div class="retro-cook-row">
              <div class="retro-cook-head">
                <span class="retro-cook-name">
                  ${a.key !== "unassigned" ? `<span class="p-dot ${a.key}"></span>` : `<span class="p-dot is-empty"></span>`}
                  <strong>${esc(a.name)}</strong>
                </span>
                <span class="retro-cook-metrics num">${a.count} step${a.count === 1 ? "" : "s"} (${a.pct}%) · avg ${formatShortElapsed(a.avgPaceMs)}/step</span>
              </div>
              <div class="retro-cook-bar-track">
                <div class="retro-cook-bar-fill ${a.key}" style="width:${a.pct}%;"></div>
              </div>
              ${a.topStations.length ? `<div class="retro-cook-stations">${esc(a.topStations.join(" · "))}</div>` : ""}
            </div>
          `).join("")}
        </div>
      ` : `<div class="prep-log-empty">No steps checked off in this run yet.</div>`}
    </div>
  `;

  const suggestionsHtml = `
    <div class="ios-card stack" style="gap:10px;">
      <div>
        <h4 class="retro-card-title">Suggestions for Next Time</h4>
        <p class="retro-card-sub">Based on actual vs. planned order, step pace, and cook breakdown.</p>
      </div>
      <div class="retro-suggestions-list">
        ${analysis.suggestions.map(s => `
          <div class="retro-suggestion-item">
            <span class="retro-sug-icon" aria-hidden="true">${s.icon}</span>
            <div class="retro-sug-body">
              <div class="retro-sug-title">${esc(s.title)}</div>
              <div class="retro-sug-detail">${esc(s.detail)}</div>
            </div>
            ${s.action?.type === "update_stage_dur" ? `
              <button type="button" class="btn btn-xs btn-tint-blue btn-pill" onclick="retroApplyStageDuration('${esc(s.action.recipeId)}', '${esc(s.action.stageId)}', ${s.action.newDurationMin})">
                ${esc(s.action.label)}
              </button>
            ` : (s.action?.type === "set_two_cooks" ? `
              <button type="button" class="btn btn-xs btn-tint-blue btn-pill" onclick="retroSwitchToTwoCooks()">
                ${esc(s.action.label)}
              </button>
            ` : "")}
          </div>
        `).join("")}
      </div>
    </div>
  `;

  const comparisonHtml = `
    <div class="ios-card stack" style="gap:10px;">
      <div>
        <h4 class="retro-card-title">Actual vs. Planned Order</h4>
        <p class="retro-card-sub">Exact sequence of completed steps compared to their planned section and duration.</p>
      </div>
      ${analysis.enrichedChecks.length ? `
        <div class="retro-order-list">
          ${analysis.enrichedChecks.map(ch => `
            <div class="retro-order-row">
              <span class="retro-order-num num">#${ch.actualOrder}</span>
              <div class="retro-order-main">
                <div class="retro-order-title">${esc(ch.label)}</div>
                <div class="retro-order-meta num">
                  ${ch.actorPk ? `<span class="retro-actor-tag"><span class="p-dot ${ch.actorPk}"></span>${esc(ch.actorName || displayPersonName(ch.actorPk))}</span>` : ""}
                  ${ch.sectionNum > 0 ? `<span class="cat-pill">Plan Sec ${ch.sectionNum}</span>` : ""}
                  ${ch.orderFlag === "early" ? `<span class="retro-flag-pill is-early">Done Early</span>` : ""}
                  ${ch.orderFlag === "later" ? `<span class="retro-flag-pill is-later">Done Later</span>` : ""}
                  ${ch.plannedMin > 0 ? `<span class="retro-split-text">Δ ${formatShortElapsed(ch.splitMs)} vs ${ch.plannedMin}m plan</span>` : `<span class="retro-split-text">Δ ${formatShortElapsed(ch.splitMs)}</span>`}
                </div>
              </div>
              <div class="retro-order-time num">
                <span class="prep-log-elapsed">+${formatShortElapsed(ch.elapsedMs)}</span>
                <span class="prep-log-clock">${esc(formatClock(ch.at))}</span>
              </div>
            </div>
          `).join("")}
        </div>
      ` : `<div class="prep-log-empty">Check off sticky notes while the clock is running to compare actual vs. planned order.</div>`}
    </div>
  `;

  return `${runSelectorHtml}${kpiHtml}${cooksHtml}${suggestionsHtml}${comparisonHtml}`;
}

export function renderPrepRetroBody() {
  const body = document.getElementById("prep-retro-body");
  if (!body || !activeRetroContext) return;
  body.innerHTML = renderPrepRetroHtml(activeRetroContext);
}

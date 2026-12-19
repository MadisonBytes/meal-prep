import { TAB_SUBTITLES, TAB_TITLES } from "./config.js";
import { addDaysIso, currentMondayIso, formatHumanDate } from "./dates.js";
import { app, getActiveSession, getActiveSessionDates, persist, renderProfileSettingsFields } from "./state.js";
import { renderPlanner } from "./calendar.js";
import { renderProfiles } from "./profile.js";
import { renderGrocery } from "./grocery.js";
import { renderPortions } from "./portions.js";

export function getActiveBatchRange() {
  const session = getActiveSession();
  const baseMon = session?.startDate || app.activeWeekStart || currentMondayIso;
  const mode = app.batchScope?.mode || "session";
  if (mode === "session") {
    const dates = getActiveSessionDates();
    const s = dates[0] || baseMon;
    const e = dates[dates.length - 1] || addDaysIso(s, 6);
    return { startIso: s, endIso: e, key: `session_${session.id}_${s}_${e}` };
  }
  if (mode === "next1w") {
    const s = addDaysIso(baseMon, 7);
    return { startIso: s, endIso: addDaysIso(s, 6), key: `next1w_${s}` };
  }
  if (mode === "2w") {
    return { startIso: baseMon, endIso: addDaysIso(baseMon, 13), key: `2w_${baseMon}` };
  }
  if (mode === "4w") {
    return { startIso: baseMon, endIso: addDaysIso(baseMon, 27), key: `4w_${baseMon}` };
  }
  if (mode === "custom") {
    const s = app.batchScope?.customStart || baseMon;
    const e = app.batchScope?.customEnd && app.batchScope.customEnd >= s ? app.batchScope.customEnd : addDaysIso(s, 6);
    return { startIso: s, endIso: e, key: `custom_${s}_${e}` };
  }
  return { startIso: baseMon, endIso: addDaysIso(baseMon, 6), key: `1w_${baseMon}` };
}

window.setBatchScopeMode = function(mode) {
  app.batchScope = {
    ...(app.batchScope || {}),
    mode,
    customStart: app.batchScope?.customStart || app.activeWeekStart,
    customEnd: app.batchScope?.customEnd || addDaysIso(app.activeWeekStart, 13)
  };
  persist(false);
  if (app.tab === "grocery") renderGrocery();
  if (app.tab === "portions") renderPortions();
};

window.setBatchCustomDates = function(startVal, endVal) {
  const s = startVal || app.activeWeekStart;
  const e = (endVal && endVal >= s) ? endVal : s;
  app.batchScope = { mode: "custom", customStart: s, customEnd: e };
  persist(false);
  if (app.tab === "grocery") renderGrocery();
  if (app.tab === "portions") renderPortions();
};

export function renderScopeBar(targetId) {
  const el = document.getElementById(targetId);
  if (!el) return;
  const session = getActiveSession();
  const mode = app.batchScope?.mode || "session";
  const { startIso, endIso } = getActiveBatchRange();
  const presets = [
    { id: "session", label: `Session (${session.weeks}w)` },
    { id: "1w", label: "1 Week" },
    { id: "2w", label: "2 Weeks" },
    { id: "4w", label: "4 Weeks" },
    { id: "custom", label: "Custom" }
  ];
  el.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px;">
      <div class="scope-pills">
        ${presets.map(p => `<button type="button" class="scope-chip ${mode === p.id ? "active" : ""}" onclick="setBatchScopeMode('${p.id}')">${p.label}</button>`).join("")}
      </div>
      <strong class="num" style="font-size:12px; color:var(--text-secondary);">${formatHumanDate(startIso)} – ${formatHumanDate(endIso, true)}</strong>
    </div>
    ${mode === "custom" ? `
      <div class="compact-date-row">
        <input type="date" id="${targetId}-start" class="control date-compact" value="${startIso}" onchange="setBatchCustomDates(this.value, document.getElementById('${targetId}-end').value)" />
        <span style="font-size:12px; color:var(--text-muted);">to</span>
        <input type="date" id="${targetId}-end" class="control date-compact" value="${endIso}" onchange="setBatchCustomDates(document.getElementById('${targetId}-start').value, this.value)" />
      </div>
    ` : ""}
  `;
}

/* =====================================================================
   NAVIGATION & DYNAMIC HEADER TITLE
   ===================================================================== */
export function updateRecipeBadge() {
  const el = document.getElementById("nav-recipe-count");
  if (el) el.textContent = String(app.recipes.length);
}

function syncTopHeaderTitle() {
  const pageLabel = TAB_TITLES[app.tab] || "Calendar";
  const h1 = document.getElementById("top-page-title");
  const sub = document.getElementById("header-subtitle");
  if (h1) h1.textContent = pageLabel;
  if (sub && app.tab !== "planner") {
    sub.textContent = TAB_SUBTITLES[app.tab] || "";
  }
  document.title = `${pageLabel} — Meal Prep`;
}

export function renderCurrentTab() {
  syncTopHeaderTitle();
  updateRecipeBadge();
  if (app.tab === "planner") renderPlanner();
  else if (app.tab === "grocery") renderGrocery();
  else if (app.tab === "portions") renderPortions();
  else if (app.tab === "recipes") renderRecipes();
  else if (app.tab === "profile") { renderProfiles(); renderProfileSettingsFields(); }
}

window.goTab = function(tabName) {
  if (!["planner", "grocery", "portions", "recipes", "profile"].includes(tabName)) return;
  app.tab = tabName;
  persist(false);
  ["planner", "grocery", "portions", "recipes", "profile"].forEach(t => {
    document.getElementById(`sec-${t}`)?.classList.toggle("hidden", t !== tabName);
    document.getElementById(`nav-${t}`)?.classList.toggle("active", t === tabName);
  });
  renderCurrentTab();
  window.scrollTo({ top: 0, behavior: "smooth" });
};

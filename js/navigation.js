import { TAB_SUBTITLES, TAB_TITLES } from "./config.js";
import { addDaysIso, currentMondayIso, formatHumanDate, formatSessionDurationBadge, formatSessionRange } from "./dates.js";
import { esc } from "./utils.js";
import { app, getActiveSession, getActiveSessionDates, persist, renderProfileSettingsFields } from "./state.js";
import { renderPlanner } from "./calendar.js";
import { renderProfiles } from "./profile.js";
import { renderGrocery } from "./grocery.js";
import { renderPortions } from "./portions.js";

export function getActiveBatchRange() {
  const session = getActiveSession();
  const dates = getActiveSessionDates();
  const wf = app.batchScope?.weekFilter;
  const totalWeeks = Math.max(1, Math.ceil(dates.length / 7));

  if (typeof wf === "number" && wf >= 0 && wf < totalWeeks) {
    const chunk = dates.slice(wf * 7, wf * 7 + 7);
    const s = chunk[0] || session.startDate || currentMondayIso;
    const e = chunk[chunk.length - 1] || s;
    return { startIso: s, endIso: e, key: `sess_${session.id}_wk${wf}_${s}_${e}` };
  }

  const s = dates[0] || session.startDate || currentMondayIso;
  const e = dates[dates.length - 1] || session.endDate || s;
  return { startIso: s, endIso: e, key: `sess_${session.id}_all_${s}_${e}` };
}

window.setSessionScopeWeek = function(val) {
  const dates = getActiveSessionDates();
  const totalWeeks = Math.max(1, Math.ceil(dates.length / 7));
  const nextWf = (val === "all")
    ? "all"
    : Math.max(0, Math.min(totalWeeks - 1, Number(val) || 0));
  app.batchScope = { weekFilter: nextWf };
  persist(false);
  if (app.tab === "grocery") renderGrocery();
  if (app.tab === "portions") renderPortions();
};

export function renderScopeBar(targetId) {
  const el = document.getElementById(targetId);
  if (!el) return;
  const session = getActiveSession();
  const dates = getActiveSessionDates();
  const totalWeeks = Math.max(1, Math.ceil(dates.length / 7));
  const wf = (typeof app.batchScope?.weekFilter === "number" && app.batchScope.weekFilter < totalWeeks)
    ? app.batchScope.weekFilter
    : "all";
  const { startIso, endIso } = getActiveBatchRange();
  const durBadge = formatSessionDurationBadge(session.startDate, session.endDate);
  const fullRange = formatSessionRange(session.startDate, session.endDate, true);
  const activeRange = startIso === endIso ? formatHumanDate(startIso, true) : `${formatHumanDate(startIso)} – ${formatHumanDate(endIso, true)}`;

  const weekPillsHtml = totalWeeks > 1 ? `
    <div class="scope-week-row">
      <div class="scope-pills">
        <button type="button" class="scope-chip ${wf === "all" ? "active" : ""}" onclick="setSessionScopeWeek('all')">Full Session (${durBadge})</button>
        ${Array.from({ length: totalWeeks }, (_, idx) => `
          <button type="button" class="scope-chip ${wf === idx ? "active" : ""}" onclick="setSessionScopeWeek(${idx})">Week ${idx + 1}</button>
        `).join("")}
      </div>
      <span class="num" style="font-size:12px; font-weight:600; color:var(--text-muted);">${esc(activeRange)}</span>
    </div>
  ` : "";

  el.innerHTML = `
    <div class="scope-session-top">
      <button type="button" class="scope-session-pick" onclick="openSessionManager()" aria-label="Switch meal prep session">
        <div class="scope-session-eyebrow">Meal Prep Session</div>
        <div class="scope-session-title-row">
          <strong class="scope-session-name">${esc(session.name)}</strong>
          <span class="session-weeks-badge num">${durBadge}</span>
          <span style="font-size:14px; color:var(--text-muted); font-weight:700;">⌄</span>
        </div>
        <div class="scope-session-dates num">${esc(fullRange)}</div>
      </button>
      <div class="scope-session-actions">
        <button type="button" class="btn btn-sm btn-tint-blue" onclick="openNewSessionModal()">+ New Session</button>
      </div>
    </div>
    ${weekPillsHtml}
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
  if (sub) {
    if (["planner", "grocery", "portions"].includes(app.tab)) {
      const session = getActiveSession();
      sub.textContent = `${session.name} • ${formatSessionDurationBadge(session.startDate, session.endDate)}`;
    } else {
      sub.textContent = TAB_SUBTITLES[app.tab] || "";
    }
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

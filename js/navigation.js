import { TAB_SUBTITLES, TAB_TITLES } from "./config.js";
import { currentMondayIso, formatSessionDurationBadge, formatSessionRange } from "./dates.js";
import { esc } from "./utils.js";
import { app, getActiveSession, getActiveSessionDates, persist, renderProfileSettingsFields } from "./state.js";
import { renderPlanner } from "./calendar.js";
import { renderProfiles } from "./profile.js";
import { renderGrocery } from "./grocery.js";
import { renderPortions } from "./portions.js";

export function getActiveBatchRange() {
  const session = getActiveSession();
  const dates = getActiveSessionDates();
  const s = dates[0] || session.startDate || currentMondayIso;
  const e = dates[dates.length - 1] || session.endDate || s;
  return { startIso: s, endIso: e, key: `sess_${session.id}_all_${s}_${e}` };
}

export function renderScopeBar(targetId) {
  const el = document.getElementById(targetId);
  if (!el) return;
  const session = getActiveSession();
  const sorted = [...(app.sessions || [])].sort((a, b) => b.startDate.localeCompare(a.startDate));
  const durBadge = formatSessionDurationBadge(session.startDate, session.endDate);
  const fullRange = formatSessionRange(session.startDate, session.endDate, true);
  const selectId = `${targetId}-select`;

  const optionsHtml = sorted.map(s => {
    const sDur = formatSessionDurationBadge(s.startDate, s.endDate);
    const sRange = formatSessionRange(s.startDate, s.endDate);
    const label = s.name === sRange ? `${s.name} (${sDur})` : `${s.name} • ${sDur} (${sRange})`;
    return `<option value="${esc(s.id)}" ${s.id === session.id ? "selected" : ""}>${esc(label)}</option>`;
  }).join("");

  el.innerHTML = `
    <div class="scope-bar-head">
      <label class="scope-session-eyebrow" for="${esc(selectId)}">Meal Prep Session</label>
      <span class="scope-session-dates num">${esc(durBadge)} • ${esc(fullRange)}</span>
    </div>
    <div class="session-select-wrap">
      <select id="${esc(selectId)}" class="session-select-control" aria-label="Select meal prep session" onchange="selectSession(this.value)">
        ${optionsHtml}
      </select>
      <span class="session-select-chevron" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
      </span>
    </div>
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
  const planBtn = document.getElementById("header-plan-btn");
  if (h1) h1.textContent = pageLabel;

  const isPlanTab = ["planner", "grocery", "portions"].includes(app.tab);
  const printBtn = document.getElementById("header-print-btn");
  if (printBtn) {
    printBtn.classList.toggle("hidden", app.tab !== "portions");
  }
  if (planBtn) {
    planBtn.classList.toggle("is-interactive", isPlanTab);
    planBtn.disabled = !isPlanTab;
  }
  if (sub) {
    if (isPlanTab) {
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

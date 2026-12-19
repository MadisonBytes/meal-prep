import { DAY_NAMES, MEAL_SLOTS, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { closeSheet, confirmAction, esc, openSheet, setPersonNameResolver, toast } from "./utils.js";
import { addDaysIso, addMonthsYm, currentMondayIso, formatHumanDate, formatMonthLabel, formatSessionDurationBadge, formatSessionRange, getDowIndex, getMondayIso, getSessionDates, getWeekDates, parseIsoDate, toYearMonth, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe, isMultiSlot } from "./models.js";
import { app, createSessionRecord, getActiveSession, getActiveSessionDates, persist } from "./state.js";
import { renderCurrentTab } from "./navigation.js";

/* =====================================================================
   CALENDAR & MACRO CALCULATIONS (INCLUDING SIDES)
   ===================================================================== */
let listWeekFilter = "all"; // "all" | 0 | 1 | ...
let sessionFormMode = null; // null | { mode: "new"|"edit", id?, name, startDate, endDate, pickStep: "start"|"end", viewYm }
let mealEditCtx = null; // null | { iso, slot, items: [{ pk, idx }] }

export function displayPersonName(pk) {
  return String(app.people?.[pk]?.name || "").trim() || (pk === "p1" ? "Person 1" : "Person 2");
}
setPersonNameResolver(displayPersonName);

export function macrosForPortions(recipeId, portions) {
  if (!recipeId) return { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const raw = app.recipes.find(x => x && x.id === recipeId);
  if (!raw) return { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const r = hydrateRecipe(raw);
  const srv = r.servings > 0 ? r.servings : 1;
  const f = Math.max(0, Number(portions) || 0) / srv;
  return { calories: r.totalCalories * f, protein: r.totalProtein * f, carbs: r.totalCarbs * f, fat: r.totalFat * f };
}

function macrosForEntryWithSides(entry) {
  if (!entry?.recipeId) return { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const m = macrosForPortions(entry.recipeId, entry.portions ?? 1);
  (entry.sides || []).forEach(side => {
    if (side?.recipeId) {
      const sm = macrosForPortions(side.recipeId, side.portions ?? 1);
      m.calories += sm.calories;
      m.protein += sm.protein;
      m.carbs += sm.carbs;
      m.fat += sm.fat;
    }
  });
  return m;
}

export function dayTotals(iso) {
  const rec = app.days?.[iso] || {};
  const out = { p1: { calories: 0, protein: 0, carbs: 0, fat: 0 }, p2: { calories: 0, protein: 0, carbs: 0, fat: 0 } };
  MEAL_SLOTS.forEach(s => {
    ["p1", "p2"].forEach(pk => {
      getPersonSlotList(rec[s], pk, s).forEach(entry => {
        if (entry?.recipeId) {
          const m = macrosForEntryWithSides(entry);
          out[pk].calories += m.calories;
          out[pk].protein += m.protein;
          out[pk].carbs += m.carbs;
          out[pk].fat += m.fat;
        }
      });
    });
  });
  return out;
}

function countSessionMeals(dates) {
  let count = 0;
  dates.forEach(iso => {
    const rec = app.days?.[iso];
    if (!rec) return;
    MEAL_SLOTS.forEach(s => {
      ["p1", "p2"].forEach(pk => {
        getPersonSlotList(rec[s], pk, s).forEach(e => {
          if (e?.recipeId) count++;
        });
      });
    });
  });
  return count;
}

function formatPortionShort(val) {
  const n = Number(val) || 0;
  return Number(n.toFixed(2)).toString();
}

/* =====================================================================
   SESSION BAR & CALORIE SUMMARY
   ===================================================================== */
function renderSessionBar() {
  const wrap = document.getElementById("session-bar");
  if (!wrap) return;
  const session = getActiveSession();
  const rangeLabel = formatSessionRange(session.startDate, session.endDate, true);
  const durBadge = formatSessionDurationBadge(session.startDate, session.endDate);
  const sessionCount = (app.sessions || []).length;

  wrap.innerHTML = `
    <div class="session-card-bar">
      <button type="button" class="session-selector-btn" onclick="openSessionManager()" aria-label="Switch or manage meal prep sessions">
        <div class="session-selector-main">
          <span class="scope-session-eyebrow">Meal Prep Session${sessionCount > 1 ? ` (${sessionCount})` : ""}</span>
          <div class="session-selector-top">
            <span class="session-selector-name">${esc(session.name)}</span>
            <span class="session-weeks-badge num">${durBadge}</span>
            <span class="session-selector-chevron" aria-hidden="true">⌄</span>
          </div>
          <span class="session-selector-sub num">${esc(rangeLabel)}</span>
        </div>
      </button>

      <div class="session-bar-actions">
        <button type="button" class="btn btn-sm btn-tint-indigo" onclick="balanceWeekPortions()">Balance</button>
        <button type="button" class="btn btn-sm btn-tint-blue" onclick="openNewSessionModal()">+ New</button>
      </div>
    </div>
  `;
}

function renderCalorieSummary() {
  const wrap = document.getElementById("calendar-calorie-summary");
  if (!wrap) return;
  const dates = getActiveSessionDates();

  const sessSum = { p1: { calories: 0, protein: 0, plannedDays: 0 }, p2: { calories: 0, protein: 0, plannedDays: 0 } };
  dates.forEach(d => {
    const dt = dayTotals(d);
    if (dt.p1.calories > 0) sessSum.p1.plannedDays++;
    if (dt.p2.calories > 0) sessSum.p2.plannedDays++;
    sessSum.p1.calories += dt.p1.calories;
    sessSum.p1.protein += dt.p1.protein;
    sessSum.p2.calories += dt.p2.calories;
    sessSum.p2.protein += dt.p2.protein;
  });

  const totalDays = dates.length;
  const subText = `${Math.max(sessSum.p1.plannedDays, sessSum.p2.plannedDays)} / ${totalDays} days planned`;

  wrap.innerHTML = `
    <div class="cal-summary-head">
      <span class="cal-summary-title">Daily Avg • Calorie Summary</span>
      <span class="cal-summary-sub num">${esc(subText)}</span>
    </div>
    <div class="cal-summary-grid">
      ${["p1", "p2"].map(pk => {
        const goal = Number(app.people[pk]?.calories) || 0;
        const activeDays = sessSum[pk].plannedDays || totalDays || 1;
        const avgCal = Math.round(sessSum[pk].calories / activeDays);
        const avgPro = Math.round(sessSum[pk].protein / activeDays);
        const pct = goal > 0 ? Math.min(100, Math.round((avgCal / goal) * 100)) : 0;
        const overGoal = goal > 0 && avgCal > goal * 1.08;
        const barColor = overGoal ? "var(--danger)" : (pk === "p1" ? "var(--p1)" : "var(--p2)");

        return `
          <div class="cal-person-box ${pk}">
            <div class="cal-person-top">
              <span class="cal-person-name">${esc(displayPersonName(pk))}</span>
              <span class="cal-person-val">${avgCal.toLocaleString()}<span class="cal-person-goal">${goal ? `/${goal.toLocaleString()}` : ""}</span></span>
            </div>
            <div class="meter"><div class="meter-fill" style="width:${pct}%; background:${barColor};"></div></div>
            <div class="cal-person-foot">
              <span>${sessSum[pk].plannedDays}d planned</span>
              <span>${avgPro}g P</span>
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function renderPlannerViewControls() {
  const wrap = document.getElementById("planner-view-controls");
  if (!wrap) return;
  const dates = getActiveSessionDates();
  const totalWeeks = Math.max(1, Math.ceil(dates.length / 7));

  if (listWeekFilter !== "all" && (typeof listWeekFilter !== "number" || listWeekFilter >= totalWeeks)) {
    listWeekFilter = "all";
  }

  if (totalWeeks <= 1) {
    wrap.innerHTML = "";
    wrap.classList.add("hidden");
    return;
  }

  wrap.classList.remove("hidden");
  wrap.innerHTML = `
    <div class="session-week-pills">
      <button type="button" class="week-filter-pill ${listWeekFilter === "all" ? "active" : ""}" onclick="setListWeekFilter('all')">All (${dates.length}d)</button>
      ${Array.from({ length: totalWeeks }, (_, idx) => `
        <button type="button" class="week-filter-pill ${listWeekFilter === idx ? "active" : ""}" onclick="setListWeekFilter(${idx})">Week ${idx + 1}</button>
      `).join("")}
    </div>
  `;
}

/* =====================================================================
   QUICK LIST VIEW (CLEAN DAY-BY-DAY MEAL & CALORIE BREAKDOWN)
   ===================================================================== */
function buildDayMealRows(iso) {
  const rec = app.days?.[iso] || {};
  const rows = [];

  MEAL_SLOTS.forEach(slot => {
    const p1List = getPersonSlotList(rec[slot], "p1", slot).map((e, idx) => ({ e, idx })).filter(x => x.e?.recipeId);
    const p2List = getPersonSlotList(rec[slot], "p2", slot).map((e, idx) => ({ e, idx })).filter(x => x.e?.recipeId);
    const usedP2 = new Set();

    p1List.forEach(({ e: e1, idx: idx1 }) => {
      const r1 = hydrateRecipe(app.recipes.find(x => x && x.id === e1.recipeId) || {});
      const sideIds1 = (e1.sides || []).map(s => s.recipeId).sort().join(",");
      const matchP2 = p2List.find(({ e: e2, idx: idx2 }) =>
        !usedP2.has(idx2) && e2.recipeId === e1.recipeId && (e2.sides || []).map(s => s.recipeId).sort().join(",") === sideIds1
      );

      if (matchP2) {
        usedP2.add(matchP2.idx);
        const m1 = macrosForEntryWithSides(e1);
        const m2 = macrosForEntryWithSides(matchP2.e);
        const sideNames = (e1.sides || [])
          .map(s => app.recipes.find(x => x && x.id === s.recipeId)?.name)
          .filter(Boolean);
        rows.push({
          slot,
          items: [
            { pk: "p1", idx: idx1 },
            { pk: "p2", idx: matchP2.idx }
          ],
          name: r1.name,
          sideNames,
          tags: [
            { pk: "p1", portions: e1.portions ?? 1, cal: Math.round(m1.calories) },
            { pk: "p2", portions: matchP2.e.portions ?? 1, cal: Math.round(m2.calories) }
          ]
        });
      } else {
        const m1 = macrosForEntryWithSides(e1);
        const sideNames = (e1.sides || [])
          .map(s => app.recipes.find(x => x && x.id === s.recipeId)?.name)
          .filter(Boolean);
        rows.push({
          slot,
          items: [{ pk: "p1", idx: idx1 }],
          name: r1.name,
          sideNames,
          tags: [{ pk: "p1", portions: e1.portions ?? 1, cal: Math.round(m1.calories) }]
        });
      }
    });

    p2List.forEach(({ e: e2, idx: idx2 }) => {
      if (usedP2.has(idx2)) return;
      const r2 = hydrateRecipe(app.recipes.find(x => x && x.id === e2.recipeId) || {});
      const m2 = macrosForEntryWithSides(e2);
      const sideNames = (e2.sides || [])
        .map(s => app.recipes.find(x => x && x.id === s.recipeId)?.name)
        .filter(Boolean);
      rows.push({
        slot,
        items: [{ pk: "p2", idx: idx2 }],
        name: r2.name,
        sideNames,
        tags: [{ pk: "p2", portions: e2.portions ?? 1, cal: Math.round(m2.calories) }]
      });
    });
  });

  return rows;
}

function renderSessionListView() {
  const wrap = document.getElementById("session-list-view");
  if (!wrap) return;
  const allDates = getActiveSessionDates();
  const totalWeeks = Math.max(1, Math.ceil(allDates.length / 7));
  const weekIndices = listWeekFilter === "all"
    ? Array.from({ length: totalWeeks }, (_, i) => i)
    : [listWeekFilter];

  wrap.innerHTML = weekIndices.map(wkIdx => {
    const wkDates = allDates.slice(wkIdx * 7, wkIdx * 7 + 7);
    if (!wkDates.length) return "";
    const wkRange = wkDates.length === 1
      ? formatHumanDate(wkDates[0])
      : `${formatHumanDate(wkDates[0])} – ${formatHumanDate(wkDates[wkDates.length - 1])}`;

    const dayCardsHtml = wkDates.map(iso => {
      const dowIdx = getDowIndex(iso);
      const dt = dayTotals(iso);
      const p1Cal = Math.round(dt.p1.calories);
      const p2Cal = Math.round(dt.p2.calories);
      const isToday = iso === todayIso;
      const rows = buildDayMealRows(iso);

      return `
        <div class="session-day-card ${isToday ? "is-today" : ""}">
          <div class="session-day-head">
            <div class="session-day-head-left" style="cursor:default;">
              <span class="session-day-name">${DAY_NAMES[dowIdx].slice(0, 3)}, ${formatHumanDate(iso)}</span>
              ${isToday ? `<span class="session-today-tag">Today</span>` : ""}
            </div>
            <div class="session-day-head-right">
              <div class="day-cal-pills num">
                <span class="day-cal-pill ${p1Cal ? "p1" : "empty"}"><span class="p-dot p1"></span>${p1Cal.toLocaleString()}</span>
                <span class="day-cal-pill ${p2Cal ? "p2" : "empty"}"><span class="p-dot p2"></span>${p2Cal.toLocaleString()}</span>
              </div>
              <button type="button" class="day-quick-add-btn" onclick="openQuickAddMeal('${iso}')" aria-label="Add meal for ${formatHumanDate(iso)}">+</button>
            </div>
          </div>

          ${rows.length ? `
            <div class="session-day-meals">
              ${rows.map(row => {
                const itemsArg = encodeURIComponent(JSON.stringify(row.items));
                return `
                  <button type="button" class="session-meal-row" onclick="openMealEditSheet('${iso}', '${row.slot}', '${itemsArg}')">
                    <div class="session-meal-left">
                      <span class="slot-tag ${row.slot}">${row.slot === "Breakfast" ? "Brkfst" : row.slot}</span>
                      <div class="session-meal-info">
                        <span class="session-meal-name">${esc(row.name)}</span>
                        ${row.sideNames.length ? `<span class="session-meal-sides">+ ${esc(row.sideNames.join(", "))}</span>` : ""}
                      </div>
                    </div>
                    <div class="session-meal-right num">
                      ${row.tags.map(t => `
                        <span class="meal-person-tag ${t.pk}">
                          <span class="p-dot ${t.pk}"></span>
                          <span>${formatPortionShort(t.portions)} srv · ${t.cal}</span>
                        </span>
                      `).join("")}
                    </div>
                  </button>
                `;
              }).join("")}
            </div>
          ` : `
            <div class="session-day-empty">
              <span>No meals scheduled</span>
              <button type="button" class="btn btn-xs btn-tint-blue" onclick="openQuickAddMeal('${iso}')">+ Add Meal</button>
            </div>
          `}
        </div>
      `;
    }).join("");

    return `
      <div class="session-week-group">
        ${totalWeeks > 1 ? `
          <div class="session-week-header">
            <span class="session-week-title">Week ${wkIdx + 1}</span>
            <span class="session-week-dates num">${wkRange}</span>
          </div>
        ` : ""}
        <div class="session-days-grid">${dayCardsHtml}</div>
      </div>
    `;
  }).join("");
}

export function renderPlanner() {
  const session = getActiveSession();
  const sessionDates = getActiveSessionDates();
  app.activeWeekStart = session.startDate;
  if (!sessionDates.includes(app.selectedDayIso)) {
    app.selectedDayIso = sessionDates.includes(todayIso) ? todayIso : sessionDates[0];
  }

  document.getElementById("header-subtitle").textContent = `${session.name} • ${formatSessionDurationBadge(session.startDate, session.endDate)}`;

  renderSessionBar();
  renderCalorieSummary();
  renderPlannerViewControls();
  renderSessionListView();

  // If the manual serving editor sheet is open, keep it synced live
  if (mealEditCtx && !document.getElementById("meal-edit-backdrop")?.classList.contains("hidden")) {
    renderMealEditSheetBody();
  }
}

window.setListWeekFilter = function(val) {
  listWeekFilter = val === "all" ? "all" : Number(val);
  renderPlanner();
};

/* =====================================================================
   MEAL SERVING & SIDES QUICK EDITOR SHEET (EDIT SERVINGS BY HAND)
   ===================================================================== */
function getSlotEntry(iso, slot, pk, idx) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return null;
  return isMultiSlot(slot) ? getPersonSlotList(rec, pk, slot)[idx] : rec[pk];
}

function renderMealEditSheetBody() {
  if (!mealEditCtx) return;
  const { iso, slot, items } = mealEditCtx;
  const titleEl = document.getElementById("meal-edit-title");
  const subEl = document.getElementById("meal-edit-sub");
  const body = document.getElementById("meal-edit-body");
  if (!body) return;

  const activeItems = items
    .map(it => ({ ...it, entry: getSlotEntry(iso, slot, it.pk, it.idx) }))
    .filter(it => Boolean(it.entry?.recipeId));

  if (!activeItems.length) {
    mealEditCtx = null;
    closeSheet("meal-edit-backdrop");
    return;
  }

  const firstR = hydrateRecipe(app.recipes.find(x => x && x.id === activeItems[0].entry.recipeId) || {});
  const dow = DAY_NAMES[getDowIndex(iso)].slice(0, 3);
  if (titleEl) titleEl.textContent = firstR.name;
  if (subEl) subEl.textContent = `${slot} • ${dow}, ${formatHumanDate(iso)}`;

  const primaryItem = activeItems[0];

  body.innerHTML = `
    ${activeItems.map(({ pk, idx, entry }) => {
      const r = hydrateRecipe(app.recipes.find(x => x && x.id === entry.recipeId) || {});
      const m = macrosForEntryWithSides(entry);
      const port = entry.portions ?? 1;
      const attachedSides = entry.sides || [];
      const suggestedSideRecipes = (r.suggestedSideIds || [])
        .filter(sid => !attachedSides.some(as => as.recipeId === sid))
        .map(sid => app.recipes.find(x => x && x.id === sid))
        .filter(Boolean)
        .map(hydrateRecipe);

      return `
        <div class="meal-edit-person-card ${pk}">
          <div class="meal-edit-person-head num">
            <span class="meal-edit-person-name">
              <span class="p-dot ${pk}"></span>
              <span>${esc(displayPersonName(pk))}</span>
            </span>
            <span style="font-size:12.5px; font-weight:700; color:var(--text-secondary);">${Math.round(m.calories)} kcal • ${Math.round(m.protein)}g P</span>
          </div>

          <div class="portion-stepper-row">
            <div style="display:flex; align-items:center; gap:8px;">
              <div class="ios-stepper num">
                <button type="button" onclick="stepSlotPortions('${iso}', '${slot}', '${pk}', -0.25, ${idx})">−</button>
                <input type="number" step="any" min="0.01" max="20" value="${port}"
                  onchange="inlineSetPortions('${iso}', '${slot}', '${pk}', this.value, ${idx})" />
                <button type="button" onclick="stepSlotPortions('${iso}', '${slot}', '${pk}', 0.25, ${idx})">+</button>
              </div>
              <span style="font-size:12.5px; font-weight:600; color:var(--text-secondary);">servings</span>
            </div>
            <button type="button" class="btn btn-xs btn-danger-tint" onclick="clearSlotMeal('${iso}', '${slot}', '${pk}', ${idx})">Remove</button>
          </div>

          <div class="sides-subpanel">
            ${attachedSides.map((side, sIdx) => {
              const sr = app.recipes.find(x => x && x.id === side.recipeId);
              const hsr = sr ? hydrateRecipe(sr) : null;
              return `
                <div class="side-row-card">
                  <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
                    <span style="font-size:12.5px; font-weight:700; color:var(--text-primary);">+ ${esc(hsr ? hsr.name : "Side")}</span>
                    <button type="button" class="clear-circle-btn" style="width:26px; height:26px; font-size:11px;" onclick="removeSideFromSlot('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx})">✕</button>
                  </div>
                  <div style="display:flex; align-items:center; gap:8px;" class="num">
                    <div class="ios-stepper" style="height:30px;">
                      <button type="button" style="width:26px; height:30px; font-size:15px;" onclick="stepSidePortions('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx}, -0.25)">−</button>
                      <input type="number" style="width:48px; height:30px; font-size:14px;" step="any" min="0.01" max="20" value="${side.portions ?? 1}"
                        onchange="setSidePortions('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx}, this.value)" />
                      <button type="button" style="width:26px; height:30px; font-size:15px;" onclick="stepSidePortions('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx}, 0.25)">+</button>
                    </div>
                    <span style="font-size:11.5px; color:var(--text-muted);">srv (${hsr ? Math.round(macrosForPortions(hsr.id, side.portions ?? 1).calories) : 0} kcal)</span>
                  </div>
                </div>
              `;
            }).join("")}

            ${suggestedSideRecipes.length ? `
              <div class="suggested-side-chips">
                ${suggestedSideRecipes.map(sr => `
                  <button type="button" class="side-suggest-chip" onclick="attachSideToSlot('${iso}', '${slot}', '${pk}', ${idx}, '${sr.id}')">+ ${esc(sr.name)}</button>
                `).join("")}
              </div>
            ` : ""}

            <button type="button" class="add-snack-pill" style="min-height:30px; font-size:12px;" onclick="closeSheet('meal-edit-backdrop'); openSidePicker('${iso}', '${slot}', '${pk}', ${idx});">+ Add Side</button>
          </div>
        </div>
      `;
    }).join("")}

    <button type="button" class="btn" style="width:100%;" onclick="closeSheet('meal-edit-backdrop'); openMealPicker('${iso}', '${slot}', '${primaryItem.pk}', ${primaryItem.idx});">
      Change Meal or Schedule Days
    </button>
  `;
}

window.openMealEditSheet = function(iso, slot, encodedItems) {
  let items = [];
  try {
    items = JSON.parse(decodeURIComponent(encodedItems));
  } catch (_) {
    items = [{ pk: "p1", idx: 0 }];
  }
  mealEditCtx = { iso, slot, items };
  renderMealEditSheetBody();
  openSheet("meal-edit-backdrop");
};

/* =====================================================================
   MEAL PREP SESSIONS MANAGER (INTERACTIVE START/END CALENDAR PICKER)
   ===================================================================== */
function getNextAvailableStartDate() {
  const sorted = [...(app.sessions || [])].sort((a, b) => (a.endDate || a.startDate).localeCompare(b.endDate || b.startDate));
  if (!sorted.length) return currentMondayIso;
  const last = sorted[sorted.length - 1];
  const lastEnd = last.endDate || addDaysIso(last.startDate, (last.weeks || 1) * 7 - 1);
  return addDaysIso(lastEnd, 1);
}

function buildCalendarMonthGrid(ym) {
  const [y, m] = String(ym || todayIso.slice(0, 7)).split("-").map(Number);
  const firstOfMonth = `${y}-${String(m).padStart(2, "0")}-01`;
  const startGridIso = getMondayIso(firstOfMonth);
  // Render 42 cells (6 full Mon-Sun weeks)
  return Array.from({ length: 42 }, (_, i) => {
    const iso = addDaysIso(startGridIso, i);
    return {
      iso,
      dayNum: parseIsoDate(iso).getDate(),
      inMonth: iso.slice(0, 7) === ym
    };
  });
}

function renderSessionManagerBody() {
  const body = document.getElementById("session-manager-body");
  const titleEl = document.getElementById("session-sheet-title");
  if (!body) return;

  if (sessionFormMode) {
    const isEdit = sessionFormMode.mode === "edit";
    if (titleEl) titleEl.textContent = isEdit ? "Edit Session" : "New Meal Prep Session";

    const sDate = sessionFormMode.startDate;
    const eDate = sessionFormMode.endDate || sDate;
    const defaultLabel = formatSessionRange(sDate, eDate);
    const durBadge = formatSessionDurationBadge(sDate, eDate);
    const cells = buildCalendarMonthGrid(sessionFormMode.viewYm);
    const pickingEnd = sessionFormMode.pickStep === "end";

    body.innerHTML = `
      <div class="session-form-card">
        <div class="range-summary-pills">
          <div class="range-summary-pill ${!pickingEnd ? "active-step" : ""}">
            <span class="range-summary-lbl">Start Date</span>
            <span class="range-summary-val num">${formatHumanDate(sDate, true)}</span>
          </div>
          <div class="range-summary-pill ${pickingEnd ? "active-step" : ""}">
            <span class="range-summary-lbl">End Date</span>
            <span class="range-summary-val num">${sessionFormMode.endDate ? formatHumanDate(eDate, true) : "Tap end date…"}</span>
          </div>
        </div>

        <div class="cal-picker-wrap">
          <div class="cal-picker-head">
            <button type="button" class="btn btn-xs" onclick="stepSessionCalendarMonth(-1)" aria-label="Previous month">‹</button>
            <span class="cal-picker-month">${esc(formatMonthLabel(sessionFormMode.viewYm))}</span>
            <button type="button" class="btn btn-xs" onclick="stepSessionCalendarMonth(1)" aria-label="Next month">›</button>
          </div>

          <div class="cal-picker-dow-row">
            <span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span>
          </div>

          <div class="cal-picker-grid num">
            ${cells.map(c => {
              const isStart = c.iso === sDate;
              const isEnd = Boolean(sessionFormMode.endDate) && c.iso === eDate;
              const inRange = Boolean(sessionFormMode.endDate) && c.iso > sDate && c.iso < eDate;
              const isToday = c.iso === todayIso;
              const cls = [
                "cal-picker-day",
                c.inMonth ? "" : "outside",
                isToday ? "today" : "",
                inRange ? "in-range" : "",
                isStart ? "is-start" : "",
                isEnd ? "is-end" : ""
              ].filter(Boolean).join(" ");
              return `<button type="button" class="${cls}" onclick="pickSessionCalendarDate('${c.iso}')">${c.dayNum}</button>`;
            }).join("")}
          </div>
        </div>

        <div class="field">
          <label for="sess-form-name">Session Name (Optional)</label>
          <input type="text" id="sess-form-name" class="control" value="${esc(sessionFormMode.name)}"
            placeholder="${esc(defaultLabel)}"
            oninput="updateSessionFormField('name', this.value)" />
        </div>

        <div style="display:flex; gap:8px; margin-top:2px;">
          <button type="button" class="btn" style="flex:1;" onclick="cancelSessionForm()">Back</button>
          <button type="button" class="btn btn-blue" style="flex:2;" onclick="saveSessionForm()">${isEdit ? "Save Changes" : `Create (${durBadge})`}</button>
        </div>
      </div>
    `;
    return;
  }

  if (titleEl) titleEl.textContent = "Meal Prep Sessions";
  const active = getActiveSession();
  const sorted = [...(app.sessions || [])].sort((a, b) => b.startDate.localeCompare(a.startDate));

  body.innerHTML = `
    <button type="button" class="btn btn-blue" style="width:100%;" onclick="startNewSessionForm()">+ New Meal Prep Session</button>

    <div class="stack" style="gap:8px;">
      ${sorted.map(s => {
        const isActive = s.id === active.id;
        const dates = getSessionDates(s.startDate, s.endDate);
        const mealCount = countSessionMeals(dates);
        const range = formatSessionRange(s.startDate, s.endDate, true);
        const durBadge = formatSessionDurationBadge(s.startDate, s.endDate);
        return `
          <div class="session-list-card ${isActive ? "active" : ""}">
            <button type="button" class="session-list-pick" onclick="selectSession('${s.id}')">
              <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                <strong style="font-size:14.5px; color:var(--text-primary);">${esc(s.name)}</strong>
                <span class="session-weeks-badge num">${durBadge}</span>
                ${isActive ? `<span style="font-size:11px; font-weight:700; color:var(--accent-blue);">Active</span>` : ""}
              </div>
              <div class="num" style="font-size:12px; color:var(--text-muted);">
                ${esc(range)} • ${mealCount} meal${mealCount === 1 ? "" : "s"}
              </div>
            </button>
            <div style="display:flex; align-items:center; gap:5px; flex-shrink:0;">
              <button type="button" class="btn btn-xs" onclick="startEditSessionForm('${s.id}')">Edit</button>
              ${sorted.length > 1 ? `<button type="button" class="btn btn-xs btn-danger-tint" onclick="deleteSession('${s.id}')" aria-label="Delete session">✕</button>` : ""}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

window.openSessionManager = function() {
  sessionFormMode = null;
  renderSessionManagerBody();
  openSheet("session-manager-backdrop");
};

window.openNewSessionModal = function() {
  const nextStart = getNextAvailableStartDate();
  sessionFormMode = {
    mode: "new",
    name: "",
    startDate: nextStart,
    endDate: addDaysIso(nextStart, 13),
    pickStep: "start",
    viewYm: toYearMonth(nextStart)
  };
  renderSessionManagerBody();
  openSheet("session-manager-backdrop");
};

window.selectSession = function(sessionId) {
  const found = (app.sessions || []).find(s => s.id === sessionId);
  if (!found) return;
  app.activeSessionId = found.id;
  app.activeWeekStart = found.startDate;
  app.batchScope = { weekFilter: "all" };
  const dates = getSessionDates(found.startDate, found.endDate);
  app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
  listWeekFilter = "all";
  closeSheet("session-manager-backdrop");
  persist();
  renderCurrentTab();
};

window.startNewSessionForm = function() {
  const nextStart = getNextAvailableStartDate();
  sessionFormMode = {
    mode: "new",
    name: "",
    startDate: nextStart,
    endDate: addDaysIso(nextStart, 13),
    pickStep: "start",
    viewYm: toYearMonth(nextStart)
  };
  renderSessionManagerBody();
};

window.startEditSessionForm = function(sessionId) {
  const s = (app.sessions || []).find(x => x.id === sessionId);
  if (!s) return;
  const defaultName = formatSessionRange(s.startDate, s.endDate);
  sessionFormMode = {
    mode: "edit",
    id: s.id,
    name: s.name === defaultName ? "" : s.name,
    startDate: s.startDate,
    endDate: s.endDate,
    pickStep: "start",
    viewYm: toYearMonth(s.startDate)
  };
  renderSessionManagerBody();
};

window.cancelSessionForm = function() {
  sessionFormMode = null;
  renderSessionManagerBody();
};

window.stepSessionCalendarMonth = function(delta) {
  if (!sessionFormMode) return;
  sessionFormMode.viewYm = addMonthsYm(sessionFormMode.viewYm, delta);
  renderSessionManagerBody();
};

window.pickSessionCalendarDate = function(iso) {
  if (!sessionFormMode) return;
  if (sessionFormMode.pickStep === "start") {
    sessionFormMode.startDate = iso;
    sessionFormMode.endDate = "";
    sessionFormMode.pickStep = "end";
  } else {
    if (iso < sessionFormMode.startDate) {
      sessionFormMode.endDate = sessionFormMode.startDate;
      sessionFormMode.startDate = iso;
    } else {
      sessionFormMode.endDate = iso;
    }
    sessionFormMode.pickStep = "start";
  }
  sessionFormMode.viewYm = toYearMonth(iso);
  renderSessionManagerBody();
};

window.updateSessionFormField = function(field, val) {
  if (!sessionFormMode) return;
  sessionFormMode[field] = val;
};

window.saveSessionForm = function() {
  if (!sessionFormMode) return;
  const sDate = sessionFormMode.startDate || currentMondayIso;
  const eDate = (sessionFormMode.endDate && sessionFormMode.endDate >= sDate) ? sessionFormMode.endDate : sDate;
  const finalName = String(sessionFormMode.name || "").trim() || formatSessionRange(sDate, eDate);
  const dates = getSessionDates(sDate, eDate);
  const derivedWeeks = Math.max(1, Math.ceil(dates.length / 7));

  if (sessionFormMode.mode === "edit") {
    const target = (app.sessions || []).find(s => s.id === sessionFormMode.id);
    if (target) {
      target.name = finalName;
      target.startDate = sDate;
      target.endDate = eDate;
      target.weeks = derivedWeeks;
      if (app.activeSessionId === target.id) {
        app.activeWeekStart = target.startDate;
        app.batchScope = { weekFilter: "all" };
        if (!dates.includes(app.selectedDayIso)) app.selectedDayIso = dates[0];
      }
      toast("Session updated");
    }
  } else {
    const created = createSessionRecord({ name: finalName, startDate: sDate, endDate: eDate });
    app.sessions.push(created);
    app.activeSessionId = created.id;
    app.activeWeekStart = created.startDate;
    app.batchScope = { weekFilter: "all" };
    app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
    listWeekFilter = "all";
    toast(`Created session (${formatSessionDurationBadge(sDate, eDate)})`);
  }

  sessionFormMode = null;
  closeSheet("session-manager-backdrop");
  persist();
  renderCurrentTab();
};

window.deleteSession = function(sessionId) {
  if (!Array.isArray(app.sessions) || app.sessions.length <= 1) return;
  const target = app.sessions.find(s => s.id === sessionId);
  if (!target) return;
  confirmAction(
    "Delete Session?",
    `Remove "${target.name}" from your sessions list? Your scheduled meals on those dates will stay saved.`,
    () => {
      app.sessions = app.sessions.filter(s => s.id !== sessionId);
      if (app.activeSessionId === sessionId) {
        const next = app.sessions[0];
        app.activeSessionId = next.id;
        app.activeWeekStart = next.startDate;
        app.batchScope = { weekFilter: "all" };
        const dates = getSessionDates(next.startDate, next.endDate);
        app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
      }
      persist();
      renderSessionManagerBody();
      renderCurrentTab();
      toast("Session removed");
    }
  );
};

/* =====================================================================
   PORTION BALANCING (SESSION-AWARE)
   ===================================================================== */
export function snapPortions(raw) {
  return Math.round(Math.min(6, Math.max(0.25, Number(raw) || 1)) * 4) / 4;
}

function distributeWholeBatchPortions(occurrences, totalTargetSrv) {
  const n = occurrences.length;
  if (!n) return 0;

  const totalCents = Math.max(n, Math.round(totalTargetSrv * 100));
  const totalWeight = occurrences.reduce((acc, o) => acc + o.weight, 0);

  const items = occurrences.map((o, idx) => {
    const share = totalWeight > 0 ? (o.weight / totalWeight) * totalCents : (totalCents / n);
    const base = Math.max(1, Math.floor(share));
    return { occ: o, idx, base, rem: share - Math.floor(share) };
  });

  const diff = totalCents - items.reduce((acc, it) => acc + it.base, 0);
  if (diff > 0) {
    const order = [...items].sort((a, b) => (b.rem - a.rem) || (b.occ.weight - a.occ.weight) || (a.idx - b.idx));
    for (let i = 0; i < diff; i++) {
      order[i % order.length].base += 1;
    }
  } else if (diff < 0) {
    const order = [...items].sort((a, b) => (b.base - a.base) || (a.rem - b.rem));
    let toTrim = -diff;
    for (let i = 0; i < order.length && toTrim > 0; i++) {
      const canTrim = Math.min(toTrim, order[i].base - 1);
      order[i].base -= canTrim;
      toTrim -= canTrim;
    }
  }

  let changed = 0;
  items.forEach(({ occ, base }) => {
    const nextPortion = Number((base / 100).toFixed(2));
    if (occ.ref.portions !== nextPortion) {
      occ.ref.portions = nextPortion;
      changed++;
    }
  });
  return changed;
}

export function balancePortionsForDates(dates) {
  const recipeCache = new Map();
  const getHydrated = (id) => {
    if (!id) return null;
    if (!recipeCache.has(id)) {
      const raw = app.recipes.find(x => x && x.id === id);
      recipeCache.set(id, raw ? hydrateRecipe(raw) : null);
    }
    return recipeCache.get(id);
  };

  const byRecipe = new Map();
  const pushOcc = (recipeId, occ) => {
    if (!byRecipe.has(recipeId)) byRecipe.set(recipeId, []);
    byRecipe.get(recipeId).push(occ);
  };

  dates.forEach(iso => {
    const dayRec = app.days?.[iso];
    if (!dayRec) return;

    ["p1", "p2"].forEach(pk => {
      const goal = Math.max(200, Number(app.people?.[pk]?.calories) || 2000);
      const dayEntries = [];
      let totalW = 0;

      MEAL_SLOTS.forEach(slot => {
        const entries = getPersonSlotList(dayRec[slot], pk, slot).filter(e => e?.recipeId);
        if (!entries.length) return;
        const w = slot === "Meal"
          ? (SLOT_CALORIE_WEIGHTS.Meal || 0.30)
          : (SLOT_CALORIE_WEIGHTS[slot] || 0.25) / entries.length;
        entries.forEach(entry => {
          const mainR = getHydrated(entry.recipeId);
          if (!mainR) return;
          dayEntries.push({ entry, mainR, w });
          totalW += w;
        });
      });

      if (!dayEntries.length || totalW <= 0) return;

      dayEntries.forEach(({ entry, mainR, w }) => {
        const entryTargetCal = goal * (w / totalW);
        const mainSrv = mainR.servings > 0 ? mainR.servings : 1;
        const mainCalPerSrv = mainR.totalCalories / mainSrv;

        const validSides = (entry.sides || [])
          .map(side => ({ side, sideR: getHydrated(side?.recipeId) }))
          .filter(x => x.side && x.sideR);

        const sidesCalPerSrv = validSides.map(({ sideR }) => {
          const sSrv = sideR.servings > 0 ? sideR.servings : 1;
          return sideR.totalCalories / sSrv;
        });

        const bundleUnitCal = mainCalPerSrv + sidesCalPerSrv.reduce((a, b) => a + b, 0);
        const itemCount = 1 + validSides.length;

        const mainShareCal = bundleUnitCal > 0
          ? entryTargetCal * (mainCalPerSrv / bundleUnitCal)
          : entryTargetCal / itemCount;
        const mainIdealSrv = mainCalPerSrv > 0 ? (mainShareCal / mainCalPerSrv) : (mainShareCal / 500);

        pushOcc(mainR.id, {
          ref: entry,
          idealSrv: mainIdealSrv,
          weight: Math.max(0.01, mainShareCal)
        });

        validSides.forEach(({ side, sideR }, idx) => {
          const sCal = sidesCalPerSrv[idx];
          const sideShareCal = bundleUnitCal > 0
            ? entryTargetCal * (sCal / bundleUnitCal)
            : entryTargetCal / itemCount;
          const sideIdealSrv = sCal > 0 ? (sideShareCal / sCal) : (sideShareCal / 150);

          pushOcc(sideR.id, {
            ref: side,
            idealSrv: sideIdealSrv,
            weight: Math.max(0.01, sideShareCal)
          });
        });
      });
    });
  });

  let changed = 0;
  byRecipe.forEach((occs, recipeId) => {
    const r = getHydrated(recipeId);
    if (!r || !occs.length) return;
    const srvPerBatch = r.servings > 0 ? r.servings : 1;
    const idealTotalSrv = occs.reduce((acc, o) => acc + o.idealSrv, 0);
    const batchMult = Math.max(1, Math.round(idealTotalSrv / srvPerBatch));
    const totalTargetSrv = batchMult * srvPerBatch;
    changed += distributeWholeBatchPortions(occs, totalTargetSrv);
  });

  return { changed, recipeCount: byRecipe.size };
}

export function balanceWeekForIso(iso) {
  const sessionDates = getActiveSessionDates();
  if (sessionDates.includes(iso)) {
    return balancePortionsForDates(sessionDates);
  }
  return balancePortionsForDates(getWeekDates(getMondayIso(iso)));
}

export function fitDayForPerson(iso, _pk) {
  return balanceWeekForIso(iso).changed;
}

window.balanceWeekPortions = function() {
  const { changed, recipeCount } = balancePortionsForDates(getActiveSessionDates());
  persist();
  renderPlanner();
  toast(changed ? `Balanced ${recipeCount} recipe(s) into whole batches across ${changed} item(s)` : "Portions already balanced");
};

/* =====================================================================
   SIDE ATTACHMENT & PORTION CONTROLS ON CALENDAR
   ===================================================================== */
window.attachSideToSlot = function(iso, slot, pk, idx, sideRecipeId) {
  if (!app.days[iso]) app.days[iso] = emptyDayRecord();
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(app.days[iso][slot], pk, slot)[idx]
    : app.days[iso][slot][pk];
  if (!entry?.recipeId) return;
  if (!Array.isArray(entry.sides)) entry.sides = [];
  entry.sides.push({ recipeId: sideRecipeId, portions: 1 });
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.removeSideFromSlot = function(iso, slot, pk, idx, sideIdx) {
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, slot)[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  if (!entry?.sides) return;
  entry.sides.splice(sideIdx, 1);
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.stepSidePortions = function(iso, slot, pk, idx, sideIdx, delta) {
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, slot)[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  const side = entry?.sides?.[sideIdx];
  if (!side) return;
  side.portions = Math.max(0.25, Math.min(20, Math.round(((Number(side.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.setSidePortions = function(iso, slot, pk, idx, sideIdx, val) {
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, slot)[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  const side = entry?.sides?.[sideIdx];
  if (!side) return;
  side.portions = (Number(val) > 0) ? Number(val) : 1;
  persist();
  renderPlanner();
};

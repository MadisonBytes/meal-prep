import { DAY_NAMES, MEAL_SLOTS, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { closeSheet, confirmAction, esc, openSheet, setPersonNameResolver, toast } from "./utils.js";
import { addDaysIso, currentMondayIso, formatHumanDate, formatSessionRange, getDowIndex, getMondayIso, getSessionDates, getWeekDates, parseIsoDate, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe, normalizeWeeklyTemplate, sampleRecipes } from "./models.js";
import { app, applyPinnedTemplatesForDates, createSessionRecord, getActiveSession, getActiveSessionDates, persist } from "./state.js";

/* =====================================================================
   CALENDAR & MACRO CALCULATIONS (INCLUDING SIDES)
   ===================================================================== */
let listWeekFilter = "all"; // "all" | 0 | 1 | ...
let sessionFormMode = null; // null | { mode: "new" | "edit", id?, name, startDate, weeks }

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
  const rangeLabel = formatSessionRange(session.startDate, session.weeks, true);
  const wkText = `${session.weeks} Wk${session.weeks > 1 ? "s" : ""}`;
  const defaultName = formatSessionRange(session.startDate, session.weeks);
  const showSub = session.name !== defaultName ? rangeLabel : `${session.weeks * 7} days • Tap to switch`;

  wrap.innerHTML = `
    <button type="button" class="session-selector-btn" onclick="openSessionManager()" aria-label="Switch or create meal prep session">
      <div class="session-selector-main">
        <div class="session-selector-top">
          <span class="session-selector-name">${esc(session.name)}</span>
          <span class="session-weeks-badge num">${wkText}</span>
        </div>
        <span class="session-selector-sub num">${esc(showSub)}</span>
      </div>
      <span class="session-selector-chevron" aria-hidden="true">⌄</span>
    </button>

    <div class="session-bar-actions">
      <button type="button" class="btn btn-blue session-add-btn" onclick="openQuickAddMeal()">+ Add</button>
      <button type="button" class="btn session-more-btn" onclick="openSessionActions()" aria-label="Session actions" title="Session actions">•••</button>
    </div>
  `;
}

function renderCalorieSummary() {
  const wrap = document.getElementById("calendar-calorie-summary");
  if (!wrap) return;
  const dates = getActiveSessionDates();
  const isDayView = app.plannerView === "day";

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

  const selDay = dates.includes(app.selectedDayIso) ? app.selectedDayIso : dates[0];
  const selTotals = dayTotals(selDay);
  const selDtObj = parseIsoDate(selDay);
  const selLabel = `${DAY_NAMES[(selDtObj.getDay() + 6) % 7].slice(0, 3)}, ${formatHumanDate(selDay)}`;
  const totalDays = dates.length;

  const titleText = isDayView ? `${selLabel} • Daily Calories` : "Daily Avg • Calorie Summary";
  const subText = isDayView
    ? `${totalDays}-day session`
    : `${Math.max(sessSum.p1.plannedDays, sessSum.p2.plannedDays)} / ${totalDays} days planned`;

  wrap.innerHTML = `
    <div class="cal-summary-head">
      <span class="cal-summary-title">${esc(titleText)}</span>
      <span class="cal-summary-sub num">${esc(subText)}</span>
    </div>
    <div class="cal-summary-grid">
      ${["p1", "p2"].map(pk => {
        const goal = Number(app.people[pk]?.calories) || 0;
        const activeDays = sessSum[pk].plannedDays || totalDays;
        const avgCal = Math.round(sessSum[pk].calories / activeDays);
        const avgPro = Math.round(sessSum[pk].protein / activeDays);
        const primaryCal = isDayView ? Math.round(selTotals[pk].calories) : avgCal;
        const primaryPro = isDayView ? Math.round(selTotals[pk].protein) : avgPro;
        const pct = goal > 0 ? Math.min(100, Math.round((primaryCal / goal) * 100)) : 0;
        const overGoal = goal > 0 && primaryCal > goal * 1.08;
        const barColor = overGoal ? "var(--danger)" : (pk === "p1" ? "var(--p1)" : "var(--p2)");
        const footLeft = isDayView
          ? `Avg: ${avgCal.toLocaleString()}`
          : `${sessSum[pk].plannedDays}d planned`;

        return `
          <div class="cal-person-box ${pk}">
            <div class="cal-person-top">
              <span class="cal-person-name">${esc(displayPersonName(pk))}</span>
              <span class="cal-person-val">${primaryCal.toLocaleString()}<span class="cal-person-goal">${goal ? `/${goal.toLocaleString()}` : ""}</span></span>
            </div>
            <div class="meter"><div class="meter-fill" style="width:${pct}%; background:${barColor};"></div></div>
            <div class="cal-person-foot">
              <span>${footLeft}</span>
              <span>${primaryPro}g P</span>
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
  const session = getActiveSession();
  const isDay = app.plannerView === "day";

  if (listWeekFilter !== "all" && (typeof listWeekFilter !== "number" || listWeekFilter >= session.weeks)) {
    listWeekFilter = "all";
  }

  const weekPillsHtml = (!isDay && session.weeks > 1) ? `
    <div class="session-week-pills">
      <button type="button" class="week-filter-pill ${listWeekFilter === "all" ? "active" : ""}" onclick="setListWeekFilter('all')">All</button>
      ${Array.from({ length: session.weeks }, (_, idx) => `
        <button type="button" class="week-filter-pill ${listWeekFilter === idx ? "active" : ""}" onclick="setListWeekFilter(${idx})">Wk ${idx + 1}</button>
      `).join("")}
    </div>
  ` : "";

  wrap.innerHTML = `
    <div class="ios-segmented planner-view-seg" role="tablist" aria-label="Calendar layout">
      <button type="button" class="ios-seg-btn ${!isDay ? "active" : ""}" onclick="setPlannerView('list')">Quick List</button>
      <button type="button" class="ios-seg-btn ${isDay ? "active" : ""}" onclick="setPlannerView('day')">Day View</button>
    </div>
    ${weekPillsHtml}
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
      // Pair with Person 2 if same recipe in same slot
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
          pk: "p1",
          idx: idx1,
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
          pk: "p1",
          idx: idx1,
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
        pk: "p2",
        idx: idx2,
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
  const session = getActiveSession();
  const weekIndices = listWeekFilter === "all"
    ? Array.from({ length: session.weeks }, (_, i) => i)
    : [listWeekFilter];

  wrap.innerHTML = weekIndices.map(wkIdx => {
    const wkStart = addDaysIso(session.startDate, wkIdx * 7);
    const wkDates = getWeekDates(wkStart);
    const wkRange = `${formatHumanDate(wkDates[0])} – ${formatHumanDate(wkDates[6])}`;

    const dayCardsHtml = wkDates.map((iso, dIdx) => {
      const dt = dayTotals(iso);
      const p1Cal = Math.round(dt.p1.calories);
      const p2Cal = Math.round(dt.p2.calories);
      const isToday = iso === todayIso;
      const rows = buildDayMealRows(iso);

      return `
        <div class="session-day-card ${isToday ? "is-today" : ""}">
          <div class="session-day-head">
            <button type="button" class="session-day-head-left" onclick="openDayInDetail('${iso}')" title="Open day detail">
              <span class="session-day-name">${DAY_NAMES[dIdx].slice(0, 3)}, ${formatHumanDate(iso)}</span>
              ${isToday ? `<span class="session-today-tag">Today</span>` : ""}
            </button>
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
              ${rows.map(row => `
                <button type="button" class="session-meal-row" onclick="openMealPicker('${iso}', '${row.slot}', '${row.pk}', ${row.idx})">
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
              `).join("")}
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
        ${session.weeks > 1 ? `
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

/* =====================================================================
   DAY DETAIL VIEW (FOCUSED DAY AGENDA + PORTION & SIDE CONTROLS)
   ===================================================================== */
function renderPersonSlotBox(iso, slot, pk, label, isTemplateEnabled, templateSnackCount) {
  const rec = app.days?.[iso]?.[slot] || {};
  const isSnack = slot === "Snack";
  let list = getPersonSlotList(rec, pk, slot);

  if (isSnack) {
    const filledCount = list.filter(e => e?.recipeId).length;
    const desiredSlots = Math.max(filledCount, templateSnackCount, 1);
    list = [...list];
    while (list.length < desiredSlots) list.push(null);
  }

  let cal = 0, pro = 0, any = false;
  list.forEach(e => {
    if (e?.recipeId) {
      any = true;
      const m = macrosForEntryWithSides(e);
      cal += m.calories;
      pro += m.protein;
    }
  });

  const dimmed = !any && !isTemplateEnabled;

  return `
    <div class="person-meal-box ${pk} ${dimmed ? "template-off" : ""}">
      <div class="person-meal-head num">
        <span class="person-meal-name">${esc(label)}</span>
        <span class="person-meal-stats">${any ? `${Math.round(cal)} kcal • ${Math.round(pro)}g P` : (dimmed ? "Off in template" : "Empty")}</span>
      </div>
      ${list.map((entry, idx) => {
        const r = entry?.recipeId ? hydrateRecipe(app.recipes.find(x => x && x.id === entry.recipeId) || {}) : null;
        const hasR = Boolean(entry?.recipeId && r);
        const port = entry?.portions ?? 1;
        const attachedSides = hasR ? (entry.sides || []) : [];

        const suggestedSideRecipes = hasR
          ? (r.suggestedSideIds || [])
              .filter(sid => !attachedSides.some(as => as.recipeId === sid))
              .map(sid => app.recipes.find(x => x && x.id === sid))
              .filter(Boolean)
              .map(hydrateRecipe)
          : [];

        return `
          <div style="display:flex; flex-direction:column; gap:6px;">
            <button type="button" class="meal-select-btn" onclick="openMealPicker('${iso}', '${slot}', '${pk}', ${idx})">
              <span class="${hasR ? "" : "placeholder"}">${hasR ? esc(r.name) : "Select meal…"}</span>
              <span style="font-size:12px; color:var(--text-muted);">⌄</span>
            </button>
            ${hasR ? `
              <div class="portion-stepper-row">
                <div class="ios-stepper num">
                  <button type="button" onclick="stepSlotPortions('${iso}', '${slot}', '${pk}', -0.25, ${idx})">−</button>
                  <input type="number" step="any" min="0.01" max="20" value="${port}"
                    onchange="inlineSetPortions('${iso}', '${slot}', '${pk}', this.value, ${idx})" />
                  <button type="button" onclick="stepSlotPortions('${iso}', '${slot}', '${pk}', 0.25, ${idx})">+</button>
                </div>
                <span style="font-size:11.5px; font-weight:600; color:var(--text-muted);">srv</span>
                <button type="button" class="clear-circle-btn" onclick="clearSlotMeal('${iso}', '${slot}', '${pk}', ${idx})">✕</button>
              </div>

              <div class="sides-subpanel">
                ${attachedSides.map((side, sIdx) => {
                  const sr = app.recipes.find(x => x && x.id === side.recipeId);
                  const hsr = sr ? hydrateRecipe(sr) : null;
                  return `
                    <div class="side-row-card">
                      <div style="display:flex; align-items:center; justify-content:space-between; gap:4px;">
                        <span style="font-size:12px; font-weight:700; color:var(--text-primary);">+ ${esc(hsr ? hsr.name : "Side")}</span>
                        <button type="button" class="clear-circle-btn" style="width:24px; height:24px; font-size:11px;" onclick="removeSideFromSlot('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx})">✕</button>
                      </div>
                      <div style="display:flex; align-items:center; gap:6px;" class="num">
                        <div class="ios-stepper" style="height:28px;">
                          <button type="button" style="width:24px; height:28px; font-size:14px;" onclick="stepSidePortions('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx}, -0.25)">−</button>
                          <input type="number" style="width:44px; height:28px; font-size:13px;" step="any" min="0.01" max="20" value="${side.portions ?? 1}"
                            onchange="setSidePortions('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx}, this.value)" />
                          <button type="button" style="width:24px; height:28px; font-size:14px;" onclick="stepSidePortions('${iso}', '${slot}', '${pk}', ${idx}, ${sIdx}, 0.25)">+</button>
                        </div>
                        <span style="font-size:11px; color:var(--text-muted);">srv (${hsr ? Math.round(macrosForPortions(hsr.id, side.portions ?? 1).calories) : 0} kcal)</span>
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

                <button type="button" class="add-snack-pill" style="min-height:28px; font-size:11.5px;" onclick="openSidePicker('${iso}', '${slot}', '${pk}', ${idx})">+ Add Side</button>
              </div>
            ` : ""}
          </div>
        `;
      }).join("")}
      ${isSnack ? `<button type="button" class="add-snack-pill" onclick="addSnackItem('${iso}', '${pk}')">+ Add Snack</button>` : ""}
    </div>
  `;
}

function renderSessionDayView() {
  const navWrap = document.getElementById("session-day-nav");
  const agendaWrap = document.getElementById("mobile-day-agenda");
  if (!navWrap || !agendaWrap) return;

  const session = getActiveSession();
  const sessionDates = getActiveSessionDates();
  if (!sessionDates.includes(app.selectedDayIso)) {
    app.selectedDayIso = sessionDates.includes(todayIso) ? todayIso : sessionDates[0];
  }

  const selIdx = Math.max(0, sessionDates.indexOf(app.selectedDayIso));
  const activeWkIdx = Math.floor(selIdx / 7);
  const activeWkStart = addDaysIso(session.startDate, activeWkIdx * 7);
  const wkDates = getWeekDates(activeWkStart);

  const weekTabsHtml = session.weeks > 1 ? `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
      <div class="session-week-pills">
        ${Array.from({ length: session.weeks }, (_, i) => {
          const wStart = addDaysIso(session.startDate, i * 7);
          return `<button type="button" class="week-filter-pill ${activeWkIdx === i ? "active" : ""}" onclick="selectCalendarDay('${wStart}')">Week ${i + 1}</button>`;
        }).join("")}
      </div>
      <span class="num" style="font-size:12px; font-weight:600; color:var(--text-muted);">${formatHumanDate(wkDates[0])} – ${formatHumanDate(wkDates[6])}</span>
    </div>
  ` : `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
      <strong style="font-size:13px; color:var(--text-secondary);">Select Day</strong>
      <span class="num" style="font-size:12px; font-weight:600; color:var(--text-muted);">${formatHumanDate(wkDates[0])} – ${formatHumanDate(wkDates[6])}</span>
    </div>
  `;

  navWrap.innerHTML = `
    ${weekTabsHtml}
    <div class="ios-day-strip">
      ${wkDates.map((iso, i) => {
        const dt = dayTotals(iso);
        const has1 = dt.p1.calories > 0;
        const has2 = dt.p2.calories > 0;
        const isSel = iso === app.selectedDayIso;
        const isToday = iso === todayIso;
        return `
          <button type="button" class="ios-day-pill ${isSel ? "selected" : ""} ${isToday ? "today" : ""}" onclick="selectCalendarDay('${iso}')">
            <span class="dow">${DAY_NAMES[i].slice(0, 3)}</span>
            <span class="dom num">${parseIsoDate(iso).getDate()}</span>
            <span class="dots">
              ${has1 ? `<span class="dot-p1"></span>` : ""}
              ${has2 ? `<span class="dot-p2"></span>` : ""}
            </span>
          </button>
        `;
      }).join("")}
    </div>
  `;

  const p1n = displayPersonName("p1");
  const p2n = displayPersonName("p2");
  const selIso = app.selectedDayIso;
  const selDow = getDowIndex(selIso);
  const p1TplDay = normalizeWeeklyTemplate(app.people.p1?.template).days[selDow];
  const p2TplDay = normalizeWeeklyTemplate(app.people.p2?.template).days[selDow];

  agendaWrap.innerHTML = MEAL_SLOTS.map(slot => {
    const p1On = slot === "Snack" ? (p1TplDay.snacks > 0) : Boolean(p1TplDay[slot]);
    const p2On = slot === "Snack" ? (p2TplDay.snacks > 0) : Boolean(p2TplDay[slot]);
    return `
      <div class="slot-card">
        <div class="slot-card-header">
          <span class="slot-card-title">${slot}</span>
        </div>
        <div class="slot-people-grid">
          ${renderPersonSlotBox(selIso, slot, "p1", p1n, p1On, p1TplDay.snacks)}
          ${renderPersonSlotBox(selIso, slot, "p2", p2n, p2On, p2TplDay.snacks)}
        </div>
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

  document.getElementById("header-subtitle").textContent = `${session.name} • ${session.weeks}w`;

  renderSessionBar();
  renderCalorieSummary();
  renderPlannerViewControls();

  const isDay = app.plannerView === "day";
  document.getElementById("session-list-view")?.classList.toggle("hidden", isDay);
  document.getElementById("session-day-view")?.classList.toggle("hidden", !isDay);

  if (isDay) {
    renderSessionDayView();
  } else {
    renderSessionListView();
  }
}

window.setPlannerView = function(mode) {
  app.plannerView = mode === "day" ? "day" : "list";
  persist(false);
  renderPlanner();
};

window.setListWeekFilter = function(val) {
  listWeekFilter = val === "all" ? "all" : Number(val);
  renderPlanner();
};

window.openDayInDetail = function(iso) {
  app.selectedDayIso = iso;
  app.plannerView = "day";
  persist(false);
  renderPlanner();
};

window.selectCalendarDay = function(iso) {
  app.selectedDayIso = iso;
  persist(false);
  renderPlanner();
};

/* =====================================================================
   MEAL PREP SESSIONS MANAGER (SELECT / CREATE / EDIT / DELETE)
   ===================================================================== */
function getNextAvailableMonday() {
  const sorted = [...(app.sessions || [])].sort((a, b) => a.startDate.localeCompare(b.startDate));
  if (!sorted.length) return currentMondayIso;
  const last = sorted[sorted.length - 1];
  return addDaysIso(last.startDate, last.weeks * 7);
}

function renderSessionManagerBody() {
  const body = document.getElementById("session-manager-body");
  const titleEl = document.getElementById("session-sheet-title");
  if (!body) return;

  if (sessionFormMode) {
    const isEdit = sessionFormMode.mode === "edit";
    if (titleEl) titleEl.textContent = isEdit ? "Edit Session" : "New Meal Prep Session";
    const previewRange = formatSessionRange(sessionFormMode.startDate, sessionFormMode.weeks, true);
    const nextAfterLast = getNextAvailableMonday();

    body.innerHTML = `
      <div class="session-form-card">
        <div class="field">
          <label for="sess-form-name">Session Name (Optional)</label>
          <input type="text" id="sess-form-name" class="control" value="${esc(sessionFormMode.name)}"
            placeholder="${esc(formatSessionRange(sessionFormMode.startDate, sessionFormMode.weeks))}"
            oninput="updateSessionFormField('name', this.value)" />
        </div>

        <div class="field">
          <label>Length (Weeks)</label>
          <div class="ios-segmented">
            ${[1, 2, 3, 4].map(w => `
              <button type="button" class="ios-seg-btn ${sessionFormMode.weeks === w ? "active" : ""}" onclick="setSessionFormWeeks(${w})">${w} Wk${w > 1 ? "s" : ""}</button>
            `).join("")}
          </div>
        </div>

        <div class="field">
          <label for="sess-form-start">Starting Week (Snaps to Monday)</label>
          <input type="date" id="sess-form-start" class="control" value="${sessionFormMode.startDate}"
            onchange="updateSessionFormField('startDate', this.value)" />
          <div style="display:flex; flex-wrap:wrap; gap:6px; margin-top:4px;">
            <button type="button" class="btn btn-xs" onclick="updateSessionFormField('startDate', '${currentMondayIso}')">This Week</button>
            <button type="button" class="btn btn-xs" onclick="updateSessionFormField('startDate', '${addDaysIso(currentMondayIso, 7)}')">Next Week</button>
            <button type="button" class="btn btn-xs" onclick="updateSessionFormField('startDate', '${nextAfterLast}')">After Last</button>
          </div>
        </div>

        <div class="num" style="font-size:12.5px; font-weight:600; color:var(--accent-blue); background:rgba(0,122,255,0.08); padding:9px 11px; border-radius:10px;">
          ${esc(previewRange)} (${sessionFormMode.weeks * 7} days)
        </div>

        <div style="display:flex; gap:8px; margin-top:4px;">
          <button type="button" class="btn" style="flex:1;" onclick="cancelSessionForm()">Back</button>
          <button type="button" class="btn btn-blue" style="flex:2;" onclick="saveSessionForm()">${isEdit ? "Save Changes" : "Create Session"}</button>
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
        const dates = getSessionDates(s.startDate, s.weeks);
        const mealCount = countSessionMeals(dates);
        const range = formatSessionRange(s.startDate, s.weeks, true);
        return `
          <div class="session-list-card ${isActive ? "active" : ""}">
            <button type="button" class="session-list-pick" onclick="selectSession('${s.id}')">
              <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                <strong style="font-size:14.5px; color:var(--text-primary);">${esc(s.name)}</strong>
                <span class="session-weeks-badge num">${s.weeks}w</span>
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

window.selectSession = function(sessionId) {
  const found = (app.sessions || []).find(s => s.id === sessionId);
  if (!found) return;
  app.activeSessionId = found.id;
  app.activeWeekStart = found.startDate;
  const dates = getSessionDates(found.startDate, found.weeks);
  app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
  listWeekFilter = "all";
  applyPinnedTemplatesForDates(dates);
  closeSheet("session-manager-backdrop");
  persist();
  renderPlanner();
};

window.startNewSessionForm = function() {
  sessionFormMode = {
    mode: "new",
    name: "",
    startDate: getNextAvailableMonday(),
    weeks: 2
  };
  renderSessionManagerBody();
};

window.startEditSessionForm = function(sessionId) {
  const s = (app.sessions || []).find(x => x.id === sessionId);
  if (!s) return;
  const defaultName = formatSessionRange(s.startDate, s.weeks);
  sessionFormMode = {
    mode: "edit",
    id: s.id,
    name: s.name === defaultName ? "" : s.name,
    startDate: s.startDate,
    weeks: s.weeks
  };
  renderSessionManagerBody();
};

window.cancelSessionForm = function() {
  sessionFormMode = null;
  renderSessionManagerBody();
};

window.updateSessionFormField = function(field, val) {
  if (!sessionFormMode) return;
  if (field === "startDate") {
    if (!val) return;
    sessionFormMode.startDate = getMondayIso(val);
    renderSessionManagerBody();
    return;
  }
  sessionFormMode[field] = val;
};

window.setSessionFormWeeks = function(wks) {
  if (!sessionFormMode) return;
  sessionFormMode.weeks = Math.max(1, Math.min(8, Number(wks) || 1));
  renderSessionManagerBody();
};

window.saveSessionForm = function() {
  if (!sessionFormMode) return;
  const mon = getMondayIso(sessionFormMode.startDate || currentMondayIso);
  const wks = Math.max(1, Math.min(8, Number(sessionFormMode.weeks) || 1));
  const finalName = String(sessionFormMode.name || "").trim() || formatSessionRange(mon, wks);

  if (sessionFormMode.mode === "edit") {
    const target = (app.sessions || []).find(s => s.id === sessionFormMode.id);
    if (target) {
      target.name = finalName;
      target.startDate = mon;
      target.weeks = wks;
      if (app.activeSessionId === target.id) {
        app.activeWeekStart = target.startDate;
        const dates = getSessionDates(target.startDate, target.weeks);
        if (!dates.includes(app.selectedDayIso)) app.selectedDayIso = dates[0];
        applyPinnedTemplatesForDates(dates);
      }
      toast("Session updated");
    }
  } else {
    const created = createSessionRecord({ name: finalName, startDate: mon, weeks: wks });
    app.sessions.push(created);
    app.activeSessionId = created.id;
    app.activeWeekStart = created.startDate;
    const dates = getSessionDates(created.startDate, created.weeks);
    app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
    listWeekFilter = "all";
    applyPinnedTemplatesForDates(dates);
    toast(`Created ${wks}-week session`);
  }

  sessionFormMode = null;
  closeSheet("session-manager-backdrop");
  persist();
  renderPlanner();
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
        const dates = getSessionDates(next.startDate, next.weeks);
        app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
      }
      persist();
      renderSessionManagerBody();
      renderPlanner();
      toast("Session removed");
    }
  );
};

/* =====================================================================
   SESSION ACTIONS SHEET (AUTO-FIT, FILL EMPTY, BALANCE, COPY, CLEAR)
   ===================================================================== */
window.openSessionActions = function() {
  const body = document.getElementById("session-actions-body");
  if (!body) return;
  const session = getActiveSession();

  body.innerHTML = `
    <label class="session-action-row" style="cursor:pointer;">
      <div>
        <div>Auto-Fit Portions</div>
        <div class="session-action-sub">Automatically balance portions when adding meals</div>
      </div>
      <input type="checkbox" ${app.autoFit ? "checked" : ""} style="width:20px; height:20px; accent-color:var(--accent-blue);"
        onchange="toggleAutoFit(this.checked)" />
    </label>

    <button type="button" class="session-action-row" onclick="closeSheet('session-actions-backdrop'); smartFillEmpty();">
      <div>
        <div>Fill Empty Slots</div>
        <div class="session-action-sub">Auto-populate open template slots in this ${session.weeks}-week session</div>
      </div>
      <span style="color:var(--text-muted); font-size:18px;">›</span>
    </button>

    <button type="button" class="session-action-row" onclick="closeSheet('session-actions-backdrop'); balanceWeekPortions();">
      <div>
        <div>Balance Portions</div>
        <div class="session-action-sub">Scale servings into whole recipe batches to hit calorie goals</div>
      </div>
      <span style="color:var(--text-muted); font-size:18px;">›</span>
    </button>

    <button type="button" class="session-action-row" onclick="closeSheet('session-actions-backdrop'); openCopyDialog();">
      <div>
        <div>Copy Meals</div>
        <div class="session-action-sub">Copy any day, week, or month to another date</div>
      </div>
      <span style="color:var(--text-muted); font-size:18px;">›</span>
    </button>

    <button type="button" class="session-action-row" onclick="closeSheet('session-actions-backdrop'); goTab('profile');">
      <div>
        <div>Calorie Targets &amp; Templates</div>
        <div class="session-action-sub">Adjust daily goals and default weekly meal schedules</div>
      </div>
      <span style="color:var(--text-muted); font-size:18px;">›</span>
    </button>

    <button type="button" class="session-action-row danger" onclick="closeSheet('session-actions-backdrop'); clearCurrentWeek();">
      <div>
        <div>Clear Session Meals</div>
        <div class="session-action-sub" style="color:var(--danger); opacity:0.8;">Remove all scheduled meals in ${esc(session.name)}</div>
      </div>
      <span style="font-size:16px;">✕</span>
    </button>
  `;

  openSheet("session-actions-backdrop");
};

/* =====================================================================
   PORTION BALANCING, AUTO-FILL & CLEAR (SESSION-AWARE)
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
        const w = (SLOT_CALORIE_WEIGHTS[slot] || 0.25) / entries.length;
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

window.toggleAutoFit = function(en) {
  app.autoFit = Boolean(en);
  if (app.autoFit) balancePortionsForDates(getActiveSessionDates());
  persist();
  renderPlanner();
};

window.smartFillEmpty = function() {
  if (!app.recipes.length) app.recipes = sampleRecipes();
  const people = ["p1", "p2"];
  const hydrated = app.recipes.map(hydrateRecipe);
  const dates = getActiveSessionDates();
  let count = 0;

  applyPinnedTemplatesForDates(dates);

  dates.forEach((iso, dIdx) => {
    const dow = getDowIndex(iso);
    if (!app.days[iso]) app.days[iso] = emptyDayRecord();
    const rec = app.days[iso];

    people.forEach(pk => {
      const tpl = normalizeWeeklyTemplate(app.people[pk]?.template);
      const dayRule = tpl.days[dow] || { Breakfast: true, Lunch: true, Dinner: true, snacks: 1 };
      const goal = Math.max(0, Number(app.people?.[pk]?.calories) || 0);

      let used = 0;
      MEAL_SLOTS.forEach(s => getPersonSlotList(rec[s], pk, s).forEach(ex => {
        if (ex?.recipeId) used += macrosForEntryWithSides(ex).calories;
      }));

      const emptyTasks = [];
      ["Breakfast", "Lunch", "Dinner"].forEach(slot => {
        if (!dayRule[slot]) return;
        if (!rec[slot][pk]?.recipeId) emptyTasks.push({ slot, snackIdx: null });
      });

      const targetSnacks = Math.max(0, Number(dayRule.snacks ?? 1));
      const curSnacks = getPersonSlotList(rec.Snack, pk, "Snack");
      const filledSnacksCount = curSnacks.filter(e => e?.recipeId).length;
      for (let sIdx = filledSnacksCount; sIdx < targetSnacks; sIdx++) {
        emptyTasks.push({ slot: "Snack", snackIdx: sIdx });
      }

      emptyTasks.forEach((task, idx) => {
        const slot = task.slot;
        const pool = hydrated.filter(r =>
          r.category === slot &&
          (r.eatenBy === "both" || r.eatenBy === pk)
        );
        const fallbackPool = hydrated.filter(r =>
          r.category !== "Side" &&
          (r.eatenBy === "both" || r.eatenBy === pk)
        );
        const list = pool.length ? pool : (fallbackPool.length ? fallbackPool : hydrated.filter(r => r.category !== "Side"));
        if (!list.length) return;

        const r = list[(dIdx + idx + (pk === "p2" ? 1 : 0)) % list.length];
        const perSrv = r.totalCalories / (r.servings > 0 ? r.servings : 1);
        const share = Math.max(150, (goal - used) / Math.max(1, emptyTasks.length - idx));
        const portions = perSrv > 0 ? snapPortions(share / perSrv) : 1;
        const entry = { recipeId: r.id, portions, sides: [] };

        if (slot === "Snack") {
          const arr = [...getPersonSlotList(rec.Snack, pk, "Snack")];
          const emptyPos = arr.findIndex(e => !e?.recipeId);
          if (emptyPos >= 0) arr[emptyPos] = entry; else arr.push(entry);
          rec.Snack[pk] = arr;
        } else {
          rec[slot][pk] = entry;
        }

        used += macrosForEntryWithSides(entry).calories;
        count++;
      });
    });
  });

  if (count > 0) {
    balancePortionsForDates(dates);
  }

  persist();
  renderPlanner();
  toast(count ? `Filled ${count} empty slot(s)` : "No empty template slots to fill");
};

window.balanceWeekPortions = function() {
  const { changed, recipeCount } = balancePortionsForDates(getActiveSessionDates());
  persist();
  renderPlanner();
  toast(changed ? `Balanced ${recipeCount} recipe(s) into whole batches across ${changed} item(s)` : "Portions already balanced");
};

window.clearCurrentWeek = function() {
  const session = getActiveSession();
  const dates = getActiveSessionDates();
  confirmAction(
    "Clear Session Meals?",
    `Remove all scheduled meals for "${session.name}" (${formatSessionRange(session.startDate, session.weeks, true)})?`,
    () => {
      dates.forEach(iso => {
        const fresh = emptyDayRecord();
        ["p1", "p2"].forEach(pk => {
          const tpl = normalizeWeeklyTemplate(app.people[pk]?.template);
          tpl.pinned.forEach(pin => {
            if (pin.slot === "Snack") fresh._cleared[`${pk}:Snack:${pin.id}`] = true;
            else fresh._cleared[`${pk}:${pin.slot}`] = true;
          });
        });
        app.days[iso] = fresh;
      });
      persist();
      renderPlanner();
      toast("Session cleared");
    }
  );
};

/* =====================================================================
   SIDE ATTACHMENT & PORTION CONTROLS ON CALENDAR
   ===================================================================== */
window.attachSideToSlot = function(iso, slot, pk, idx, sideRecipeId) {
  if (!app.days[iso]) app.days[iso] = emptyDayRecord();
  const entry = slot === "Snack"
    ? getPersonSlotList(app.days[iso][slot], pk, "Snack")[idx]
    : app.days[iso][slot][pk];
  if (!entry?.recipeId) return;
  if (!Array.isArray(entry.sides)) entry.sides = [];
  entry.sides.push({ recipeId: sideRecipeId, portions: 1 });
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.removeSideFromSlot = function(iso, slot, pk, idx, sideIdx) {
  const entry = slot === "Snack"
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, "Snack")[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  if (!entry?.sides) return;
  entry.sides.splice(sideIdx, 1);
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.stepSidePortions = function(iso, slot, pk, idx, sideIdx, delta) {
  const entry = slot === "Snack"
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, "Snack")[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  const side = entry?.sides?.[sideIdx];
  if (!side) return;
  side.portions = Math.max(0.25, Math.min(20, Math.round(((Number(side.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.setSidePortions = function(iso, slot, pk, idx, sideIdx, val) {
  const entry = slot === "Snack"
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, "Snack")[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  const side = entry?.sides?.[sideIdx];
  if (!side) return;
  side.portions = (Number(val) > 0) ? Number(val) : 1;
  persist();
  renderPlanner();
};

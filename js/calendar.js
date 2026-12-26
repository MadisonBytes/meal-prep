import { DAY_NAMES, MEAL_SLOTS, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { closeSheet, confirmAction, esc, openSheet, renderMiniMacroBarHtml, setPersonNameResolver, toast } from "./utils.js";
import { addDaysIso, addMonthsYm, currentMondayIso, formatHumanDate, formatMonthLabel, formatSessionDurationBadge, formatSessionRange, getDowIndex, getMondayIso, getSessionDates, getWeekDates, parseIsoDate, toYearMonth, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe, isMultiSlot } from "./models.js";
import { app, cleanupSessionScopedData, createSessionRecord, getActiveSession, getActiveSessionDates, getActiveSessionDays, getSessionDays, persist } from "./state.js";
import { renderCurrentTab } from "./navigation.js";

/* =====================================================================
   CALENDAR & MACRO CALCULATIONS (INCLUDING SIDES)
   ===================================================================== */
let sessionFormMode = null; // null | { mode: "new"|"edit"|"duplicate", id?, sourceId?, name, startDate, endDate, pickStep: "start"|"end", viewYm }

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

export function dayTotals(iso, daysMap = getActiveSessionDays()) {
  const rec = daysMap?.[iso] || {};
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

function countSessionMeals(session) {
  if (!session) return 0;
  const dates = getSessionDates(session.startDate, session.endDate);
  const daysMap = getSessionDays(session);
  let count = 0;
  dates.forEach(iso => {
    const rec = daysMap?.[iso];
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
function countLockedInSession(dates) {
  const days = getActiveSessionDays();
  let count = 0;
  dates.forEach(iso => {
    const rec = days?.[iso];
    if (!rec) return;
    MEAL_SLOTS.forEach(s => {
      ["p1", "p2"].forEach(pk => {
        getPersonSlotList(rec[s], pk, s).forEach(e => {
          if (e?.recipeId && e.locked) count++;
        });
      });
    });
  });
  return count;
}

function renderSessionBar() {
  const wrap = document.getElementById("session-bar");
  if (!wrap) return;
  const session = getActiveSession();
  const dates = getActiveSessionDates();
  const rangeLabel = formatSessionRange(session.startDate, session.endDate, true);
  const lockedCount = countLockedInSession(dates);

  wrap.innerHTML = `
    <div class="plan-action-strip">
      <div class="plan-action-meta">
        <span class="plan-action-range num">${esc(rangeLabel)}</span>
      </div>
      <div class="session-bar-actions">
        <button type="button" class="btn btn-xs btn-blue btn-pill" onclick="autofillActiveSession()" title="Fill unlocked slots using your weekly templates & batching rules">✦ Autofill</button>
        <button type="button" class="btn btn-xs btn-tint-indigo btn-pill" onclick="balanceWeekPortions()" title="Scale portions to match each person's calorie or protein priority">Balance</button>
        ${lockedCount > 0 ? `<button type="button" class="btn btn-xs btn-ghost-pill" onclick="unlockAllSessionMeals()" title="Unlock all locked meals in this plan">🔓 Unlock (${lockedCount})</button>` : ""}
        <button type="button" class="btn btn-xs btn-tint-blue btn-pill" onclick="openNewSessionModal()">+ New Plan</button>
      </div>
    </div>
  `;
}

function renderCalorieSummary() {
  const wrap = document.getElementById("calendar-calorie-summary");
  if (!wrap) return;
  const dates = getActiveSessionDates();

  const sessSum = {
    p1: { calories: 0, protein: 0, carbs: 0, fat: 0, plannedDays: 0 },
    p2: { calories: 0, protein: 0, carbs: 0, fat: 0, plannedDays: 0 }
  };
  dates.forEach(d => {
    const dt = dayTotals(d);
    ["p1", "p2"].forEach(pk => {
      if (dt[pk].calories > 0) sessSum[pk].plannedDays++;
      sessSum[pk].calories += dt[pk].calories;
      sessSum[pk].protein += dt[pk].protein;
      sessSum[pk].carbs += dt[pk].carbs;
      sessSum[pk].fat += dt[pk].fat;
    });
  });

  const totalDays = dates.length;
  const subText = `${Math.max(sessSum.p1.plannedDays, sessSum.p2.plannedDays)}/${totalDays} days planned`;

  const r = 34;
  const C = 2 * Math.PI * r;

  wrap.innerHTML = `
    <div class="cal-summary-head">
      <span class="cal-summary-title">Daily Calorie &amp; Macro Tracker</span>
      <span class="cal-summary-sub num">${esc(subText)}</span>
    </div>
    <div class="cal-summary-grid">
      ${["p1", "p2"].map(pk => {
        const person = app.people[pk] || {};
        const goal = Number(person.calories) || 0;
        const proGoal = Number(person.protein) || 1;
        const carbGoal = Number(person.carbs) || 1;
        const fatGoal = Number(person.fat) || 1;

        const activeDays = sessSum[pk].plannedDays || totalDays || 1;
        const avgCal = Math.round(sessSum[pk].calories / activeDays);
        const avgPro = Math.round(sessSum[pk].protein / activeDays);
        const avgCarb = Math.round(sessSum[pk].carbs / activeDays);
        const avgFat = Math.round(sessSum[pk].fat / activeDays);

        const pct = goal > 0 ? Math.min(100, Math.round((avgCal / goal) * 100)) : 0;
        const dash = ((pct / 100) * C).toFixed(1);
        const diff = goal - avgCal;
        const overGoal = goal > 0 && avgCal > goal * 1.06;
        const onTarget = goal > 0 && Math.abs(diff) <= goal * 0.08 && avgCal > 0;
        const ringColor = overGoal ? "var(--danger)" : (pk === "p1" ? "var(--p1)" : "var(--p2)");

        const statusLabel = avgCal === 0
          ? "Ready to plan"
          : (onTarget ? "On Target ✓" : (diff >= 0 ? `${diff.toLocaleString()} left` : `+${Math.abs(diff).toLocaleString()} over`));
        const statusCls = overGoal ? "is-over" : (onTarget ? "is-good" : "");

        const proPct = Math.min(100, Math.round((avgPro / proGoal) * 100));
        const carbPct = Math.min(100, Math.round((avgCarb / carbGoal) * 100));
        const fatPct = Math.min(100, Math.round((avgFat / fatGoal) * 100));

        return `
          <div class="cal-person-box ${pk}">
            <div class="cal-person-top">
              <span class="cal-person-name"><span class="p-dot ${pk}"></span>${esc(displayPersonName(pk))}</span>
              <span class="cal-status-pill ${statusCls}">${esc(statusLabel)}</span>
            </div>
            <div class="cal-tracker-body">
              <div class="cal-ring-box">
                <svg class="cal-ring-svg" viewBox="0 0 84 84" aria-hidden="true">
                  <circle class="cal-ring-bg" cx="42" cy="42" r="${r}" />
                  <circle class="cal-ring-fill" cx="42" cy="42" r="${r}" style="stroke:${ringColor};" stroke-dasharray="${dash} ${(C - Number(dash)).toFixed(1)}" />
                </svg>
                <div class="cal-ring-center">
                  <strong>${avgCal.toLocaleString()}</strong>
                  <span>${goal ? `/ ${goal.toLocaleString()}` : "kcal"}</span>
                </div>
              </div>
              <div class="cal-mini-macros">
                <div class="cal-mini-row">
                  <div class="cal-mini-head"><span>Protein</span><strong>${avgPro}g</strong></div>
                  <div class="cal-mini-track"><div class="cal-mini-fill pro" style="width:${proPct}%;"></div></div>
                </div>
                <div class="cal-mini-row">
                  <div class="cal-mini-head"><span>Carbs</span><strong>${avgCarb}g</strong></div>
                  <div class="cal-mini-track"><div class="cal-mini-fill carb" style="width:${carbPct}%;"></div></div>
                </div>
                <div class="cal-mini-row">
                  <div class="cal-mini-head"><span>Fat</span><strong>${avgFat}g</strong></div>
                  <div class="cal-mini-track"><div class="cal-mini-fill fat" style="width:${fatPct}%;"></div></div>
                </div>
              </div>
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

/* =====================================================================
   QUICK LIST VIEW (CLEAN DAY-BY-DAY MEAL & CALORIE BREAKDOWN)
   ===================================================================== */
function baseMacrosForEntryWithSides(entry) {
  if (!entry?.recipeId) return { calories: 0, protein: 0, carbs: 0, fat: 0 };
  const m = macrosForPortions(entry.recipeId, 1);
  (entry.sides || []).forEach(side => {
    if (side?.recipeId) {
      const sm = macrosForPortions(side.recipeId, 1);
      m.calories += sm.calories;
      m.protein += sm.protein;
      m.carbs += sm.carbs;
      m.fat += sm.fat;
    }
  });
  return {
    calories: Math.round(m.calories),
    protein: Math.round(m.protein),
    carbs: Math.round(m.carbs),
    fat: Math.round(m.fat)
  };
}

function buildDayMealRows(iso) {
  const rec = getActiveSessionDays()?.[iso] || {};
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
      const baseMacros = baseMacrosForEntryWithSides(e1);

      if (matchP2) {
        usedP2.add(matchP2.idx);
        const m1 = macrosForEntryWithSides(e1);
        const m2 = macrosForEntryWithSides(matchP2.e);
        const sideNames = (e1.sides || [])
          .map(s => app.recipes.find(x => x && x.id === s.recipeId)?.name)
          .filter(Boolean);
        rows.push({
          slot,
          recipeId: e1.recipeId,
          locked: Boolean(e1.locked && matchP2.e.locked),
          items: [
            { pk: "p1", idx: idx1 },
            { pk: "p2", idx: matchP2.idx }
          ],
          name: r1.name,
          sideNames,
          baseMacros,
          tags: [
            { pk: "p1", portions: e1.portions ?? 1, cal: Math.round(m1.calories), pro: Math.round(m1.protein) },
            { pk: "p2", portions: matchP2.e.portions ?? 1, cal: Math.round(m2.calories), pro: Math.round(m2.protein) }
          ]
        });
      } else {
        const m1 = macrosForEntryWithSides(e1);
        const sideNames = (e1.sides || [])
          .map(s => app.recipes.find(x => x && x.id === s.recipeId)?.name)
          .filter(Boolean);
        rows.push({
          slot,
          recipeId: e1.recipeId,
          locked: Boolean(e1.locked),
          items: [{ pk: "p1", idx: idx1 }],
          name: r1.name,
          sideNames,
          baseMacros,
          tags: [{ pk: "p1", portions: e1.portions ?? 1, cal: Math.round(m1.calories), pro: Math.round(m1.protein) }]
        });
      }
    });

    p2List.forEach(({ e: e2, idx: idx2 }) => {
      if (usedP2.has(idx2)) return;
      const r2 = hydrateRecipe(app.recipes.find(x => x && x.id === e2.recipeId) || {});
      const m2 = macrosForEntryWithSides(e2);
      const baseMacros = baseMacrosForEntryWithSides(e2);
      const sideNames = (e2.sides || [])
        .map(s => app.recipes.find(x => x && x.id === s.recipeId)?.name)
        .filter(Boolean);
      rows.push({
        slot,
        recipeId: e2.recipeId,
        locked: Boolean(e2.locked),
        items: [{ pk: "p2", idx: idx2 }],
        name: r2.name,
        sideNames,
        baseMacros,
        tags: [{ pk: "p2", portions: e2.portions ?? 1, cal: Math.round(m2.calories), pro: Math.round(m2.protein) }]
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
  const weekIndices = Array.from({ length: totalWeeks }, (_, i) => i);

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
              ${(p1Cal || p2Cal) ? `
                <div class="day-cal-pills num">
                  ${p1Cal ? `<span class="day-cal-pill p1"><span class="p-dot p1"></span>${p1Cal.toLocaleString()}</span>` : ""}
                  ${p2Cal ? `<span class="day-cal-pill p2"><span class="p-dot p2"></span>${p2Cal.toLocaleString()}</span>` : ""}
                </div>
              ` : ""}
              <button type="button" class="day-quick-add-btn" onclick="openQuickAddMeal('${iso}')" aria-label="Add meal for ${formatHumanDate(iso)}">+</button>
            </div>
          </div>

          ${rows.length ? `
            <div class="session-day-meals">
              ${rows.map(row => {
                const primary = row.items[0] || { pk: "p1", idx: 0 };
                const itemsEnc = esc(JSON.stringify(row.items));
                const p0 = formatPortionShort(row.tags[0].portions);
                const p1 = row.tags.length === 2 ? formatPortionShort(row.tags[1].portions) : null;
                const portionLabel = (p1 !== null && p1 !== p0) ? `${p0}/${p1} srv` : `${p0} srv`;
                const lockIcon = row.locked
                  ? `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4" fill="none"/></svg>`
                  : `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
                return `
                  <div class="session-meal-row ${row.locked ? "is-locked" : ""}">
                    <button type="button" class="session-meal-main" onclick="openMealPicker('${iso}', '${row.slot}', '${primary.pk}', ${primary.idx})">
                      <div class="session-meal-slot-col">
                        <span class="slot-tag ${row.slot}">${row.slot === "Breakfast" ? "Brkfst" : row.slot}</span>
                        <span class="session-meal-dots" aria-label="${row.tags.map(t => esc(displayPersonName(t.pk))).join(" & ")}">
                          ${["p1", "p2"].map(pk => {
                            const has = row.tags.some(t => t.pk === pk);
                            return `<span class="p-dot ${has ? pk : "is-empty"}" title="${has ? esc(displayPersonName(pk)) : ""}"></span>`;
                          }).join("")}
                        </span>
                      </div>
                      <div class="session-meal-info">
                        <span class="session-meal-name">${esc(row.name)}</span>
                        ${row.sideNames.length ? `<span class="session-meal-sides">+ ${esc(row.sideNames.join(", "))}</span>` : ""}
                        <div class="cal-meal-macro-row num">
                          <span class="cal-meal-pill cal">${row.baseMacros.calories} kcal</span>
                          <span class="cal-meal-pill pro">${row.baseMacros.protein}g P</span>
                          <span class="cal-meal-pill srv">${portionLabel}</span>
                        </div>
                        <div class="cal-meal-bar-wrap">
                          ${renderMiniMacroBarHtml(row.baseMacros.protein, row.baseMacros.carbs, row.baseMacros.fat, "100%")}
                        </div>
                      </div>
                    </button>
                    <div class="session-meal-right">
                      <button type="button" class="meal-row-icon-btn lock-btn ${row.locked ? "is-locked" : ""} no-print" onclick="toggleMealRowLock(event, '${iso}', '${row.slot}', ${itemsEnc})" title="${row.locked ? "Locked (kept during Autofill) — click to unlock" : "Lock meal so Autofill keeps it"}" aria-label="${row.locked ? "Unlock" : "Lock"} ${esc(row.name)}">
                        ${lockIcon}
                      </button>
                      <span class="session-meal-chevron" aria-hidden="true">›</span>
                    </div>
                  </div>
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
  renderSessionListView();
}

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

function buildDuplicatedSessionDays(sourceSession, targetDates) {
  if (!sourceSession || !Array.isArray(targetDates) || !targetDates.length) return {};
  const sourceDates = getSessionDates(sourceSession.startDate, sourceSession.endDate);
  const sourceDays = getSessionDays(sourceSession);
  if (!sourceDates.length) return {};
  const copiedDays = {};
  targetDates.forEach((targetIso, idx) => {
    const srcIso = sourceDates[idx % sourceDates.length];
    const srcRec = sourceDays?.[srcIso];
    if (srcRec) {
      copiedDays[targetIso] = JSON.parse(JSON.stringify(srcRec));
    }
  });
  return copiedDays;
}

function renderSessionManagerBody() {
  const body = document.getElementById("session-manager-body");
  const titleEl = document.getElementById("session-sheet-title");
  if (!body) return;

  if (sessionFormMode) {
    const isEdit = sessionFormMode.mode === "edit";
    const isDuplicate = sessionFormMode.mode === "duplicate";
    const sourceSession = isDuplicate
      ? (app.sessions || []).find(x => x.id === sessionFormMode.sourceId)
      : null;
    if (titleEl) {
      titleEl.textContent = isEdit
        ? "Edit Session"
        : (isDuplicate ? "Duplicate Meal Plan" : "New Meal Prep Session");
    }

    const sDate = sessionFormMode.startDate;
    const eDate = sessionFormMode.endDate || sDate;
    const defaultLabel = formatSessionRange(sDate, eDate);
    const durBadge = formatSessionDurationBadge(sDate, eDate);
    const cells = buildCalendarMonthGrid(sessionFormMode.viewYm);
    const pickingEnd = sessionFormMode.pickStep === "end";

    let dupBannerHtml = "";
    if (isDuplicate && sourceSession) {
      const sourceMealCount = countSessionMeals(sourceSession);
      const sourceRange = formatSessionRange(sourceSession.startDate, sourceSession.endDate, true);
      const sourceDaysCount = getSessionDates(sourceSession.startDate, sourceSession.endDate).length;
      const targetDaysCount = sessionFormMode.endDate ? getSessionDates(sDate, eDate).length : 1;
      let lengthNote = "";
      if (sessionFormMode.endDate && targetDaysCount > sourceDaysCount) {
        lengthNote = ` • Meals repeat across ${durBadge}`;
      } else if (sessionFormMode.endDate && targetDaysCount < sourceDaysCount) {
        lengthNote = ` • Copies first ${targetDaysCount} day${targetDaysCount === 1 ? "" : "s"}`;
      }
      dupBannerHtml = `
        <div class="session-dup-banner">
          <div class="session-dup-title">Copying meals from <strong>${esc(sourceSession.name)}</strong></div>
          <div class="session-dup-sub num">${esc(sourceRange)} • ${sourceMealCount} meal${sourceMealCount === 1 ? "" : "s"}${esc(lengthNote)}</div>
        </div>
      `;
    }

    body.innerHTML = `
      <div class="session-form-card">
        ${dupBannerHtml}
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
          <label for="sess-form-name">Plan Name (Optional)</label>
          <input type="text" id="sess-form-name" class="control" value="${esc(sessionFormMode.name)}"
            placeholder="${esc(defaultLabel)}"
            oninput="updateSessionFormField('name', this.value)" />
        </div>

        <div style="display:flex; gap:8px; margin-top:2px;">
          <button type="button" class="btn btn-pill" style="flex:1;" onclick="cancelSessionForm()">Back</button>
          <button type="button" class="btn btn-blue btn-pill" style="flex:2;" onclick="saveSessionForm()">${isEdit ? "Save Changes" : (isDuplicate ? `Duplicate Plan (${durBadge})` : `Create Plan (${durBadge})`)}</button>
        </div>
      </div>
    `;
    return;
  }

  if (titleEl) titleEl.textContent = "Meal Plans";
  const active = getActiveSession();
  const sorted = [...(app.sessions || [])].sort((a, b) => b.startDate.localeCompare(a.startDate));

  body.innerHTML = `
    <button type="button" class="btn btn-blue btn-pill" style="width:100%;" onclick="startNewSessionForm()">+ New Meal Plan</button>

    <div class="stack" style="gap:8px;">
      ${sorted.map(s => {
        const isActive = s.id === active.id;
        const mealCount = countSessionMeals(s);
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
            <div class="session-list-actions">
              <button type="button" class="btn btn-xs btn-tint-blue" onclick="startDuplicateSessionForm('${s.id}')" title="Copy meals into a new set of weeks">Duplicate</button>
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

window.startDuplicateSessionForm = function(sessionId) {
  const s = (app.sessions || []).find(x => x.id === sessionId);
  if (!s) return;
  const nextStart = getNextAvailableStartDate();
  const sourceDayCount = Math.max(1, getSessionDates(s.startDate, s.endDate).length);
  sessionFormMode = {
    mode: "duplicate",
    sourceId: s.id,
    name: "",
    startDate: nextStart,
    endDate: addDaysIso(nextStart, sourceDayCount - 1),
    pickStep: "start",
    viewYm: toYearMonth(nextStart)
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
      toast("Plan updated");
    }
  } else if (sessionFormMode.mode === "duplicate") {
    const source = (app.sessions || []).find(s => s.id === sessionFormMode.sourceId);
    const copiedDays = source ? buildDuplicatedSessionDays(source, dates) : {};
    const created = createSessionRecord({ name: finalName, startDate: sDate, endDate: eDate, days: copiedDays });
    app.sessions.push(created);
    app.activeSessionId = created.id;
    app.activeWeekStart = created.startDate;
    app.batchScope = { weekFilter: "all" };
    app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
    const copiedMeals = countSessionMeals(created);
    toast(`Duplicated plan (${copiedMeals} meal${copiedMeals === 1 ? "" : "s"} • ${formatSessionDurationBadge(sDate, eDate)})`);
  } else {
    const created = createSessionRecord({ name: finalName, startDate: sDate, endDate: eDate });
    app.sessions.push(created);
    app.activeSessionId = created.id;
    app.activeWeekStart = created.startDate;
    app.batchScope = { weekFilter: "all" };
    app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
    toast(`Created plan (${formatSessionDurationBadge(sDate, eDate)})`);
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
    "Delete Meal Plan?",
    `Delete "${target.name}" along with its scheduled meals, grocery progress, and prep progress? Other meal plans won't be affected.`,
    () => {
      app.sessions = app.sessions.filter(s => s.id !== sessionId);
      cleanupSessionScopedData(sessionId);
      if (sessionFormMode?.id === sessionId || sessionFormMode?.sourceId === sessionId) sessionFormMode = null;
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
      toast("Plan deleted");
    }
  );
};

/* =====================================================================
   PORTION BALANCING (SESSION-AWARE)
   ===================================================================== */
export function snapPortions(raw) {
  return Math.round(Math.min(6, Math.max(0.25, Number(raw) || 1)) * 4) / 4;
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

  const days = getActiveSessionDays();
  dates.forEach(iso => {
    const dayRec = days?.[iso];
    if (!dayRec) return;

    ["p1", "p2"].forEach(pk => {
      const person = app.people?.[pk] || {};
      const priority = person.macroPriority === "protein" ? "protein" : "calories";
      const calGoal = Math.max(200, Number(person.calories) || 2000);
      const proGoal = Math.max(30, Number(person.protein) || 140);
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

      // Precompute per-entry macros so protein-priority can allocate 100% of proGoal
      // across protein-bearing meals without any calorie cap.
      const prepared = dayEntries.map(({ entry, mainR, w }) => {
        const mainSrv = mainR.servings > 0 ? mainR.servings : 1;
        const mainCalPerSrv = mainR.totalCalories / mainSrv;
        const mainProPerSrv = mainR.totalProtein / mainSrv;

        const validSides = (entry.sides || [])
          .map(side => ({ side, sideR: getHydrated(side?.recipeId) }))
          .filter(x => x.side && x.sideR);

        const sidesCalPerSrv = validSides.map(({ sideR }) => {
          const sSrv = sideR.servings > 0 ? sideR.servings : 1;
          return sideR.totalCalories / sSrv;
        });
        const sidesProPerSrv = validSides.map(({ sideR }) => {
          const sSrv = sideR.servings > 0 ? sideR.servings : 1;
          return sideR.totalProtein / sSrv;
        });

        const bundleUnitCal = mainCalPerSrv + sidesCalPerSrv.reduce((a, b) => a + b, 0);
        const bundleUnitPro = mainProPerSrv + sidesProPerSrv.reduce((a, b) => a + b, 0);
        return { entry, mainR, w, mainCalPerSrv, mainProPerSrv, validSides, sidesCalPerSrv, sidesProPerSrv, bundleUnitCal, bundleUnitPro };
      });

      const proBearingW = prepared.reduce((sum, x) => sum + (x.bundleUnitPro > 1 ? x.w : 0), 0);
      let negligibleProTotal = 0;
      if (priority === "protein") {
        prepared.forEach(x => {
          if (x.bundleUnitPro <= 1 && x.bundleUnitPro > 0) {
            const entryTargetCal = calGoal * (x.w / totalW);
            const estScale = x.bundleUnitCal > 0 ? (entryTargetCal / x.bundleUnitCal) : 1;
            negligibleProTotal += x.bundleUnitPro * Math.min(6, Math.max(0.1, estScale));
          }
        });
      }
      const remainingProGoal = Math.max(0, proGoal - negligibleProTotal);
      const maxCap = priority === "protein" ? 20 : 6;

      prepared.forEach(({ entry, mainR, w, mainCalPerSrv, mainProPerSrv, validSides, sidesCalPerSrv, sidesProPerSrv, bundleUnitCal, bundleUnitPro }) => {
        const entryShare = w / totalW;
        const entryTargetCal = calGoal * entryShare;
        const entryTargetPro = (priority === "protein" && proBearingW > 0)
          ? remainingProGoal * (w / proBearingW)
          : proGoal * entryShare;
        const itemCount = 1 + validSides.length;

        let mainIdealSrv;
        if (priority === "protein" && bundleUnitPro > 1 && mainProPerSrv > 0) {
          // Hit protein target unconditionally, even if calories go over
          mainIdealSrv = entryTargetPro / bundleUnitPro;
        } else {
          const mainShareCal = bundleUnitCal > 0
            ? entryTargetCal * (mainCalPerSrv / bundleUnitCal)
            : entryTargetCal / itemCount;
          mainIdealSrv = mainCalPerSrv > 0 ? (mainShareCal / mainCalPerSrv) : (mainShareCal / 500);
        }

        pushOcc(mainR.id, {
          ref: entry,
          idealSrv: mainIdealSrv,
          maxCap,
          priority,
          weight: Math.max(0.01, entryTargetCal)
        });

        validSides.forEach(({ side, sideR }, idx) => {
          const sCal = sidesCalPerSrv[idx];
          const sPro = sidesProPerSrv[idx];
          let sideIdealSrv;
          if (priority === "protein" && bundleUnitPro > 1 && sPro > 0) {
            // Scale side proportionally with bundle to hit protein target unconditionally
            sideIdealSrv = entryTargetPro / bundleUnitPro;
          } else {
            const sideShareCal = bundleUnitCal > 0
              ? entryTargetCal * (sCal / bundleUnitCal)
              : entryTargetCal / itemCount;
            sideIdealSrv = sCal > 0 ? (sideShareCal / sCal) : (sideShareCal / 150);
          }

          pushOcc(sideR.id, {
            ref: side,
            idealSrv: sideIdealSrv,
            maxCap,
            priority,
            weight: Math.max(0.01, entryTargetCal)
          });
        });
      });
    });
  });

  const minimizeLeftovers = Boolean(app.autofillRules?.minimizeLeftovers);
  let changed = 0;
  let snappedCount = 0;

  byRecipe.forEach((occs, recipeId) => {
    const r = getHydrated(recipeId);
    if (!r || !occs.length) return;

    const basePortions = occs.map(occ => {
      const cap = Number(occ.maxCap) || 6;
      return Number(Math.min(cap, Math.max(0.1, Number(occ.idealSrv) || 1)).toFixed(2));
    });

    let finalPortions = basePortions;
    const batchSrv = r.servings > 0 ? r.servings : 1;
    const rawTotal = basePortions.reduce((sum, v) => sum + v, 0);

    if (minimizeLeftovers && batchSrv > 0 && rawTotal > 0) {
      const hasProteinPriority = occs.some(occ => occ.priority === "protein");
      const maxDownPct = hasProteinPriority ? 0.12 : 0.15;
      const maxUpPct = 0.15;

      const lowBatches = Math.floor((rawTotal / batchSrv) + 1e-6);
      const highBatches = Math.ceil((rawTotal / batchSrv) - 1e-6);
      const candidates = [];

      if (lowBatches >= 1) {
        const target = Number((lowBatches * batchSrv).toFixed(2));
        const pctDiff = (rawTotal - target) / rawTotal;
        if (pctDiff >= 0 && pctDiff <= maxDownPct) {
          candidates.push({ target, absPct: pctDiff, savesBatch: target < rawTotal - 0.02 });
        }
      }
      if (highBatches >= 1) {
        const target = Number((highBatches * batchSrv).toFixed(2));
        const pctDiff = (target - rawTotal) / rawTotal;
        if (pctDiff >= 0 && pctDiff <= maxUpPct) {
          candidates.push({ target, absPct: pctDiff, savesBatch: false });
        }
      }

      if (candidates.length) {
        candidates.sort((a, b) => {
          // Prefer saving a whole batch when very close, otherwise smallest macro shift
          if (a.savesBatch !== b.savesBatch && Math.abs(a.absPct - b.absPct) <= 0.04) {
            return a.savesBatch ? -1 : 1;
          }
          return a.absPct - b.absPct;
        });

        const targetTotal = candidates[0].target;
        const scale = targetTotal / rawTotal;
        const scaled = occs.map((occ, idx) => {
          const cap = Number(occ.maxCap) || 6;
          return Number(Math.min(cap, Math.max(0.1, basePortions[idx] * scale)).toFixed(2));
        });

        // Absorb tiny ±0.01–0.02 rounding residual onto the largest occurrence so we hit whole batches cleanly
        const scaledSum = scaled.reduce((sum, v) => sum + v, 0);
        const residual = Number((targetTotal - scaledSum).toFixed(2));
        if (Math.abs(residual) > 0 && Math.abs(residual) <= 0.05 * occs.length) {
          let bestIdx = 0;
          for (let i = 1; i < scaled.length; i++) {
            if (scaled[i] > scaled[bestIdx]) bestIdx = i;
          }
          const cap = Number(occs[bestIdx].maxCap) || 6;
          const adjusted = Number((scaled[bestIdx] + residual).toFixed(2));
          if (adjusted >= 0.1 && adjusted <= cap) {
            scaled[bestIdx] = adjusted;
          }
        }

        const finalSum = scaled.reduce((sum, v) => sum + v, 0);
        if (Math.abs(finalSum - targetTotal) <= 0.02) {
          finalPortions = scaled;
          if (Math.abs(rawTotal - targetTotal) > 0.02) snappedCount++;
        }
      }
    }

    occs.forEach((occ, idx) => {
      const nextPortion = finalPortions[idx];
      if (occ.ref.portions !== nextPortion) {
        occ.ref.portions = nextPortion;
        changed++;
      }
    });
  });

  return { changed, recipeCount: byRecipe.size, snappedCount };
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
  const { changed, recipeCount, snappedCount } = balancePortionsForDates(getActiveSessionDates());
  persist();
  renderPlanner();
  const snapNote = snappedCount > 0 ? ` • ${snappedCount} batch-fitted` : "";
  toast(changed ? `Balanced portions for ${recipeCount} recipe(s) across ${changed} item(s)${snapNote}` : "Portions already balanced");
};

/* =====================================================================
   MEAL LOCKING & QUICK SIMILAR-MACRO SWAP
   ===================================================================== */
window.toggleMealRowLock = function(e, iso, slot, items) {
  if (e) e.stopPropagation();
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return;
  const rec = getActiveSessionDays()?.[iso]?.[slot];
  if (!rec) return;

  const entries = list.map(({ pk, idx }) => {
    const arr = getPersonSlotList(rec, pk, slot);
    return arr[idx] || null;
  }).filter(e => e?.recipeId);

  if (!entries.length) return;
  const nextLocked = !entries.every(en => Boolean(en.locked));
  entries.forEach(en => { en.locked = nextLocked; });

  persist();
  renderPlanner();
  const rName = app.recipes.find(x => x && x.id === entries[0].recipeId)?.name || "Meal";
  toast(nextLocked ? `🔒 Locked "${rName}"` : `🔓 Unlocked "${rName}"`);
};

window.unlockAllSessionMeals = function() {
  const dates = getActiveSessionDates();
  const days = getActiveSessionDays();
  let unlocked = 0;
  dates.forEach(iso => {
    const rec = days?.[iso];
    if (!rec) return;
    MEAL_SLOTS.forEach(s => {
      ["p1", "p2"].forEach(pk => {
        getPersonSlotList(rec[s], pk, s).forEach(e => {
          if (e?.recipeId && e.locked) {
            e.locked = false;
            unlocked++;
          }
        });
      });
    });
  });
  if (!unlocked) return;
  persist();
  renderPlanner();
  toast(`Unlocked ${unlocked} meal${unlocked === 1 ? "" : "s"}`);
};

/* =====================================================================
   SIDE ATTACHMENT & PORTION CONTROLS ON CALENDAR
   ===================================================================== */
window.attachSideToSlot = function(iso, slot, pk, idx, sideRecipeId) {
  const days = getActiveSessionDays();
  if (!days[iso]) days[iso] = emptyDayRecord();
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(days[iso][slot], pk, slot)[idx]
    : days[iso][slot][pk];
  if (!entry?.recipeId) return;
  if (!Array.isArray(entry.sides)) entry.sides = [];
  entry.sides.push({ recipeId: sideRecipeId, portions: 1 });
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.removeSideFromSlot = function(iso, slot, pk, idx, sideIdx) {
  const days = getActiveSessionDays();
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(days?.[iso]?.[slot], pk, slot)[idx]
    : days?.[iso]?.[slot]?.[pk];
  if (!entry?.sides) return;
  entry.sides.splice(sideIdx, 1);
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.stepSidePortions = function(iso, slot, pk, idx, sideIdx, delta) {
  const days = getActiveSessionDays();
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(days?.[iso]?.[slot], pk, slot)[idx]
    : days?.[iso]?.[slot]?.[pk];
  const side = entry?.sides?.[sideIdx];
  if (!side) return;
  side.portions = Math.max(0.25, Math.min(20, Math.round(((Number(side.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.setSidePortions = function(iso, slot, pk, idx, sideIdx, val) {
  const days = getActiveSessionDays();
  const entry = isMultiSlot(slot)
    ? getPersonSlotList(days?.[iso]?.[slot], pk, slot)[idx]
    : days?.[iso]?.[slot]?.[pk];
  const side = entry?.sides?.[sideIdx];
  if (!side) return;
  side.portions = (Number(val) > 0) ? Number(val) : 1;
  persist();
  renderPlanner();
};

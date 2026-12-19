import { DAY_NAMES, MEAL_SLOTS, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { confirmAction, esc, toast } from "./utils.js";
import { addDaysIso, currentMondayIso, formatHumanDate, getDowIndex, getWeekDates, parseIsoDate, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe, normalizeWeeklyTemplate, sampleRecipes } from "./models.js";
import { app, applyPinnedTemplatesForDates, persist } from "./state.js";

/* =====================================================================
   CALENDAR & MACRO CALCULATIONS (INCLUDING SIDES)
   ===================================================================== */
export function displayPersonName(pk) {
  return String(app.people?.[pk]?.name || "").trim() || (pk === "p1" ? "Person 1" : "Person 2");
}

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

function renderCalorieSummary() {
  const wrap = document.getElementById("calendar-calorie-summary");
  if (!wrap) return;
  const dates = getWeekDates(app.activeWeekStart);
  const weekSum = { p1: { calories: 0, protein: 0 }, p2: { calories: 0, protein: 0 } };
  dates.forEach(d => {
    const dt = dayTotals(d);
    weekSum.p1.calories += dt.p1.calories; weekSum.p1.protein += dt.p1.protein;
    weekSum.p2.calories += dt.p2.calories; weekSum.p2.protein += dt.p2.protein;
  });
  const selDay = dates.includes(app.selectedDayIso) ? app.selectedDayIso : dates[0];
  const selTotals = dayTotals(selDay);
  const selDtObj = parseIsoDate(selDay);
  const selLabel = `${DAY_NAMES[(selDtObj.getDay() + 6) % 7].slice(0, 3)}, ${formatHumanDate(selDay)}`;

  wrap.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center;">
      <strong style="font-size:14px;">${esc(selLabel)} • Calorie Summary</strong>
      <button type="button" class="btn btn-sm" onclick="goTab('profile')">Targets &amp; Templates</button>
    </div>
    <div class="cal-summary-grid">
      ${["p1", "p2"].map(pk => {
        const goal = Number(app.people[pk]?.calories) || 0;
        const wkGoal = goal * 7;
        const dayCal = Math.round(selTotals[pk].calories);
        const wkCal = Math.round(weekSum[pk].calories);
        const dayPct = goal > 0 ? Math.min(100, Math.round((dayCal / goal) * 100)) : 0;
        return `
          <div class="cal-person-box ${pk}">
            <div style="display:flex; justify-content:space-between; font-size:13px; font-weight:700;">
              <span>${esc(displayPersonName(pk))}</span>
              <span>${dayCal.toLocaleString()} / ${goal ? goal.toLocaleString() : "—"} kcal</span>
            </div>
            <div class="meter"><div class="meter-fill" style="width:${dayPct}%; background:${pk === "p1" ? "var(--p1)" : "var(--p2)"};"></div></div>
            <div style="display:flex; justify-content:space-between; font-size:11.5px; color:var(--text-muted);">
              <span>Week: <strong style="color:var(--text-secondary);">${wkCal.toLocaleString()}</strong>${wkGoal ? ` / ${wkGoal.toLocaleString()}` : ""} kcal</span>
              <span>${Math.round(selTotals[pk].protein)}g P today</span>
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

window.stepWeek = function(delta) {
  app.activeWeekStart = addDaysIso(app.activeWeekStart, delta * 7);
  app.selectedDayIso = app.activeWeekStart;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderPlanner();
};

window.jumpToCurrentWeek = function() {
  app.activeWeekStart = currentMondayIso;
  app.selectedDayIso = todayIso;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderPlanner();
};

window.selectCalendarDay = function(iso) {
  app.selectedDayIso = iso;
  persist(false);
  renderPlanner();
};

export function snapPortions(raw) {
  return Math.round(Math.min(6, Math.max(0.25, Number(raw) || 1)) * 4) / 4;
}

export function fitDayForPerson(iso, pk) {
  const dayRec = app.days?.[iso];
  if (!dayRec) return 0;
  const goal = Math.max(200, Number(app.people?.[pk]?.calories) || 2000);
  const items = [];
  let totalW = 0;

  MEAL_SLOTS.forEach(s => {
    const entries = getPersonSlotList(dayRec[s], pk, s).filter(e => e?.recipeId);
    if (!entries.length) return;
    const w = (SLOT_CALORIE_WEIGHTS[s] || 0.25) / entries.length;
    entries.forEach(entry => {
      const raw = app.recipes.find(x => x && x.id === entry.recipeId);
      if (!raw) return;
      const r = hydrateRecipe(raw);
      const mainPerSrv = r.totalCalories / (r.servings > 0 ? r.servings : 1);

      // Combined calories of main + sides at current ratio so Auto-Fit & Balance scale both together
      const curMainPort = entry.portions || 1;
      let bundleCurCal = mainPerSrv * curMainPort;
      (entry.sides || []).forEach(side => {
        const sr = app.recipes.find(x => x && x.id === side.recipeId);
        if (sr) {
          const hs = hydrateRecipe(sr);
          bundleCurCal += (hs.totalCalories / (hs.servings > 0 ? hs.servings : 1)) * (side.portions || 1);
        }
      });

      if (mainPerSrv > 0 && bundleCurCal > 0) {
        items.push({ entry, mainPerSrv, bundleCurCal, curMainPort, w });
        totalW += w;
      }
    });
  });

  if (!items.length || totalW <= 0) return 0;
  let changed = 0, rem = goal;

  items.forEach((it, idx) => {
    const target = idx === items.length - 1 ? Math.max(120, rem) : Math.max(120, goal * (it.w / totalW));
    const scale = target / it.bundleCurCal;
    const nextMainP = snapPortions(it.curMainPort * scale);
    const actualFactor = it.curMainPort > 0 ? (nextMainP / it.curMainPort) : scale;

    if (it.entry.portions !== nextMainP) {
      it.entry.portions = nextMainP;
      changed++;
    }

    // Scale attached sides by the same ratio
    (it.entry.sides || []).forEach(side => {
      const nextSideP = snapPortions((side.portions || 1) * actualFactor);
      if (side.portions !== nextSideP) {
        side.portions = nextSideP;
        changed++;
      }
    });

    rem -= macrosForEntryWithSides(it.entry).calories;
  });

  return changed;
}

window.toggleAutoFit = function(en) {
  app.autoFit = Boolean(en);
  if (app.autoFit) getWeekDates(app.activeWeekStart).forEach(iso => { fitDayForPerson(iso, "p1"); fitDayForPerson(iso, "p2"); });
  persist();
  renderPlanner();
};

window.smartFillEmpty = function() {
  if (!app.recipes.length) app.recipes = sampleRecipes();
  const people = ["p1", "p2"];
  const hydrated = app.recipes.map(hydrateRecipe);
  let count = 0;

  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));

  getWeekDates(app.activeWeekStart).forEach((iso, dIdx) => {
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

      // Build list of empty slots enabled by this person's weekly template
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
        // Filter out Sides and filter by eatenBy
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

  persist();
  renderPlanner();
  toast(count ? `Filled ${count} empty slot(s)` : "No empty template slots to fill");
};

window.balanceWeekPortions = function() {
  let changed = 0;
  getWeekDates(app.activeWeekStart).forEach(iso => {
    changed += fitDayForPerson(iso, "p1");
    changed += fitDayForPerson(iso, "p2");
  });
  persist();
  renderPlanner();
  toast(changed ? `Balanced portions across ${changed} item(s)` : "Portions already balanced");
};

window.clearCurrentWeek = function() {
  confirmAction("Clear Active Week?", `Remove all scheduled meals for ${formatHumanDate(app.activeWeekStart)} – ${formatHumanDate(addDaysIso(app.activeWeekStart, 6))}?`, () => {
    getWeekDates(app.activeWeekStart).forEach(iso => {
      const fresh = emptyDayRecord();
      // Mark template pinned slots as cleared for this week so they don't immediately re-appear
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
    toast("Week cleared");
  });
};

function renderPersonSlotBox(iso, slot, pk, label, isTemplateEnabled, templateSnackCount) {
  const rec = app.days?.[iso]?.[slot] || {};
  const isSnack = slot === "Snack";
  let list = getPersonSlotList(rec, pk, slot);

  // For snacks, ensure we display at least templateSnackCount slots (or however many are filled)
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

        // Suggested sides from the recipe that aren't already attached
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
            <div class="portion-stepper-row">
              <div class="ios-stepper num">
                <button type="button" ${hasR ? "" : "disabled"} onclick="stepSlotPortions('${iso}', '${slot}', '${pk}', -0.25, ${idx})">−</button>
                <input type="number" step="0.25" min="0.25" max="20" value="${port}" ${hasR ? "" : "disabled"}
                  onchange="inlineSetPortions('${iso}', '${slot}', '${pk}', this.value, ${idx})" />
                <button type="button" ${hasR ? "" : "disabled"} onclick="stepSlotPortions('${iso}', '${slot}', '${pk}', 0.25, ${idx})">+</button>
              </div>
              <span style="font-size:11.5px; font-weight:600; color:var(--text-muted);">srv</span>
              <button type="button" class="clear-circle-btn" ${hasR || (isSnack && list.length > 1) ? "" : "disabled"}
                onclick="clearSlotMeal('${iso}', '${slot}', '${pk}', ${idx})">✕</button>
            </div>

            ${hasR ? `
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
                          <input type="number" style="width:44px; height:28px; font-size:13px;" step="0.25" min="0.25" max="20" value="${side.portions ?? 1}"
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

export function renderPlanner() {
  const dates = getWeekDates(app.activeWeekStart);
  if (!dates.includes(app.selectedDayIso)) {
    app.selectedDayIso = dates.includes(todayIso) ? todayIso : dates[0];
  }

  renderCalorieSummary();

  const rangeText = `${formatHumanDate(dates[0])} – ${formatHumanDate(dates[6], true)}`;
  document.getElementById("active-week-range-label").textContent = rangeText;
  document.getElementById("header-subtitle").textContent = `${formatHumanDate(dates[0])} – ${formatHumanDate(dates[6])}`;
  document.getElementById("autofit-checkbox").checked = Boolean(app.autoFit);

  document.getElementById("ios-day-strip").innerHTML = dates.map((iso, i) => {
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
  }).join("");

  const p1n = displayPersonName("p1");
  const p2n = displayPersonName("p2");

  const selIso = app.selectedDayIso;
  const selDow = getDowIndex(selIso);
  const p1TplDay = normalizeWeeklyTemplate(app.people.p1?.template).days[selDow];
  const p2TplDay = normalizeWeeklyTemplate(app.people.p2?.template).days[selDow];

  document.getElementById("mobile-day-agenda").innerHTML = MEAL_SLOTS.map(slot => {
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

  const topRow = `
    <tr class="num">
      <td style="background:var(--bg-grouped); font-weight:700; font-size:12px;">Totals</td>
      ${dates.map(iso => {
        const dt = dayTotals(iso);
        return `<td style="background:var(--bg-grouped); font-size:11px; font-weight:700;">
          <div style="color:var(--p1-text);">${esc(p1n)}: ${Math.round(dt.p1.calories)} kcal</div>
          <div style="color:var(--p2-text);">${esc(p2n)}: ${Math.round(dt.p2.calories)} kcal</div>
        </td>`;
      }).join("")}
    </tr>
  `;

  const bodyRows = MEAL_SLOTS.map(slot => `
    <tr>
      <td style="background:var(--bg-grouped); font-weight:700; font-size:12px; color:var(--text-secondary);">${slot}</td>
      ${dates.map(iso => {
        const dow = getDowIndex(iso);
        const t1 = normalizeWeeklyTemplate(app.people.p1?.template).days[dow];
        const t2 = normalizeWeeklyTemplate(app.people.p2?.template).days[dow];
        const p1On = slot === "Snack" ? (t1.snacks > 0) : Boolean(t1[slot]);
        const p2On = slot === "Snack" ? (t2.snacks > 0) : Boolean(t2[slot]);
        return `<td>
          <div style="display:flex; flex-direction:column; gap:6px;">
            ${renderPersonSlotBox(iso, slot, "p1", p1n, p1On, t1.snacks)}
            ${renderPersonSlotBox(iso, slot, "p2", p2n, p2On, t2.snacks)}
          </div>
        </td>`;
      }).join("")}
    </tr>
  `).join("");

  document.getElementById("weeks-container").innerHTML = `
    <table class="week-grid">
      <thead>
        <tr>
          <th>Day</th>
          ${dates.map((iso, i) => `
            <th>
              <button type="button" style="background:none; border:none; padding:0; font:inherit; color:inherit; cursor:pointer;" onclick="selectCalendarDay('${iso}')">
                ${DAY_NAMES[i].slice(0, 3)} ${formatHumanDate(iso)}
              </button>
            </th>
          `).join("")}
        </tr>
      </thead>
      <tbody>${topRow}${bodyRows}</tbody>
    </table>
  `;
}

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
  if (app.autoFit) fitDayForPerson(iso, pk);
  persist();
  renderPlanner();
};

window.removeSideFromSlot = function(iso, slot, pk, idx, sideIdx) {
  const entry = slot === "Snack"
    ? getPersonSlotList(app.days?.[iso]?.[slot], pk, "Snack")[idx]
    : app.days?.[iso]?.[slot]?.[pk];
  if (!entry?.sides) return;
  entry.sides.splice(sideIdx, 1);
  if (app.autoFit) fitDayForPerson(iso, pk);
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

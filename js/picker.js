import { DAY_NAMES, MEAL_SLOTS, RECIPE_CATEGORIES, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { closeSheet, confirmAction, esc, openSheet, renderPersonDotsBadge, toast } from "./utils.js";
import { addDaysIso, formatHumanDate, getDowIndex, getMondayIso, getWeekDates, parseIsoDate, todayIso } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe, isMultiSlot } from "./models.js";
import { app, getActiveSession, getActiveSessionDates, persist } from "./state.js";
import { balancePortionsForDates, balanceWeekForIso, dayTotals, displayPersonName, renderPlanner, snapPortions } from "./calendar.js";

/* =====================================================================
   3-STEP MEAL BUILDER (MEAL -> SIDES -> SCHEDULE: TIME, DAYS & PEOPLE)
   ===================================================================== */
let pickerCtx = null;
let pickerCat = "ALL";

function getHydratedRecipe(id) {
  const raw = app.recipes.find(x => x && x.id === id);
  return raw ? hydrateRecipe(raw) : null;
}

function perServingMacros(r) {
  if (!r) return { calories: 0, protein: 0 };
  const srv = r.servings > 0 ? r.servings : 1;
  return {
    calories: Math.round(r.totalCalories / srv),
    protein: Math.round(r.totalProtein / srv)
  };
}

function comboMacros(mealId, sideIds) {
  const main = perServingMacros(getHydratedRecipe(mealId));
  let calories = main.calories;
  let protein = main.protein;
  (sideIds || []).forEach(sid => {
    const sm = perServingMacros(getHydratedRecipe(sid));
    calories += sm.calories;
    protein += sm.protein;
  });
  return { calories, protein };
}

function suggestedPortionsForPerson(recipeId, pk) {
  const r = getHydratedRecipe(recipeId);
  if (!r) return 1;
  const perSrv = r.totalCalories / (r.servings > 0 ? r.servings : 1);
  if (perSrv <= 0) return 1;
  const goal = Math.max(1200, Number(app.people?.[pk]?.calories) || 2000);
  const weight = SLOT_CALORIE_WEIGHTS[r.category] || 0.30;
  return snapPortions((goal * weight) / perSrv);
}

function getBuilderDayWindow(anchorIso) {
  const sessionDates = getActiveSessionDates();
  if (sessionDates.includes(anchorIso)) return sessionDates;
  return getWeekDates(getMondayIso(anchorIso));
}

function slotHasMealOnDay(iso, slot, people) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return false;
  return (people || ["p1", "p2"]).some(pk =>
    getPersonSlotList(rec, pk, slot).some(e => Boolean(e?.recipeId))
  );
}

function formatShortSrv(val) {
  const n = Math.max(0.25, Number(val) || 1);
  return Number(n.toFixed(2)).toString();
}

function defaultMealPortions(rid) {
  return {
    p1: suggestedPortionsForPerson(rid, "p1"),
    p2: suggestedPortionsForPerson(rid, "p2")
  };
}

function ensureSidePortions(sid) {
  if (!pickerCtx) return { p1: 1, p2: 1 };
  if (!pickerCtx.sidePortions) pickerCtx.sidePortions = {};
  if (!pickerCtx.sidePortions[sid]) {
    pickerCtx.sidePortions[sid] = { p1: 1, p2: 1 };
  }
  return pickerCtx.sidePortions[sid];
}

function renderServingBreakdownHtml(type, rid, portionsByPerson) {
  const r = getHydratedRecipe(rid);
  const perSrv = perServingMacros(r);
  const people = (pickerCtx?.selectedPeople?.length ? pickerCtx.selectedPeople : ["p1", "p2"]);

  return `
    <div class="cfa-serving-breakdown" onclick="event.stopPropagation()">
      <div class="cfa-serving-breakdown-label">Servings per person</div>
      <div class="cfa-serving-rows">
        ${people.map(pk => {
          const val = Math.max(0.25, Number(portionsByPerson?.[pk]) || 1);
          const kcal = Math.round(perSrv.calories * val);
          return `
            <div class="cfa-serving-row ${pk}">
              <div class="cfa-serving-person">
                <span class="p-dot ${pk}"></span>
                <span class="cfa-serving-name">${esc(displayPersonName(pk))}</span>
                <span class="cfa-serving-cal num">${kcal} kcal</span>
              </div>
              <div class="cfa-mini-stepper num">
                <button type="button" class="cfa-mini-stepper-btn" ${val <= 0.25 ? "disabled" : ""} onclick="stepPickerItemPortion(event, '${type}', '${esc(rid)}', '${pk}', -0.25)" aria-label="Decrease servings">−</button>
                <span class="cfa-mini-stepper-val">${formatShortSrv(val)}</span>
                <button type="button" class="cfa-mini-stepper-btn" ${val >= 20 ? "disabled" : ""} onclick="stepPickerItemPortion(event, '${type}', '${esc(rid)}', '${pk}', 0.25)" aria-label="Increase servings">+</button>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    </div>
  `;
}

window.openQuickAddMeal = function(defaultDayIso = null) {
  const sessionDates = getActiveSessionDates();
  const anchorIso = (defaultDayIso && sessionDates.includes(defaultDayIso))
    ? defaultDayIso
    : (sessionDates.includes(app.selectedDayIso)
      ? app.selectedDayIso
      : (sessionDates.includes(todayIso) ? todayIso : sessionDates[0]));

  pickerCtx = {
    mode: "meal",
    quickAdd: true,
    step: 1,
    iso: anchorIso,
    slot: "Lunch",
    slotCustomized: false,
    pk: "p1",
    idx: 0,
    existingRecipeId: null,
    selectedMealId: null,
    selectedSideIds: [],
    mealPortions: { p1: 1, p2: 1 },
    sidePortions: {},
    portionsCustomized: false,
    showAllAsSides: false,
    dayWindow: sessionDates,
    selectedDays: [anchorIso],
    selectedPeople: ["p1", "p2"],
    peopleCustomized: false
  };
  pickerCat = "ALL";

  const searchEl = document.getElementById("picker-search");
  if (searchEl) searchEl.value = "";

  renderPickerView();
  openSheet("picker-backdrop");
};

window.openMealPicker = function(iso, slot, pk, idx = 0) {
  const existing = getPersonSlotList(app.days?.[iso]?.[slot], pk, slot)[idx];
  const dayWindow = getBuilderDayWindow(iso);
  const existingRid = existing?.recipeId || null;

  const p1Existing = getPersonSlotList(app.days?.[iso]?.[slot], "p1", slot).find(e => e?.recipeId && e.recipeId === existingRid);
  const p2Existing = getPersonSlotList(app.days?.[iso]?.[slot], "p2", slot).find(e => e?.recipeId && e.recipeId === existingRid);

  const mealPortions = existingRid ? {
    p1: Number(p1Existing?.portions) || suggestedPortionsForPerson(existingRid, "p1"),
    p2: Number(p2Existing?.portions) || suggestedPortionsForPerson(existingRid, "p2")
  } : { p1: 1, p2: 1 };

  const selectedSideIds = Array.isArray(existing?.sides) ? existing.sides.map(s => s.recipeId).filter(Boolean) : [];
  const sidePortions = {};
  selectedSideIds.forEach(sid => {
    const p1Side = (p1Existing?.sides || []).find(s => s?.recipeId === sid);
    const p2Side = (p2Existing?.sides || []).find(s => s?.recipeId === sid);
    sidePortions[sid] = {
      p1: Number(p1Side?.portions) || 1,
      p2: Number(p2Side?.portions) || 1
    };
  });

  const initialPeople = [];
  if (p1Existing) initialPeople.push("p1");
  if (p2Existing) initialPeople.push("p2");

  pickerCtx = {
    mode: "meal",
    quickAdd: false,
    step: 1,
    iso,
    slot,
    slotCustomized: true,
    pk,
    idx,
    existingRecipeId: existingRid,
    selectedMealId: existingRid,
    selectedSideIds,
    mealPortions,
    sidePortions,
    portionsCustomized: false,
    showAllAsSides: false,
    dayWindow,
    selectedDays: [iso],
    selectedPeople: initialPeople.length ? initialPeople : ["p1", "p2"],
    peopleCustomized: initialPeople.length > 0
  };
  pickerCat = slot === "Snack" ? "Snack" : "ALL";

  const searchEl = document.getElementById("picker-search");
  if (searchEl) searchEl.value = "";

  renderPickerView();
  openSheet("picker-backdrop");
};

window.openSidePicker = function(iso, slot, pk, idx = 0) {
  pickerCtx = {
    mode: "side",
    quickAdd: false,
    step: 1,
    iso,
    slot,
    slotCustomized: true,
    pk,
    idx,
    existingRecipeId: null,
    selectedMealId: null,
    selectedSideIds: [],
    showAllAsSides: false,
    dayWindow: [],
    selectedDays: [iso],
    selectedPeople: [pk]
  };
  pickerCat = "Side";

  const searchEl = document.getElementById("picker-search");
  if (searchEl) searchEl.value = "";

  renderPickerView();
  openSheet("picker-backdrop");
};

window.closeMealPicker = function() {
  document.getElementById("picker-search")?.blur();
  closeSheet("picker-backdrop");
  pickerCtx = null;
};

window.setPickerCat = function(c) {
  pickerCat = c;
  renderPickerPills();
  renderMealPickerList();
};

window.setPickerSlot = function(nextSlot) {
  if (!pickerCtx || !MEAL_SLOTS.includes(nextSlot)) return;
  pickerCtx.slot = nextSlot;
  pickerCtx.slotCustomized = true;
  renderPickerView();
};

window.pickerGoToStep = function(targetStep) {
  if (!pickerCtx || pickerCtx.mode !== "meal") return;
  if (targetStep > 1 && !pickerCtx.selectedMealId) return;
  document.getElementById("picker-search")?.blur();
  pickerCtx.step = targetStep;
  renderPickerView();
};

window.pickerGoBack = function() {
  if (!pickerCtx || pickerCtx.mode !== "meal") return;
  if (pickerCtx.step > 1) {
    pickerCtx.step -= 1;
    renderPickerView();
  }
};

function renderPickerPills() {
  const el = document.getElementById("picker-cat-pills");
  if (!el || !pickerCtx) return;
  const cats = pickerCtx.mode === "side"
    ? ["Side", "ALL", "Snack", "Lunch", "Dinner"]
    : ["ALL", ...RECIPE_CATEGORIES];
  el.innerHTML = cats.map(c =>
    `<button type="button" class="choice-chip ${pickerCat === c ? "active" : ""}" onclick="setPickerCat('${c}')">${c === "ALL" ? "All" : c}</button>`
  ).join("");
}

function renderPickerHeader() {
  if (!pickerCtx) return;
  const { mode, step, iso, slot, pk, quickAdd, existingRecipeId, selectedMealId } = pickerCtx;

  const titleEl = document.getElementById("picker-title");
  const subEl = document.getElementById("picker-sub");
  const backBtn = document.getElementById("picker-back-btn");
  const clearBtn = document.getElementById("picker-clear-btn");
  const stepperBar = document.getElementById("picker-stepper-bar");
  const searchWrap = document.getElementById("picker-search-wrap");

  if (mode === "side") {
    titleEl.textContent = `Add Side • ${displayPersonName(pk)}`;
    subEl.textContent = `${slot} on ${formatHumanDate(iso)}`;
    backBtn?.classList.add("hidden");
    clearBtn?.classList.add("hidden");
    stepperBar?.classList.add("hidden");
    searchWrap?.classList.remove("hidden");
    renderPickerPills();
    return;
  }

  const session = getActiveSession();
  const goal = Number(app.people?.[pk]?.calories) || 0;
  const used = Math.round(dayTotals(iso)[pk].calories);
  const rem = goal - used;

  const stepTitles = {
    1: quickAdd ? "Choose a Meal" : `Pick ${slot}`,
    2: "Add a Side",
    3: "Schedule Meal"
  };

  titleEl.textContent = stepTitles[step] || "Build Meal";
  subEl.textContent = quickAdd
    ? `${session.name} • ${formatHumanDate(iso)}`
    : `${formatHumanDate(iso)} • ${displayPersonName(pk)}${goal ? ` • ${rem >= 0 ? rem + " kcal left" : Math.abs(rem) + " kcal over"}` : ""}`;

  backBtn?.classList.toggle("hidden", step === 1);
  clearBtn?.classList.toggle("hidden", !existingRecipeId);
  stepperBar?.classList.remove("hidden");
  searchWrap?.classList.toggle("hidden", step !== 1);

  if (stepperBar) {
    const steps = [
      { n: 1, label: "Meal" },
      { n: 2, label: "Sides" },
      { n: 3, label: "Schedule" }
    ];
    stepperBar.innerHTML = steps.map(s => {
      const isActive = step === s.n;
      const isDone = step > s.n;
      const canClick = s.n === 1 || Boolean(selectedMealId);
      return `<button type="button" class="cfa-step-pill ${isActive ? "active" : ""} ${isDone ? "done" : ""} ${canClick ? "clickable" : ""}" ${canClick ? `onclick="pickerGoToStep(${s.n})"` : "disabled"}>
        <span class="cfa-step-num">${isDone ? "✓" : s.n}</span>
        <span>${s.label}</span>
      </button>`;
    }).join("");
  }

  if (step === 1) renderPickerPills();
}

function renderPickerView() {
  if (!pickerCtx) return;
  renderPickerHeader();

  const body = document.getElementById("picker-step-content");
  const footer = document.getElementById("picker-footer");
  if (!body || !footer) return;

  if (pickerCtx.mode === "side") {
    footer.classList.add("hidden");
    footer.innerHTML = "";
    renderMealPickerList();
    return;
  }

  if (pickerCtx.step === 1) {
    renderMealPickerList();
    const selMeal = getHydratedRecipe(pickerCtx.selectedMealId);
    if (selMeal) {
      footer.classList.remove("hidden");
      footer.innerHTML = `
        <button type="button" class="cfa-cta-btn" onclick="pickerGoToStep(2)">
          <span>Next: Sides</span>
          <span class="cfa-cta-pill">${esc(selMeal.name)}</span>
        </button>
      `;
    } else {
      footer.classList.add("hidden");
      footer.innerHTML = "";
    }
    return;
  }

  if (pickerCtx.step === 2) {
    renderSideStep(body, footer);
    return;
  }

  renderQuantityStep(body, footer);
}

window.renderMealPickerList = function() {
  if (!pickerCtx) return;
  const body = document.getElementById("picker-step-content");
  if (!body) return;
  if (pickerCtx.mode === "meal" && pickerCtx.step !== 1) return;

  const q = (document.getElementById("picker-search")?.value || "").toLowerCase().trim();
  const list = app.recipes.map(hydrateRecipe).filter(r => {
    const catOk = pickerCat === "ALL" || r.category === pickerCat;
    const ing = (r.ingredients || []).map(i => i.name).join(" ").toLowerCase();
    return catOk && (!q || r.name.toLowerCase().includes(q) || ing.includes(q));
  });

  if (!list.length) {
    body.innerHTML = `<div style="padding:28px 16px; text-align:center; color:var(--text-muted); font-size:14px;">No matching meals found.</div>`;
    return;
  }

  body.innerHTML = `<div class="cfa-menu-list">${list.map(r => {
    const m = perServingMacros(r);
    const isCurrent = pickerCtx.mode === "meal" && r.id === pickerCtx.selectedMealId;
    const sugCount = (r.suggestedSideIds || []).length;

    if (pickerCtx.mode === "side") {
      return `
        <button type="button" class="cfa-menu-card" onclick="choosePickerMeal('${r.id}')">
          <div class="cfa-menu-card-main">
            <div class="cfa-menu-card-title">${esc(r.name)}</div>
            <div class="cfa-menu-card-meta">
              <span class="cat-pill">${esc(r.category)}</span>
              ${renderPersonDotsBadge(r.eatenBy)}
            </div>
          </div>
          <div class="cfa-menu-card-right">
            <div class="cfa-cal-stack num">
              <strong>${m.calories} kcal</strong>
              <span>${m.protein}g P</span>
            </div>
            <span class="cfa-chevron">›</span>
          </div>
        </button>
      `;
    }

    return `
      <div class="cfa-selectable-card ${isCurrent ? "selected" : ""}">
        <button type="button" class="cfa-selectable-head" onclick="choosePickerMeal('${r.id}')">
          <div style="display:flex; align-items:center; gap:11px; min-width:0; flex:1;">
            <span class="cfa-check-circle">${isCurrent ? "✓" : ""}</span>
            <div class="cfa-menu-card-main">
              <div class="cfa-menu-card-title">${esc(r.name)}</div>
              <div class="cfa-menu-card-meta">
                <span class="cat-pill">${esc(r.category)}</span>
                ${renderPersonDotsBadge(r.eatenBy)}
                ${sugCount ? `<span>• ${sugCount} side${sugCount > 1 ? "s" : ""}</span>` : ""}
              </div>
            </div>
          </div>
          <div class="cfa-cal-stack num" style="flex-shrink:0;">
            <strong>${m.calories} kcal</strong>
            <span>${m.protein}g P</span>
          </div>
        </button>
        ${isCurrent ? renderServingBreakdownHtml("meal", r.id, pickerCtx.mealPortions) : ""}
      </div>
    `;
  }).join("")}</div>`;
};

function renderSideCard(r, isSelected, tagText = "") {
  const m = perServingMacros(r);
  const portions = isSelected ? ensureSidePortions(r.id) : null;
  return `
    <div class="cfa-selectable-card ${isSelected ? "selected" : ""}">
      <button type="button" class="cfa-selectable-head" onclick="togglePickerSide('${r.id}')">
        <div style="display:flex; align-items:center; gap:11px; min-width:0; flex:1;">
          <span class="cfa-check-circle">${isSelected ? "✓" : ""}</span>
          <div class="cfa-menu-card-main">
            <div class="cfa-menu-card-title" style="font-size:14.5px;">${esc(r.name)}</div>
            <div class="cfa-menu-card-meta">
              <span class="cat-pill">${esc(r.category)}</span>
              ${tagText ? `<span style="color:var(--cfa-accent); font-weight:700;">${esc(tagText)}</span>` : ""}
            </div>
          </div>
        </div>
        <div class="cfa-cal-stack num" style="flex-shrink:0;">
          <strong>+${m.calories} kcal</strong>
          <span>+${m.protein}g P</span>
        </div>
      </button>
      ${isSelected ? renderServingBreakdownHtml("side", r.id, portions) : ""}
    </div>
  `;
}

function renderSideStep(body, footer) {
  const mainRecipe = getHydratedRecipe(pickerCtx.selectedMealId);
  const mainMacros = perServingMacros(mainRecipe);
  const selectedIds = pickerCtx.selectedSideIds || [];
  const noSide = selectedIds.length === 0;

  const allHydrated = app.recipes.map(hydrateRecipe);
  const suggestedIds = new Set(mainRecipe?.suggestedSideIds || []);
  const suggestedSides = allHydrated.filter(r => suggestedIds.has(r.id) && r.id !== mainRecipe?.id);
  const regularSides = allHydrated.filter(r => r.category === "Side" && !suggestedIds.has(r.id) && r.id !== mainRecipe?.id);
  const otherItems = allHydrated.filter(r => r.category !== "Side" && !suggestedIds.has(r.id) && r.id !== mainRecipe?.id);

  body.innerHTML = `
    <div class="cfa-selected-banner">
      <div style="min-width:0;">
        <div style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted);">Selected Entrée</div>
        <div style="font-size:14.5px; font-weight:800; color:var(--text-primary); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(mainRecipe?.name || "Meal")}</div>
        <div class="num" style="font-size:12px; color:var(--text-muted);">${mainMacros.calories} kcal • ${mainMacros.protein}g P per serving</div>
      </div>
      <button type="button" class="cfa-change-link" onclick="pickerGoToStep(1)">Change</button>
    </div>

    <div class="cfa-section-label">Side Option</div>
    <div class="cfa-menu-list">
      <button type="button" class="cfa-side-card ${noSide ? "selected" : ""}" onclick="clearPickerSides()">
        <div style="display:flex; align-items:center; gap:11px;">
          <span class="cfa-check-circle">${noSide ? "✓" : ""}</span>
          <div>
            <div class="cfa-menu-card-title" style="font-size:14.5px;">No Side</div>
            <div class="cfa-menu-card-meta">Entrée only</div>
          </div>
        </div>
        <div class="cfa-cal-stack num"><strong>+0 kcal</strong></div>
      </button>
    </div>

    ${suggestedSides.length ? `
      <div class="cfa-section-label">Recommended Sides</div>
      <div class="cfa-menu-list">
        ${suggestedSides.map(r => renderSideCard(r, selectedIds.includes(r.id), "Recommended")).join("")}
      </div>
    ` : ""}

    ${regularSides.length ? `
      <div class="cfa-section-label">All Sides</div>
      <div class="cfa-menu-list">
        ${regularSides.map(r => renderSideCard(r, selectedIds.includes(r.id))).join("")}
      </div>
    ` : ""}

    ${!suggestedSides.length && !regularSides.length ? `
      <div style="padding:14px 4px 6px; font-size:12.5px; color:var(--text-muted);">
        No recipes with category "Side" yet. You can add one from Recipes, or pick any other item below.
      </div>
    ` : ""}

    ${otherItems.length ? `
      <div class="cfa-section-label">All Other Recipes</div>
      <div class="cfa-menu-list">
        ${otherItems.map(r => renderSideCard(r, selectedIds.includes(r.id))).join("")}
      </div>
    ` : ""}
  `;

  const combo = comboMacros(pickerCtx.selectedMealId, selectedIds);
  const sideSummary = selectedIds.length
    ? `Meal + ${selectedIds.length} side${selectedIds.length > 1 ? "s" : ""}`
    : "Entrée only";

  footer.classList.remove("hidden");
  footer.innerHTML = `
    <button type="button" class="cfa-cta-btn" onclick="pickerGoToStep(3)">
      <span>Next: Schedule</span>
      <span class="cfa-cta-pill num">${sideSummary} • ${combo.calories} kcal</span>
    </button>
  `;
}

function formatSelectedDaysSummary(days) {
  if (!days.length) return "No days selected";
  if (days.length === 1) return formatHumanDate(days[0]);
  let consecutive = true;
  for (let i = 1; i < days.length; i++) {
    if (addDaysIso(days[i - 1], 1) !== days[i]) { consecutive = false; break; }
  }
  if (consecutive) {
    return `${formatHumanDate(days[0])} – ${formatHumanDate(days[days.length - 1])} (${days.length}d)`;
  }
  return `${days.length} days selected`;
}

function renderQuantityStep(body, footer) {
  const mainRecipe = getHydratedRecipe(pickerCtx.selectedMealId);
  const sideRecipes = (pickerCtx.selectedSideIds || []).map(getHydratedRecipe).filter(Boolean);
  const combo = comboMacros(pickerCtx.selectedMealId, pickerCtx.selectedSideIds);

  const dayWindow = pickerCtx.dayWindow || [];
  const totalWindowDays = dayWindow.length;
  const dayCount = pickerCtx.selectedDays.length;
  const peopleCount = pickerCtx.selectedPeople.length;
  const totalMeals = dayCount * peopleCount;
  const p1Selected = pickerCtx.selectedPeople.includes("p1");
  const p2Selected = pickerCtx.selectedPeople.includes("p2");

  const peopleLabel = peopleCount === 2
    ? `${displayPersonName("p1")} & ${displayPersonName("p2")} • Auto-sized`
    : `${displayPersonName(pickerCtx.selectedPeople[0])} only`;

  // Group dayWindow into 7-day weeks
  const weeks = [];
  for (let i = 0; i < dayWindow.length; i += 7) {
    weeks.push(dayWindow.slice(i, i + 7));
  }

  const allSelected = totalWindowDays > 0 && dayCount === totalWindowDays;
  const weekdaysInWindow = dayWindow.filter(d => getDowIndex(d) < 5);
  const weekdaysSelected = weekdaysInWindow.length > 0 &&
    dayCount === weekdaysInWindow.length &&
    weekdaysInWindow.every(d => pickerCtx.selectedDays.includes(d));
  const singleSelected = dayCount === 1 && pickerCtx.selectedDays[0] === pickerCtx.iso;

  body.innerHTML = `
    <div class="cfa-selected-banner">
      <div style="min-width:0;">
        <div style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted);">Your Meal</div>
        <div style="font-size:14.5px; font-weight:800; color:var(--text-primary);">${esc(mainRecipe?.name || "Meal")}</div>
        <div style="font-size:12px; color:var(--text-secondary); margin-top:2px;">
          ${sideRecipes.length ? `Side${sideRecipes.length > 1 ? "s" : ""}: ${sideRecipes.map(s => esc(s.name)).join(", ")}` : "No side selected"}
        </div>
        <div class="num" style="font-size:12px; color:var(--text-muted); margin-top:2px;">${combo.calories} kcal • ${combo.protein}g P per serving</div>
      </div>
      <button type="button" class="cfa-change-link" onclick="pickerGoToStep(2)">Edit</button>
    </div>

    <!-- Meal Time Selector -->
    <div class="cfa-qty-card" style="gap:9px;">
      <div class="cfa-qty-title">Meal Time</div>
      <div class="ios-segmented">
        ${MEAL_SLOTS.map(s => `
          <button type="button" class="ios-seg-btn ${pickerCtx.slot === s ? "active" : ""}" onclick="setPickerSlot('${s}')">${s === "Breakfast" ? "Brkfst" : s}</button>
        `).join("")}
      </div>
    </div>

    <!-- Session Day Selector -->
    <div class="cfa-qty-card">
      <div class="cfa-qty-header">
        <div>
          <div class="cfa-qty-title">Select Days</div>
          <div class="cfa-qty-sub num">${esc(formatSelectedDaysSummary(pickerCtx.selectedDays))}</div>
        </div>
        <div class="cfa-stepper num">
          <button type="button" class="cfa-stepper-btn" ${dayCount <= 1 ? "disabled" : ""} onclick="stepPickerDays(-1)" aria-label="Decrease days">−</button>
          <span class="cfa-stepper-val">${dayCount}</span>
          <button type="button" class="cfa-stepper-btn" ${dayCount >= totalWindowDays ? "disabled" : ""} onclick="stepPickerDays(1)" aria-label="Increase days">+</button>
        </div>
      </div>

      <div class="cfa-quick-presets">
        <button type="button" class="cfa-preset-chip ${singleSelected ? "active" : ""}" onclick="applyPickerDayPreset('single')">Just ${formatHumanDate(pickerCtx.iso)}</button>
        <button type="button" class="cfa-preset-chip ${weekdaysSelected ? "active" : ""}" onclick="applyPickerDayPreset('weekdays')">Weekdays</button>
        <button type="button" class="cfa-preset-chip ${allSelected ? "active" : ""}" onclick="applyPickerDayPreset('all')">All ${totalWindowDays} Days</button>
      </div>

      ${weeks.map((wkDays, wkIdx) => {
        const allWkOn = wkDays.every(d => pickerCtx.selectedDays.includes(d));
        const wkRange = `${formatHumanDate(wkDays[0])} – ${formatHumanDate(wkDays[wkDays.length - 1])}`;
        return `
          <div class="cfa-week-block">
            ${weeks.length > 1 ? `
              <div class="cfa-week-block-head">
                <span class="cfa-week-block-label num">Week ${wkIdx + 1} • ${wkRange}</span>
                <button type="button" class="cfa-week-toggle-btn" onclick="togglePickerWeek(${wkIdx})">${allWkOn ? "Clear Wk" : "All Wk"}</button>
              </div>
            ` : ""}
            <div class="cfa-day-pills">
              ${wkDays.map(dIso => {
                const isOn = pickerCtx.selectedDays.includes(dIso);
                const isPrimary = dIso === pickerCtx.iso;
                const dow = DAY_NAMES[getDowIndex(dIso)].slice(0, 3);
                const dom = parseIsoDate(dIso).getDate();
                const hasExisting = slotHasMealOnDay(dIso, pickerCtx.slot, pickerCtx.selectedPeople);
                return `
                  <button type="button" class="cfa-day-pill ${isOn ? "active" : ""} ${isPrimary ? "primary-day" : ""}" onclick="togglePickerDay('${dIso}')">
                    <span class="dow">${dow}</span>
                    <span class="dom num">${dom}</span>
                    <span class="day-has-dot" style="visibility:${hasExisting ? "visible" : "hidden"};"></span>
                  </button>
                `;
              }).join("")}
            </div>
          </div>
        `;
      }).join("")}
    </div>

    <!-- People Selector -->
    <div class="cfa-qty-card">
      <div class="cfa-qty-header">
        <div>
          <div class="cfa-qty-title">Who's Eating?</div>
          <div class="cfa-qty-sub">${esc(peopleLabel)}</div>
        </div>
        <div class="cfa-stepper num">
          <button type="button" class="cfa-stepper-btn" ${peopleCount <= 1 ? "disabled" : ""} onclick="stepPickerPeople(-1)" aria-label="Decrease people">−</button>
          <span class="cfa-stepper-val">${peopleCount}</span>
          <button type="button" class="cfa-stepper-btn" ${peopleCount >= 2 ? "disabled" : ""} onclick="stepPickerPeople(1)" aria-label="Increase people">+</button>
        </div>
      </div>

      <div class="cfa-person-grid">
        ${["p1", "p2"].map(pk => {
          const isOn = pk === "p1" ? p1Selected : p2Selected;
          const goal = Number(app.people?.[pk]?.calories) || 0;
          return `
            <button type="button" class="cfa-person-card ${pk} ${isOn ? "selected" : ""}" onclick="togglePickerPerson('${pk}')">
              <div style="min-width:0;">
                <div style="display:flex; align-items:center; gap:6px; font-size:13.5px; font-weight:700; color:var(--text-primary);">
                  <span class="p-dot ${pk}"></span>
                  <span style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(displayPersonName(pk))}</span>
                </div>
                <div class="num" style="font-size:11.5px; color:var(--text-muted); margin-top:2px;">${goal ? `${goal.toLocaleString()} kcal/day` : "No goal set"}</div>
              </div>
              <span class="cfa-check-circle">${isOn ? "✓" : ""}</span>
            </button>
          `;
        }).join("")}
      </div>
    </div>
  `;

  footer.classList.remove("hidden");
  footer.innerHTML = `
    <button type="button" class="cfa-cta-btn" onclick="confirmPickerMealBuilder()">
      <span>Add to Session</span>
      <span class="cfa-cta-pill num">${dayCount}d × ${peopleCount}p • ${totalMeals} meal${totalMeals > 1 ? "s" : ""}</span>
    </button>
  `;
}

window.choosePickerMeal = function(rid) {
  if (!pickerCtx) return;

  if (pickerCtx.mode === "side") {
    const { iso, slot, pk, idx } = pickerCtx;
    attachSideToSlot(iso, slot, pk, idx, rid);
    closeMealPicker();
    return;
  }

  document.getElementById("picker-search")?.blur();

  const r = getHydratedRecipe(rid);

  if (pickerCtx.selectedMealId !== rid) {
    pickerCtx.selectedMealId = rid;
    pickerCtx.selectedSideIds = [];
    pickerCtx.mealPortions = defaultMealPortions(rid);
    pickerCtx.sidePortions = {};
    pickerCtx.portionsCustomized = false;
  }

  // Smart default for people based on recipe's eatenBy
  if (!pickerCtx.peopleCustomized) {
    if (r?.eatenBy === "p1") pickerCtx.selectedPeople = ["p1"];
    else if (r?.eatenBy === "p2") pickerCtx.selectedPeople = ["p2"];
    else pickerCtx.selectedPeople = ["p1", "p2"];
  }

  // Smart default for meal time when opened from Quick Add:
  // Use the recipe's category (Breakfast/Lunch/Dinner/Snack), falling back to "Meal"
  // if that main meal slot is already filled on the target day.
  if (pickerCtx.quickAdd && !pickerCtx.slotCustomized && r) {
    let defaultSlot = MEAL_SLOTS.includes(r.category) ? r.category : "Meal";
    if (!isMultiSlot(defaultSlot) && slotHasMealOnDay(pickerCtx.iso, defaultSlot, pickerCtx.selectedPeople)) {
      defaultSlot = "Meal";
    }
    pickerCtx.slot = defaultSlot;
  }

  renderPickerView();
};

window.stepPickerItemPortion = function(e, type, rid, pk, delta) {
  if (e) e.stopPropagation();
  if (!pickerCtx) return;
  pickerCtx.portionsCustomized = true;

  if (type === "meal") {
    if (!pickerCtx.mealPortions) pickerCtx.mealPortions = { p1: 1, p2: 1 };
    const cur = Number(pickerCtx.mealPortions[pk]) || 1;
    pickerCtx.mealPortions[pk] = Math.max(0.25, Math.min(20, Math.round((cur + delta) * 4) / 4));
  } else {
    const sp = ensureSidePortions(rid);
    const cur = Number(sp[pk]) || 1;
    sp[pk] = Math.max(0.25, Math.min(20, Math.round((cur + delta) * 4) / 4));
  }
  renderPickerView();
};

window.togglePickerSide = function(sid) {
  if (!pickerCtx) return;
  const idx = pickerCtx.selectedSideIds.indexOf(sid);
  if (idx >= 0) {
    pickerCtx.selectedSideIds.splice(idx, 1);
  } else {
    pickerCtx.selectedSideIds.push(sid);
    ensureSidePortions(sid);
  }
  renderPickerView();
};

window.clearPickerSides = function() {
  if (!pickerCtx) return;
  pickerCtx.selectedSideIds = [];
  renderPickerView();
};

window.toggleShowAllSides = function() {
  if (!pickerCtx) return;
  pickerCtx.showAllAsSides = !pickerCtx.showAllAsSides;
  renderPickerView();
};

window.stepPickerDays = function(delta) {
  if (!pickerCtx) return;
  const win = pickerCtx.dayWindow || [];
  if (!win.length) return;
  const startIdx = Math.max(0, win.indexOf(pickerCtx.iso));
  const nextCount = Math.max(1, Math.min(win.length, pickerCtx.selectedDays.length + delta));
  const picked = [];
  for (let i = 0; i < nextCount; i++) {
    picked.push(win[(startIdx + i) % win.length]);
  }
  pickerCtx.selectedDays = Array.from(new Set(picked)).sort();
  renderPickerView();
};

window.applyPickerDayPreset = function(preset) {
  if (!pickerCtx) return;
  const win = pickerCtx.dayWindow || [];
  if (!win.length) return;
  if (preset === "all") {
    pickerCtx.selectedDays = [...win];
  } else if (preset === "weekdays") {
    const wkdays = win.filter(d => getDowIndex(d) < 5);
    pickerCtx.selectedDays = wkdays.length ? wkdays : [pickerCtx.iso];
  } else {
    pickerCtx.selectedDays = [pickerCtx.iso];
  }
  renderPickerView();
};

window.togglePickerWeek = function(wkIdx) {
  if (!pickerCtx) return;
  const win = pickerCtx.dayWindow || [];
  const wkDays = win.slice(wkIdx * 7, wkIdx * 7 + 7);
  if (!wkDays.length) return;
  const allOn = wkDays.every(d => pickerCtx.selectedDays.includes(d));
  if (allOn) {
    const remaining = pickerCtx.selectedDays.filter(d => !wkDays.includes(d));
    pickerCtx.selectedDays = remaining.length ? remaining : [pickerCtx.iso];
  } else {
    pickerCtx.selectedDays = Array.from(new Set([...pickerCtx.selectedDays, ...wkDays])).sort();
  }
  renderPickerView();
};

window.togglePickerDay = function(dIso) {
  if (!pickerCtx) return;
  const idx = pickerCtx.selectedDays.indexOf(dIso);
  if (idx >= 0) {
    if (pickerCtx.selectedDays.length <= 1) return;
    pickerCtx.selectedDays.splice(idx, 1);
  } else {
    pickerCtx.selectedDays.push(dIso);
    pickerCtx.selectedDays.sort();
  }
  renderPickerView();
};

window.stepPickerPeople = function(delta) {
  if (!pickerCtx) return;
  pickerCtx.peopleCustomized = true;
  const nextCount = Math.max(1, Math.min(2, pickerCtx.selectedPeople.length + delta));
  pickerCtx.selectedPeople = nextCount === 2 ? ["p1", "p2"] : [pickerCtx.pk];
  renderPickerView();
};

window.togglePickerPerson = function(personKey) {
  if (!pickerCtx) return;
  pickerCtx.peopleCustomized = true;
  const idx = pickerCtx.selectedPeople.indexOf(personKey);
  if (idx >= 0) {
    if (pickerCtx.selectedPeople.length <= 1) return;
    pickerCtx.selectedPeople.splice(idx, 1);
  } else {
    pickerCtx.selectedPeople.push(personKey);
    pickerCtx.selectedPeople.sort();
  }
  renderPickerView();
};

function applyMealAssignment(targetDays, slot, primaryIso, primaryPk, primaryIdx, rid, sideIds, peopleToAssign, overwriteConflicts, isQuickAdd = false, mealPortions = null, sidePortions = null, portionsCustomized = false) {
  targetDays.forEach(dIso => {
    if (!app.days[dIso]) app.days[dIso] = emptyDayRecord();

    peopleToAssign.forEach(pk => {
      const isPrimaryTarget = !isQuickAdd && pk === primaryPk && dIso === primaryIso;
      const chosenPort = Number(mealPortions?.[pk]) || ((!isPrimaryTarget) ? suggestedPortionsForPerson(rid, pk) : 1);

      if (isMultiSlot(slot)) {
        const arr = [...getPersonSlotList(app.days[dIso][slot], pk, slot)];
        const targetIdx = isPrimaryTarget ? primaryIdx : arr.findIndex(x => !x?.recipeId);
        const useIdx = targetIdx >= 0 ? targetIdx : arr.length;
        const existingEntry = arr[useIdx];
        const existingSidesMap = new Map((existingEntry?.sides || []).map(s => [s.recipeId, s.portions]));
        const nextSides = (sideIds || []).map(sid => ({
          recipeId: sid,
          portions: Number(sidePortions?.[sid]?.[pk]) || existingSidesMap.get(sid) || 1
        }));
        arr[useIdx] = {
          recipeId: rid,
          portions: portionsCustomized
            ? chosenPort
            : ((isPrimaryTarget && existingEntry?.recipeId === rid && existingEntry?.portions) ? existingEntry.portions : chosenPort),
          sides: nextSides
        };
        app.days[dIso][slot][pk] = arr;
      } else {
        const existing = app.days[dIso][slot][pk];
        if (!isPrimaryTarget && existing?.recipeId && existing.recipeId !== rid && !overwriteConflicts) {
          return;
        }
        const existingSidesMap = new Map((existing?.sides || []).map(s => [s.recipeId, s.portions]));
        const nextSides = (sideIds || []).map(sid => ({
          recipeId: sid,
          portions: Number(sidePortions?.[sid]?.[pk]) || existingSidesMap.get(sid) || 1
        }));
        app.days[dIso][slot][pk] = {
          recipeId: rid,
          portions: portionsCustomized
            ? chosenPort
            : ((isPrimaryTarget && existing?.recipeId === rid && existing?.portions) ? existing.portions : chosenPort),
          sides: nextSides
        };
      }
    });
  });

  if (app.autoFit && !portionsCustomized) {
    balancePortionsForDates(getActiveSessionDates());
  }
}

window.confirmPickerMealBuilder = function() {
  if (!pickerCtx || !pickerCtx.selectedMealId) return;

  const { iso, slot, pk, idx, quickAdd, selectedMealId, selectedSideIds, selectedDays, selectedPeople, mealPortions, sidePortions, portionsCustomized } = pickerCtx;
  const targetDays = [...selectedDays];
  const peopleToAssign = [...selectedPeople];
  const sideIds = [...selectedSideIds];
  const mealPortionsCopy = mealPortions ? { ...mealPortions } : null;
  const sidePortionsCopy = sidePortions ? JSON.parse(JSON.stringify(sidePortions)) : null;

  const conflicts = [];
  if (!isMultiSlot(slot)) {
    targetDays.forEach(dIso => {
      peopleToAssign.forEach(personKey => {
        const isPrimaryTarget = !quickAdd && personKey === pk && dIso === iso;
        const existing = app.days?.[dIso]?.[slot]?.[personKey];
        if (!isPrimaryTarget && existing?.recipeId && existing.recipeId !== selectedMealId) {
          conflicts.push(`${displayPersonName(personKey)} (${formatHumanDate(dIso)})`);
        }
      });
    });
  }

  const totalMeals = targetDays.length * peopleToAssign.length;
  const sideNote = sideIds.length ? ` + ${sideIds.length} side${sideIds.length > 1 ? "s" : ""}` : "";
  const successMsg = `Added ${totalMeals} meal${totalMeals > 1 ? "s" : ""}${sideNote}`;

  if (conflicts.length > 0) {
    const preview = conflicts.slice(0, 4).join(", ") + (conflicts.length > 4 ? ` +${conflicts.length - 4} more` : "");
    closeMealPicker();
    confirmAction(
      `Replace Existing ${slot}?`,
      `Existing ${slot.toLowerCase()} meals found for ${preview}. Replace them with this meal?`,
      () => {
        applyMealAssignment(targetDays, slot, iso, pk, idx, selectedMealId, sideIds, peopleToAssign, true, quickAdd, mealPortionsCopy, sidePortionsCopy, portionsCustomized);
        persist();
        renderPlanner();
        toast(successMsg);
      }
    );
    return;
  }

  applyMealAssignment(targetDays, slot, iso, pk, idx, selectedMealId, sideIds, peopleToAssign, true, quickAdd, mealPortionsCopy, sidePortionsCopy, portionsCustomized);
  closeMealPicker();
  persist();
  renderPlanner();
  toast(successMsg);
};

window.clearPickerSlot = function() {
  if (!pickerCtx) return;
  if (pickerCtx.mode === "side") {
    closeMealPicker();
    return;
  }
  clearSlotMeal(pickerCtx.iso, pickerCtx.slot, pickerCtx.pk, pickerCtx.idx);
  closeMealPicker();
};

window.addSnackItem = function(iso, pk) {
  if (!app.days[iso]) app.days[iso] = emptyDayRecord();
  const arr = [...getPersonSlotList(app.days[iso].Snack, pk, "Snack"), null];
  app.days[iso].Snack[pk] = arr;
  persist();
  renderPlanner();
  openMealPicker(iso, "Snack", pk, arr.length - 1);
};

window.clearSlotMeal = function(iso, slot, pk, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;

  if (isMultiSlot(slot)) {
    const arr = [...getPersonSlotList(rec, pk, slot)];
    if (arr.length > 1) arr.splice(idx, 1); else arr[0] = null;
    rec[pk] = arr.length ? arr : [null];
  } else {
    rec[pk] = null;
  }
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.stepSlotPortions = function(iso, slot, pk, delta, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  const entry = isMultiSlot(slot) ? getPersonSlotList(rec, pk, slot)[idx] : rec[pk];
  if (!entry?.recipeId) return;
  entry.portions = Math.max(0.25, Math.min(20, Math.round(((Number(entry.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.inlineSetPortions = function(iso, slot, pk, val, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  const p = (Number(val) > 0) ? Number(val) : 1;
  if (isMultiSlot(slot)) { const arr = getPersonSlotList(rec, pk, slot); if (arr[idx]?.recipeId) arr[idx].portions = p; }
  else if (rec[pk]?.recipeId) rec[pk].portions = p;
  persist();
  renderPlanner();
};

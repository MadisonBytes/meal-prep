import { DAY_NAMES, RECIPE_CATEGORIES, SLOT_CALORIE_WEIGHTS } from "./config.js";
import { confirmAction, esc, openSheet, renderPersonDotsBadge, toast } from "./utils.js";
import { addDaysIso, formatHumanDate, getDowIndex, getMondayIso, getWeekDates, parseIsoDate } from "./dates.js";
import { emptyDayRecord, getPersonSlotList, hydrateRecipe } from "./models.js";
import { app, persist } from "./state.js";
import { balancePortionsForDates, balanceWeekForIso, dayTotals, displayPersonName, renderPlanner, snapPortions } from "./calendar.js";

/* =====================================================================
   CHICK-FIL-A STYLE 3-STEP MEAL BUILDER (MEAL -> SIDE -> DAYS & PEOPLE)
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

window.openMealPicker = function(iso, slot, pk, idx = 0) {
  const existing = getPersonSlotList(app.days?.[iso]?.[slot], pk, slot)[idx];
  const dayWindow = Array.from({ length: 7 }, (_, i) => addDaysIso(iso, i));

  pickerCtx = {
    mode: "meal",
    step: 1,
    iso,
    slot,
    pk,
    idx,
    existingRecipeId: existing?.recipeId || null,
    selectedMealId: existing?.recipeId || null,
    selectedSideIds: Array.isArray(existing?.sides) ? existing.sides.map(s => s.recipeId).filter(Boolean) : [],
    showAllAsSides: false,
    dayWindow,
    selectedDays: [iso],
    selectedPeople: ["p1", "p2"],
    peopleCustomized: false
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
    step: 1,
    iso,
    slot,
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
  const { mode, step, iso, slot, pk, existingRecipeId, selectedMealId } = pickerCtx;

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

  const goal = Number(app.people?.[pk]?.calories) || 0;
  const used = Math.round(dayTotals(iso)[pk].calories);
  const rem = goal - used;
  const stepTitles = { 1: `Pick ${slot}`, 2: "Choose a Side", 3: "Days & People" };

  titleEl.textContent = stepTitles[step] || `Build ${slot}`;
  subEl.textContent = `${formatHumanDate(iso)} • ${displayPersonName(pk)}${goal ? ` • ${rem >= 0 ? rem + " kcal left" : Math.abs(rem) + " kcal over"}` : ""}`;

  backBtn?.classList.toggle("hidden", step === 1);
  clearBtn?.classList.toggle("hidden", !existingRecipeId);
  stepperBar?.classList.remove("hidden");
  searchWrap?.classList.toggle("hidden", step !== 1);

  if (stepperBar) {
    const steps = [
      { n: 1, label: "Meal" },
      { n: 2, label: "Side" },
      { n: 3, label: "Quantity" }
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

  if (pickerCtx.mode === "side" || pickerCtx.step === 1) {
    footer.classList.add("hidden");
    footer.innerHTML = "";
    renderMealPickerList();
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
    return `
      <button type="button" class="cfa-menu-card ${isCurrent ? "selected" : ""}" onclick="choosePickerMeal('${r.id}')">
        <div class="cfa-menu-card-main">
          <div class="cfa-menu-card-title">${esc(r.name)}</div>
          <div class="cfa-menu-card-meta">
            <span class="cat-pill">${esc(r.category)}</span>
            ${renderPersonDotsBadge(r.eatenBy)}
            ${isCurrent ? `<span style="color:var(--cfa-red); font-weight:700;">Current</span>` : ""}
            ${pickerCtx.mode === "meal" && sugCount ? `<span>• ${sugCount} suggested side${sugCount > 1 ? "s" : ""}</span>` : ""}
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
  }).join("")}</div>`;
};

function renderSideCard(r, isSelected, tagText = "") {
  const m = perServingMacros(r);
  return `
    <button type="button" class="cfa-side-card ${isSelected ? "selected" : ""}" onclick="togglePickerSide('${r.id}')">
      <div style="display:flex; align-items:center; gap:11px; min-width:0;">
        <span class="cfa-check-circle">${isSelected ? "✓" : ""}</span>
        <div class="cfa-menu-card-main">
          <div class="cfa-menu-card-title" style="font-size:14.5px;">${esc(r.name)}</div>
          <div class="cfa-menu-card-meta">
            <span class="cat-pill">${esc(r.category)}</span>
            ${tagText ? `<span style="color:var(--cfa-red); font-weight:700;">${esc(tagText)}</span>` : ""}
          </div>
        </div>
      </div>
      <div class="cfa-cal-stack num" style="flex-shrink:0;">
        <strong>+${m.calories} kcal</strong>
        <span>+${m.protein}g P</span>
      </div>
    </button>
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
      <div style="margin-top:12px;">
        <button type="button" class="btn btn-sm" style="width:100%;" onclick="toggleShowAllSides()">
          ${pickerCtx.showAllAsSides ? "Hide Other Recipes" : `Browse Other Recipes as Sides (${otherItems.length})`}
        </button>
        ${pickerCtx.showAllAsSides ? `
          <div class="cfa-menu-list" style="margin-top:8px;">
            ${otherItems.map(r => renderSideCard(r, selectedIds.includes(r.id))).join("")}
          </div>
        ` : ""}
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
      <span>Next: Days &amp; People</span>
      <span class="cfa-cta-pill num">${sideSummary} • ${combo.calories} kcal</span>
    </button>
  `;
}

function formatSelectedDaysSummary(days) {
  if (!days.length) return "";
  if (days.length === 1) return formatHumanDate(days[0]);
  // Check if consecutive
  let consecutive = true;
  for (let i = 1; i < days.length; i++) {
    if (addDaysIso(days[i - 1], 1) !== days[i]) { consecutive = false; break; }
  }
  if (consecutive) {
    return `${formatHumanDate(days[0])} – ${formatHumanDate(days[days.length - 1])}`;
  }
  return days.map(d => DAY_NAMES[getDowIndex(d)].slice(0, 3)).join(", ");
}

function renderQuantityStep(body, footer) {
  const mainRecipe = getHydratedRecipe(pickerCtx.selectedMealId);
  const sideRecipes = (pickerCtx.selectedSideIds || []).map(getHydratedRecipe).filter(Boolean);
  const combo = comboMacros(pickerCtx.selectedMealId, pickerCtx.selectedSideIds);

  const dayCount = pickerCtx.selectedDays.length;
  const peopleCount = pickerCtx.selectedPeople.length;
  const totalMeals = dayCount * peopleCount;
  const p1Selected = pickerCtx.selectedPeople.includes("p1");
  const p2Selected = pickerCtx.selectedPeople.includes("p2");

  const peopleLabel = peopleCount === 2
    ? `${displayPersonName("p1")} & ${displayPersonName("p2")} • Auto-sized`
    : `${displayPersonName(pickerCtx.selectedPeople[0])} only`;

  body.innerHTML = `
    <div class="cfa-selected-banner">
      <div style="min-width:0;">
        <div style="font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:0.04em; color:var(--text-muted);">Your Meal Combo</div>
        <div style="font-size:14.5px; font-weight:800; color:var(--text-primary);">${esc(mainRecipe?.name || "Meal")}</div>
        <div style="font-size:12px; color:var(--text-secondary); margin-top:2px;">
          ${sideRecipes.length ? `Side${sideRecipes.length > 1 ? "s" : ""}: ${sideRecipes.map(s => esc(s.name)).join(", ")}` : "No side selected"}
        </div>
        <div class="num" style="font-size:12px; color:var(--text-muted); margin-top:2px;">${combo.calories} kcal • ${combo.protein}g P per serving</div>
      </div>
      <button type="button" class="cfa-change-link" onclick="pickerGoToStep(2)">Edit</button>
    </div>

    <!-- Quantity 1: Number of Days -->
    <div class="cfa-qty-card">
      <div class="cfa-qty-header">
        <div>
          <div class="cfa-qty-title">Number of Days</div>
          <div class="cfa-qty-sub num">${esc(formatSelectedDaysSummary(pickerCtx.selectedDays))}</div>
        </div>
        <div class="cfa-stepper num">
          <button type="button" class="cfa-stepper-btn" ${dayCount <= 1 ? "disabled" : ""} onclick="stepPickerDays(-1)" aria-label="Decrease days">−</button>
          <span class="cfa-stepper-val">${dayCount}</span>
          <button type="button" class="cfa-stepper-btn" ${dayCount >= 7 ? "disabled" : ""} onclick="stepPickerDays(1)" aria-label="Increase days">+</button>
        </div>
      </div>

      <div class="cfa-day-pills">
        ${pickerCtx.dayWindow.map((dIso, i) => {
          const isOn = pickerCtx.selectedDays.includes(dIso);
          const isPrimary = dIso === pickerCtx.iso;
          const dow = DAY_NAMES[getDowIndex(dIso)].slice(0, 3);
          const dom = parseIsoDate(dIso).getDate();
          return `
            <button type="button" class="cfa-day-pill ${isOn ? "active" : ""} ${isPrimary ? "primary-day" : ""}" onclick="togglePickerDay('${dIso}')">
              <span class="dow">${dow}</span>
              <span class="dom num">${dom}</span>
            </button>
          `;
        }).join("")}
      </div>
    </div>

    <!-- Quantity 2: Number of People -->
    <div class="cfa-qty-card">
      <div class="cfa-qty-header">
        <div>
          <div class="cfa-qty-title">Number of People</div>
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
      <span>Add to Calendar</span>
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

  // If switching to a different meal, reset sides; if keeping same meal, keep existing sides
  if (pickerCtx.selectedMealId !== rid) {
    pickerCtx.selectedMealId = rid;
    pickerCtx.selectedSideIds = [];
  }

  // Smart default for people based on recipe's eatenBy (unless user already customized)
  if (!pickerCtx.peopleCustomized) {
    const r = getHydratedRecipe(rid);
    if (r?.eatenBy === "p1") pickerCtx.selectedPeople = ["p1"];
    else if (r?.eatenBy === "p2") pickerCtx.selectedPeople = ["p2"];
    else pickerCtx.selectedPeople = ["p1", "p2"];
  }

  pickerCtx.step = 2;
  renderPickerView();
};

window.togglePickerSide = function(sid) {
  if (!pickerCtx) return;
  const idx = pickerCtx.selectedSideIds.indexOf(sid);
  if (idx >= 0) pickerCtx.selectedSideIds.splice(idx, 1);
  else pickerCtx.selectedSideIds.push(sid);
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
  const nextCount = Math.max(1, Math.min(7, pickerCtx.selectedDays.length + delta));
  pickerCtx.selectedDays = pickerCtx.dayWindow.slice(0, nextCount);
  renderPickerView();
};

window.togglePickerDay = function(dIso) {
  if (!pickerCtx) return;
  const idx = pickerCtx.selectedDays.indexOf(dIso);
  if (idx >= 0) {
    if (pickerCtx.selectedDays.length <= 1) return; // Always keep at least 1 day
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
    if (pickerCtx.selectedPeople.length <= 1) return; // Always keep at least 1 person
    pickerCtx.selectedPeople.splice(idx, 1);
  } else {
    pickerCtx.selectedPeople.push(personKey);
    pickerCtx.selectedPeople.sort();
  }
  renderPickerView();
};

function applyMealAssignment(targetDays, slot, primaryIso, primaryPk, primaryIdx, rid, sideIds, peopleToAssign, overwriteConflicts) {
  targetDays.forEach(dIso => {
    if (!app.days[dIso]) app.days[dIso] = emptyDayRecord();
    if (!app.days[dIso]._cleared) app.days[dIso]._cleared = {};

    peopleToAssign.forEach(pk => {
      const isPrimaryTarget = pk === primaryPk && dIso === primaryIso;
      const defaultPort = (!isPrimaryTarget) ? suggestedPortionsForPerson(rid, pk) : 1;

      if (slot === "Snack") {
        const arr = [...getPersonSlotList(app.days[dIso][slot], pk, "Snack")];
        const targetIdx = isPrimaryTarget ? primaryIdx : arr.findIndex(x => !x?.recipeId);
        const useIdx = targetIdx >= 0 ? targetIdx : arr.length;
        const existingEntry = arr[useIdx];
        const existingSidesMap = new Map((existingEntry?.sides || []).map(s => [s.recipeId, s.portions]));
        const nextSides = (sideIds || []).map(sid => ({
          recipeId: sid,
          portions: existingSidesMap.get(sid) || 1
        }));
        arr[useIdx] = {
          recipeId: rid,
          portions: (isPrimaryTarget && existingEntry?.recipeId === rid && existingEntry?.portions) ? existingEntry.portions : defaultPort,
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
          portions: existingSidesMap.get(sid) || 1
        }));
        delete app.days[dIso]._cleared[`${pk}:${slot}`];
        app.days[dIso][slot][pk] = {
          recipeId: rid,
          portions: (isPrimaryTarget && existing?.recipeId === rid && existing?.portions) ? existing.portions : defaultPort,
          sides: nextSides
        };
      }
    });
  });

  if (app.autoFit) {
    const affectedWeeks = new Set(targetDays.map(dIso => getMondayIso(dIso)));
    affectedWeeks.forEach(mon => balancePortionsForDates(getWeekDates(mon)));
  }
}

window.confirmPickerMealBuilder = function() {
  if (!pickerCtx || !pickerCtx.selectedMealId) return;

  const { iso, slot, pk, idx, selectedMealId, selectedSideIds, selectedDays, selectedPeople } = pickerCtx;
  const targetDays = [...selectedDays];
  const peopleToAssign = [...selectedPeople];
  const sideIds = [...selectedSideIds];

  // Check if any non-primary target slot already has a different meal
  const conflicts = [];
  if (slot !== "Snack") {
    targetDays.forEach(dIso => {
      peopleToAssign.forEach(personKey => {
        const isPrimaryTarget = personKey === pk && dIso === iso;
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
        applyMealAssignment(targetDays, slot, iso, pk, idx, selectedMealId, sideIds, peopleToAssign, true);
        persist();
        renderPlanner();
        toast(successMsg);
      }
    );
    return;
  }

  applyMealAssignment(targetDays, slot, iso, pk, idx, selectedMealId, sideIds, peopleToAssign, true);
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
  if (!app.days[iso]._cleared) app.days[iso]._cleared = {};

  if (slot === "Snack") {
    const arr = [...getPersonSlotList(rec, pk, "Snack")];
    const removed = arr[idx];
    if (removed?.pinnedId) {
      app.days[iso]._cleared[`${pk}:Snack:${removed.pinnedId}`] = true;
    }
    if (arr.length > 1) arr.splice(idx, 1); else arr[0] = null;
    rec[pk] = arr.length ? arr : [null];
  } else {
    app.days[iso]._cleared[`${pk}:${slot}`] = true;
    rec[pk] = null;
  }
  if (app.autoFit) balanceWeekForIso(iso);
  persist();
  renderPlanner();
};

window.stepSlotPortions = function(iso, slot, pk, delta, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  const entry = slot === "Snack" ? getPersonSlotList(rec, pk, "Snack")[idx] : rec[pk];
  if (!entry?.recipeId) return;
  entry.portions = Math.max(0.25, Math.min(20, Math.round(((Number(entry.portions) || 1) + delta) * 4) / 4));
  persist();
  renderPlanner();
};

window.inlineSetPortions = function(iso, slot, pk, val, idx = 0) {
  const rec = app.days?.[iso]?.[slot];
  if (!rec) return;
  const p = (Number(val) > 0) ? Number(val) : 1;
  if (slot === "Snack") { const arr = getPersonSlotList(rec, pk, "Snack"); if (arr[idx]?.recipeId) arr[idx].portions = p; }
  else if (rec[pk]?.recipeId) rec[pk].portions = p;
  persist();
  renderPlanner();
};

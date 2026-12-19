import { DAY_NAMES, MEAL_SLOTS } from "./config.js";
import { esc, toast } from "./utils.js";
import { getWeekDates } from "./dates.js";
import { hydrateRecipe, normalizeWeeklyTemplate } from "./models.js";
import { app, applyPinnedTemplatesForDates, persist } from "./state.js";
import { displayPersonName, fitDayForPerson } from "./calendar.js";

/* =====================================================================
   PROFILE, WEEKLY TEMPLATE & TARGETS
   ===================================================================== */
export function renderProfiles() {
  const wrap = document.getElementById("profiles-grid");
  if (!wrap) return;
  const nonSideRecipes = app.recipes.map(hydrateRecipe).filter(r => r.category !== "Side");

  wrap.innerHTML = ["p1", "p2"].map(k => {
    const p = app.people[k] || {};
    const tpl = normalizeWeeklyTemplate(p.template);
    const cal = Math.max(0, Number(p.calories) || 0);
    const pro = Math.max(0, Number(p.protein) || 0);
    const carb = Math.max(0, Number(p.carbs) || 0);
    const fat = Math.max(0, Number(p.fat) || 0);

    const dayRowsHtml = DAY_NAMES.map((dayName, dIdx) => {
      const dRule = tpl.days[dIdx];
      return `
        <div class="template-day-row">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <strong style="font-size:13px;">${dayName}</strong>
            <div style="display:flex; align-items:center; gap:6px; font-size:12px;" class="num">
              <span style="color:var(--text-muted); font-weight:600;">Snacks:</span>
              <div class="ios-stepper" style="height:28px;">
                <button type="button" style="width:24px; height:28px; font-size:14px;" onclick="stepTemplateSnacks('${k}', ${dIdx}, -1)">−</button>
                <input type="number" style="width:36px; height:28px; font-size:13px;" value="${dRule.snacks}" readonly />
                <button type="button" style="width:24px; height:28px; font-size:14px;" onclick="stepTemplateSnacks('${k}', ${dIdx}, 1)">+</button>
              </div>
            </div>
          </div>
          <div class="template-slot-pills">
            ${["Breakfast", "Lunch", "Dinner"].map(s => `
              <button type="button" class="tpl-toggle ${dRule[s] ? "on" : ""}" onclick="toggleTemplateMeal('${k}', ${dIdx}, '${s}')">${s}</button>
            `).join("")}
          </div>
        </div>
      `;
    }).join("");

    const pinnedHtml = tpl.pinned.map((pin, pIdx) => `
      <div class="template-day-row" style="gap:8px;">
        <div class="tpl-pin-row">
          <select class="control" style="min-height:36px; padding:0 8px; font-size:13px;" onchange="updateTemplatePin('${k}', ${pIdx}, 'slot', this.value)">
            ${MEAL_SLOTS.map(s => `<option value="${s}" ${pin.slot === s ? "selected" : ""}>${s}</option>`).join("")}
          </select>
          <select class="control" style="min-height:36px; padding:0 8px; font-size:13px;" onchange="updateTemplatePin('${k}', ${pIdx}, 'recipeId', this.value)">
            ${nonSideRecipes.map(r => `<option value="${r.id}" ${pin.recipeId === r.id ? "selected" : ""}>${esc(r.name)}</option>`).join("")}
          </select>
          <input type="number" class="control num" style="min-height:36px; padding:0 6px; text-align:center;" min="0.25" step="0.25" value="${pin.portions}"
            onchange="updateTemplatePin('${k}', ${pIdx}, 'portions', Math.max(0.25, Number(this.value)||1))" />
          <button type="button" class="btn btn-xs btn-danger-tint" onclick="removeTemplatePin('${k}', ${pIdx})">✕</button>
        </div>
        <div style="display:flex; flex-wrap:wrap; gap:4px;">
          ${DAY_NAMES.map((dn, dIdx) => {
            const on = pin.dayMask.includes(dIdx);
            return `<button type="button" class="tpl-toggle ${on ? "on" : ""}" style="padding:2px 7px; font-size:11px;" onclick="toggleTemplatePinDay('${k}', ${pIdx}, ${dIdx})">${dn.slice(0, 3)}</button>`;
          }).join("")}
        </div>
      </div>
    `).join("");

    return `
      <div class="person-card ${k}">
        <div class="field">
          <label>Name</label>
          <input type="text" class="control" style="font-weight:700;" value="${esc(p.name)}" onchange="setPersonField('${k}','name',this.value)" />
        </div>

        <div class="macro-grid num">
          <div class="macro-cell"><label>Daily kcal</label><input type="number" min="0" step="10" value="${cal}" onchange="setPersonField('${k}','calories',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Protein (g)</label><input type="number" min="0" step="1" value="${pro}" onchange="setPersonField('${k}','protein',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Carbs (g)</label><input type="number" min="0" step="1" value="${carb}" onchange="setPersonField('${k}','carbs',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Fat (g)</label><input type="number" min="0" step="1" value="${fat}" onchange="setPersonField('${k}','fat',Math.max(0,Number(this.value)||0))" /></div>
        </div>

        <!-- Weekly Meal & Snack Template -->
        <div class="prep-sub-block stack" style="gap:8px;">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:6px;">
            <span style="font-size:12px; font-weight:800; color:var(--text-secondary);">Weekly Schedule Template</span>
            <span style="font-size:11px; color:var(--text-muted);">Applies to current &amp; future weeks</span>
          </div>
          <div class="stack" style="gap:6px;">${dayRowsHtml}</div>

          <div style="margin-top:6px; padding-top:8px; border-top:0.5px solid var(--separator);">
            <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:6px;">
              <span style="font-size:12px; font-weight:700; color:var(--text-secondary);">Pinned Recurring Meals / Snacks</span>
              <button type="button" class="btn btn-xs btn-tint-blue" onclick="addTemplatePin('${k}')">+ Add Pinned Item</button>
            </div>
            <div class="stack" style="gap:6px;">
              ${pinnedHtml || `<div style="font-size:12px; color:var(--text-muted);">No pinned daily items yet (e.g., daily protein shake or evening snack).</div>`}
            </div>
          </div>
        </div>

        <!-- Quick Target Estimator -->
        <div class="prep-sub-block stack" style="gap:10px;">
          <div style="font-size:12px; font-weight:700; color:var(--text-secondary);">Quick Target Estimator</div>
          <div class="cols-4">
            <div class="field"><label>Sex</label>
              <select class="control" onchange="setPersonField('${k}','sex',this.value)">
                <option value="female" ${p.sex === "female" ? "selected" : ""}>Female</option>
                <option value="male" ${p.sex === "male" ? "selected" : ""}>Male</option>
              </select></div>
            <div class="field"><label>Age</label><input type="number" class="control num" value="${esc(p.age ?? 30)}" onchange="setPersonField('${k}','age',Number(this.value))" /></div>
            <div class="field"><label>Weight (lb)</label><input type="number" class="control num" value="${esc(p.weightLbs ?? 150)}" onchange="setPersonField('${k}','weightLbs',Number(this.value))" /></div>
            <div class="field"><label>Height (ft/in)</label>
              <div style="display:flex; gap:4px;">
                <input type="number" class="control num" style="padding:0 6px;" value="${esc(p.heightFt ?? 5)}" onchange="setPersonField('${k}','heightFt',Number(this.value))" />
                <input type="number" class="control num" style="padding:0 6px;" value="${esc(p.heightIn ?? 6)}" onchange="setPersonField('${k}','heightIn',Number(this.value))" />
              </div></div>
          </div>
          <div class="cols-2">
            <div class="field"><label>Activity</label>
              <select class="control" onchange="setPersonField('${k}','activity',Number(this.value))">
                <option value="1.2" ${p.activity === 1.2 ? "selected" : ""}>Sedentary (1.2×)</option>
                <option value="1.375" ${p.activity === 1.375 ? "selected" : ""}>Light (1.375×)</option>
                <option value="1.55" ${p.activity === 1.55 ? "selected" : ""}>Moderate (1.55×)</option>
                <option value="1.725" ${p.activity === 1.725 ? "selected" : ""}>Active (1.725×)</option>
              </select></div>
            <div class="field"><label>Goal</label>
              <select class="control" onchange="setPersonField('${k}','goal',this.value)">
                <option value="lose" ${p.goal === "lose" ? "selected" : ""}>Cut (-450)</option>
                <option value="maintain" ${p.goal === "maintain" ? "selected" : ""}>Maintain</option>
                <option value="gain" ${p.goal === "gain" ? "selected" : ""}>Gain (+300)</option>
              </select></div>
          </div>
          <button type="button" class="btn btn-sm btn-primary" onclick="calcPersonMacros('${k}')">Apply Estimated Targets</button>
        </div>
      </div>
    `;
  }).join("");
}

window.toggleTemplateMeal = function(pk, dIdx, slot) {
  const tpl = normalizeWeeklyTemplate(app.people[pk].template);
  tpl.days[dIdx][slot] = !tpl.days[dIdx][slot];
  app.people[pk].template = tpl;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderProfiles();
};

window.stepTemplateSnacks = function(pk, dIdx, delta) {
  const tpl = normalizeWeeklyTemplate(app.people[pk].template);
  tpl.days[dIdx].snacks = Math.max(0, Math.min(6, (Number(tpl.days[dIdx].snacks) || 0) + delta));
  app.people[pk].template = tpl;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderProfiles();
};

window.addTemplatePin = function(pk) {
  const candidates = app.recipes.map(hydrateRecipe).filter(r => r.category !== "Side");
  if (!candidates.length) return toast("Add a recipe first", true);
  const snackRecipe = candidates.find(r => r.category === "Snack") || candidates[0];
  const tpl = normalizeWeeklyTemplate(app.people[pk].template);
  tpl.pinned.push({
    id: `pin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    dayMask: [0, 1, 2, 3, 4, 5, 6],
    slot: snackRecipe.category === "Snack" ? "Snack" : snackRecipe.category,
    recipeId: snackRecipe.id,
    portions: 1
  });
  app.people[pk].template = tpl;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderProfiles();
};

window.updateTemplatePin = function(pk, pIdx, field, val) {
  const tpl = normalizeWeeklyTemplate(app.people[pk].template);
  if (!tpl.pinned[pIdx]) return;
  tpl.pinned[pIdx][field] = val;
  app.people[pk].template = tpl;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderProfiles();
};

window.toggleTemplatePinDay = function(pk, pIdx, dIdx) {
  const tpl = normalizeWeeklyTemplate(app.people[pk].template);
  const pin = tpl.pinned[pIdx];
  if (!pin) return;
  const idx = pin.dayMask.indexOf(dIdx);
  if (idx >= 0) pin.dayMask.splice(idx, 1); else pin.dayMask.push(dIdx);
  pin.dayMask.sort((a, b) => a - b);
  app.people[pk].template = tpl;
  applyPinnedTemplatesForDates(getWeekDates(app.activeWeekStart));
  persist();
  renderProfiles();
};

window.removeTemplatePin = function(pk, pIdx) {
  const tpl = normalizeWeeklyTemplate(app.people[pk].template);
  tpl.pinned.splice(pIdx, 1);
  app.people[pk].template = tpl;
  persist();
  renderProfiles();
};

window.setPersonField = function(k, field, val) {
  app.people[k][field] = val;
  if (app.autoFit) getWeekDates(app.activeWeekStart).forEach(iso => fitDayForPerson(iso, k));
  persist();
  renderProfiles();
};

window.calcPersonMacros = function(k) {
  const p = app.people[k];
  const kg = (Number(p.weightLbs) || 150) * 0.453592;
  const cm = (((Number(p.heightFt) || 5) * 12) + (Number(p.heightIn) || 6)) * 2.54;
  const age = Number(p.age) || 30;
  let tdee = ((10 * kg) + (6.25 * cm) - (5 * age) + (p.sex === "male" ? 5 : -161)) * (Number(p.activity) || 1.375);
  if (p.goal === "lose") tdee -= 450;
  if (p.goal === "gain") tdee += 300;
  const cal = Math.max(1200, Math.round(tdee / 10) * 10);
  p.calories = cal;
  p.protein = Math.round((cal * 0.35) / 4);
  p.carbs = Math.round((cal * 0.40) / 4);
  p.fat = Math.round((cal * 0.25) / 9);
  if (app.autoFit) getWeekDates(app.activeWeekStart).forEach(iso => fitDayForPerson(iso, k));
  persist();
  renderProfiles();
  toast(`Updated ${displayPersonName(k)} targets`);
};

import { esc, toast } from "./utils.js";
import { getWeekDates } from "./dates.js";
import { app, persist } from "./state.js";
import { displayPersonName, fitDayForPerson } from "./calendar.js";

/* =====================================================================
   PROFILE & TARGETS
   ===================================================================== */
export function renderProfiles() {
  const wrap = document.getElementById("profiles-grid");
  if (!wrap) return;

  wrap.innerHTML = ["p1", "p2"].map(k => {
    const p = app.people[k] || {};
    const cal = Math.max(0, Number(p.calories) || 0);
    const pro = Math.max(0, Number(p.protein) || 0);
    const carb = Math.max(0, Number(p.carbs) || 0);
    const fat = Math.max(0, Number(p.fat) || 0);

    return `
      <div class="person-card ${k}">
        <div class="field">
          <label style="display:inline-flex; align-items:center; gap:6px;"><span class="p-dot ${k}"></span>Name</label>
          <input type="text" class="control" style="font-weight:700;" value="${esc(p.name)}" onchange="setPersonField('${k}','name',this.value)" />
        </div>

        <div class="macro-grid num">
          <div class="macro-cell"><label>Daily kcal</label><input type="number" min="0" step="10" value="${cal}" onchange="setPersonField('${k}','calories',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Protein (g)</label><input type="number" min="0" step="1" value="${pro}" onchange="setPersonField('${k}','protein',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Carbs (g)</label><input type="number" min="0" step="1" value="${carb}" onchange="setPersonField('${k}','carbs',Math.max(0,Number(this.value)||0))" /></div>
          <div class="macro-cell"><label>Fat (g)</label><input type="number" min="0" step="1" value="${fat}" onchange="setPersonField('${k}','fat',Math.max(0,Number(this.value)||0))" /></div>
        </div>

        <!-- Collapsible Quick Target Estimator -->
        <details class="estimator-details">
          <summary class="estimator-summary">Quick Target Estimator</summary>
          <div class="estimator-body stack" style="gap:10px;">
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
        </details>
      </div>
    `;
  }).join("");
}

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

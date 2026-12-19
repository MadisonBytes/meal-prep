import { esc } from "./utils.js";
import { renderScopeBar } from "./navigation.js";
import { displayPersonName, macrosForPortions } from "./calendar.js";
import { batchDemandForScope, readoutFor, toNorm } from "./grocery.js";

/* =====================================================================
   PREP DAY & PORTION GUIDE (NO PER-PERSON INGREDIENT LIST)
   ===================================================================== */
export function renderPortions() {
  renderScopeBar("portions-scope-bar");
  const batches = batchDemandForScope();
  if (!batches.length) {
    document.getElementById("portions-empty").classList.remove("hidden");
    document.getElementById("portions-content").classList.add("hidden");
    return;
  }

  document.getElementById("portions-empty").classList.add("hidden");
  document.getElementById("portions-content").classList.remove("hidden");

  const p1n = displayPersonName("p1"), p2n = displayPersonName("p2");

  document.getElementById("portions-content").innerHTML = batches.map(b => {
    const r = b.recipe;
    const srv = r.servings > 0 ? r.servings : 1;
    const mult = b.batchMult || Math.max(1, Math.ceil((b.totalSrv / srv) - 1e-6));
    const batchTotalSrv = mult * srv;

    const batchIngHtml = (r.ingredients || []).map(ing => {
      const norm = toNorm((Number(ing.qty) || 0) * mult, ing.unit);
      return `<li><strong>${esc(ing.name)}:</strong> <span class="num">${esc(readoutFor(norm.family, norm.amount, ing.name))}</span></li>`;
    }).join("");

    const renderPersonSplit = (pk, label, personSrv, containerCount) => {
      const m = macrosForPortions(r.id, personSrv);
      const perContainerWeight = (r.totalWeightGrams > 0 && containerCount > 0)
        ? Math.round(((r.totalWeightGrams * (personSrv / srv)) / containerCount))
        : 0;

      return `
        <div class="portion-person-card ${pk}">
          <div style="display:flex; justify-content:space-between; align-items:baseline;">
            <strong style="font-size:15px;">${esc(label)}</strong>
            <span class="cat-pill num">${containerCount} container${containerCount === 1 ? "" : "s"}</span>
          </div>
          <div class="num" style="font-size:13px; font-weight:700; color:var(--text-secondary);">
            ${Number(personSrv.toFixed(2))} total srv • ${Math.round(m.calories)} kcal • ${Math.round(m.protein)}g P
          </div>
          ${perContainerWeight > 0 ? `
            <div class="num" style="font-size:12px; color:var(--text-muted);">
              Approx. weight per container: ~${perContainerWeight} g (${Number((perContainerWeight / 28.3495).toFixed(1))} oz)
            </div>
          ` : ""}
        </div>
      `;
    };

    return `
      <div class="prep-guide-card">
        <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <div style="display:flex; align-items:center; gap:6px; margin-bottom:4px;">
              <span class="cat-pill">${esc(r.category)}</span>
              <span class="cat-pill num">${mult}× recipe batch (${Number(batchTotalSrv.toFixed(2))} batch srv${Math.abs(batchTotalSrv - b.totalSrv) > 0.02 ? ` • ${Number(b.totalSrv.toFixed(2))} scheduled` : ""})</span>
            </div>
            <h3 style="margin:0; font-size:19px; font-weight:800;">${esc(r.name)}</h3>
          </div>
          <button type="button" class="btn btn-sm btn-tint-blue no-print" onclick="openRecipeDetail('${r.id}')">Full Recipe</button>
        </div>

        <div class="prep-sub-block">
          <div class="prep-sub-title">Step 1 — Total Batch Ingredients to Cook</div>
          <ul class="batch-ing-list">${batchIngHtml || "<li>No ingredients listed.</li>"}</ul>
        </div>

        <div class="prep-sub-block">
          <div class="prep-sub-title">Step 2 — Cooking Directions</div>
          <div style="font-size:13.5px; white-space:pre-line; line-height:1.5;">${esc(r.steps || "Cook batch according to recipe and divide into containers.")}</div>
        </div>

        <div>
          <div class="prep-sub-title" style="padding-left:2px;">Step 3 — Container Breakdown Per Person</div>
          <div class="portion-person-grid">
            ${renderPersonSplit("p1", p1n, b.p1Srv, b.p1Count)}
            ${renderPersonSplit("p2", p2n, b.p2Srv, b.p2Count)}
          </div>
        </div>
      </div>
    `;
  }).join("");
}

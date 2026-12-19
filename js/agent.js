import { PREP_STAGE_MAP } from "./config.js";
import { esc, openSheet, toast } from "./utils.js";
import { hydrateRecipe } from "./models.js";
import { app, getGeminiKey, persist } from "./state.js";
import { applyFormSnapshot, localEstimate } from "./recipes.js";

/* =====================================================================
   CONVERSATIONAL RECIPE AGENT (GEMINI 3.5 FLASH LITE & JSON PARSING)
   ===================================================================== */
let agentHistory = [];
let agentDraftRecipe = null;
let agentPendingImage = null;

function initialAgentMessages() {
  return [
    {
      role: "agent",
      text: "Hi! Tell me what kind of batch meal prep recipe or side you want, paste a recipe URL or ingredient text, or snap a photo of a recipe/ingredients. I'll draft it with batch portions and macros so you can tweak it and approve before adding."
    }
  ];
}

export function extractJsonPayload(rawText) {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return {};
  const stripped = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(stripped);
  } catch (_) {
    const firstBrace = stripped.indexOf("{");
    const lastBrace = stripped.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(stripped.slice(firstBrace, lastBrace + 1));
    }
    return { reply: trimmed };
  }
}

window.openAgentSheet = function() {
  if (!agentHistory.length) agentHistory = initialAgentMessages();
  renderAgentSheet();
  openSheet("agent-backdrop");
};

window.resetAgentChat = function() {
  agentHistory = initialAgentMessages();
  agentDraftRecipe = null;
  clearAgentImage();
  renderAgentSheet();
};

window.handleAgentImageSelect = function(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = ev => {
    const dataUrl = String(ev.target.result || "");
    const comma = dataUrl.indexOf(",");
    if (comma > -1) {
      agentPendingImage = {
        mimeType: file.type || "image/jpeg",
        data: dataUrl.slice(comma + 1),
        name: file.name || "Photo"
      };
      document.getElementById("agent-image-name").textContent = `📷 ${agentPendingImage.name}`;
      document.getElementById("agent-image-preview")?.classList.remove("hidden");
    }
  };
  reader.readAsDataURL(file);
};

window.clearAgentImage = function() {
  agentPendingImage = null;
  const inp = document.getElementById("agent-image-input");
  if (inp) inp.value = "";
  document.getElementById("agent-image-preview")?.classList.add("hidden");
};

function renderAgentSheet() {
  const feed = document.getElementById("agent-chat-feed");
  if (feed) {
    feed.innerHTML = agentHistory.map(m => `
      <div class="chat-msg ${m.role === "user" ? "user" : "agent"}">${esc(m.text)}</div>
    `).join("");
    feed.scrollTop = feed.scrollHeight;
  }

  const slot = document.getElementById("agent-draft-slot");
  if (!slot) return;
  if (!agentDraftRecipe) {
    slot.innerHTML = "";
    return;
  }

  const r = hydrateRecipe(agentDraftRecipe);
  const s = r.servings > 0 ? r.servings : 1;
  const uniqueStations = [...new Set((r.stages || []).map(st => st.station))];
  const totalStageMin = (r.stages || []).reduce((acc, st) => acc + (Number(st.durationMin) || 0), 0);
  slot.innerHTML = `
    <div class="agent-draft-card">
      <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
        <div>
          <span class="cat-pill">${esc(r.category)}</span>
          <span class="cat-pill num">${s} batch srv • ${Math.round(r.totalCalories / s)} kcal/srv</span>
        </div>
        <span style="font-size:11px; font-weight:700; color:var(--p2-text);">Draft Ready</span>
      </div>
      <strong style="font-size:16px;">${esc(r.name)}</strong>
      ${uniqueStations.length ? `
        <div class="recipe-station-row">
          ${uniqueStations.map(k => {
            const m = PREP_STAGE_MAP[k] || PREP_STAGE_MAP.mix;
            return `<span class="stage-mini-pill" style="background:${m.bg}; color:${m.text};">${m.icon} ${esc(m.label)}</span>`;
          }).join("")}
          ${totalStageMin > 0 ? `<span class="stage-mini-time num">⏱ ${totalStageMin}m</span>` : ""}
        </div>
      ` : ""}
      <div style="font-size:12.5px; color:var(--text-secondary);">
        ${esc((r.ingredients || []).map(i => `${i.qty} ${i.unit} ${i.name}`).join(" • "))}
      </div>
      ${r.sourceUrl ? `<a class="ext-link" style="align-self:flex-start;" href="${esc(r.sourceUrl)}" target="_blank" rel="noopener noreferrer">Source Link ↗</a>` : ""}
      <div style="display:flex; flex-wrap:wrap; gap:8px; margin-top:4px;">
        <button type="button" class="btn btn-sm btn-blue" onclick="approveAgentRecipe()">✓ Approve &amp; Add Recipe</button>
        <button type="button" class="btn btn-sm" onclick="openAgentDraftInEditor()">Open in Editor</button>
      </div>
    </div>
  `;
}

window.approveAgentRecipe = function() {
  if (!agentDraftRecipe) return;
  const item = hydrateRecipe({
    ...agentDraftRecipe,
    id: `r_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
  });
  app.recipes.push(item);
  persist();
  renderRecipes();
  agentHistory.push({ role: "agent", text: `Added "${item.name}" to your Recipes! Want to find or tweak another meal?` });
  agentDraftRecipe = null;
  renderAgentSheet();
  toast(`Added "${item.name}"`);
};

window.openAgentDraftInEditor = function() {
  if (!agentDraftRecipe) return;
  const draft = JSON.parse(JSON.stringify(agentDraftRecipe));
  closeSheet("agent-backdrop");
  openRecipeForm();
  applyFormSnapshot(draft);
};

window.sendAgentMessage = async function() {
  const inp = document.getElementById("agent-input");
  const text = (inp?.value || "").trim();
  if (!text && !agentPendingImage) return;

  const userLabel = text || `[Sent image: ${agentPendingImage?.name || "Photo"}]`;
  agentHistory.push({ role: "user", text: userLabel });
  if (inp) inp.value = "";
  const attachedImg = agentPendingImage;
  clearAgentImage();
  renderAgentSheet();

  const sendBtn = document.getElementById("agent-send-btn");
  if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = "…"; }

  try {
    const apiKey = getGeminiKey();
    if (apiKey) {
      const systemPrompt =
        "You are a batch meal-prep chef and nutrition assistant for a 2-person household planning multi-week batches.\n" +
        "Your job:\n" +
        "- Help discover high-protein, reheat-friendly meal prep recipes and sides, parse URLs/text/images the user shares, and refine draft recipes based on feedback.\n" +
        "- Whenever you propose or update a concrete recipe, populate the `recipe` object in your JSON response and ask in `reply` if they want to approve and add it or adjust servings/ingredients.\n" +
        "- Use ONLY these categories: Breakfast, Lunch, Dinner, Snack, Side.\n" +
        "- Use ONLY these units: g, kg, oz, lb, fl oz, ml, l, tsp, tbsp, cup, pint, quart, gal, pcs, servings.\n" +
        "- Use ONLY these aisles: Produce, Dairy & Eggs, Pantry & Grains, Sauces & Spices, Meat & Poultry, Frozen.\n" +
        "- Break the recipe cooking workflow into ordered `stages` using ONLY these stations: cut, mix, blend, stove, oven. Each stage has `station`, `instruction`, `durationMin` (integer minutes), and `active` (boolean: true for hands-on, false for hands-off/passive).\n" +
        "- Never invent URLs. Only populate `sourceUrl` if the user provided that exact URL; otherwise set `sourceUrl` to \"\".\n" +
        "- Return ONLY valid JSON with shape: { \"reply\": string, \"recipe\": null | { \"name\": string, \"category\": string, \"servings\": number, \"sourceUrl\": string, \"videoQuery\": string, \"steps\": string, \"stages\": [{ \"station\": string, \"instruction\": string, \"durationMin\": number, \"active\": boolean }], \"ingredients\": [{ \"name\": string, \"qty\": number, \"unit\": string, \"aisle\": string, \"calories\": number, \"protein\": number, \"carbs\": number, \"fat\": number }] } }.";

      const contextLines = [
        `Person 1 target: ${app.people.p1.calories} kcal, ${app.people.p1.protein}g protein.`,
        `Person 2 target: ${app.people.p2.calories} kcal, ${app.people.p2.protein}g protein.`,
        agentDraftRecipe ? `Current draft recipe being discussed: ${JSON.stringify(agentDraftRecipe)}` : "",
        "Recent conversation:",
        ...agentHistory.slice(-6).map(m => `${m.role.toUpperCase()}: ${m.text}`)
      ].filter(Boolean).join("\n");

      const userParts = [{ text: `${systemPrompt}\n\n${contextLines}` }];
      if (attachedImg) {
        userParts.push({ inlineData: { mimeType: attachedImg.mimeType, data: attachedImg.data } });
      }

      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: userParts }],
            generationConfig: { responseMimeType: "application/json" }
          })
        }
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        const apiMsg = errData?.error?.message || `HTTP ${res.status}`;
        agentHistory.push({ role: "agent", text: `Gemini API error: ${apiMsg}. Check your key in Profile.` });
        renderAgentSheet();
        return;
      }

      const data = await res.json();
      const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
      const parsed = extractJsonPayload(rawText);
      if (parsed.recipe && typeof parsed.recipe === "object") {
        agentDraftRecipe = hydrateRecipe(parsed.recipe);
      }
      agentHistory.push({
        role: "agent",
        text: String(parsed.reply || (agentDraftRecipe ? `Here is a draft for ${agentDraftRecipe.name}. Want me to add it or tweak anything?` : "How would you like to adjust this recipe?"))
      });
      renderAgentSheet();
      return;
    }

    const urlMatch = text.match(/https?:\/\/[^\s]+/i);
    const cleanTitle = urlMatch
      ? decodeURIComponent(urlMatch[0].split("/").filter(Boolean).pop() || "Imported Web Recipe").replace(/[-_]+/g, " ").replace(/\b\w/g, c => c.toUpperCase())
      : (text.slice(0, 48) || "Batch Prep Meal");
    const est = localEstimate({
      name: cleanTitle,
      sourceUrl: urlMatch ? urlMatch[0] : "",
      servings: agentDraftRecipe?.servings || 6
    });
    agentDraftRecipe = hydrateRecipe(est);
    agentHistory.push({
      role: "agent",
      text: `No Gemini API key saved on this device yet—add it in Profile to connect Gemini. In the meantime, here is a local batch draft for "${agentDraftRecipe.name}".`
    });
    renderAgentSheet();
  } catch (err) {
    agentHistory.push({ role: "agent", text: `Connection error: ${err?.message || "Could not reach Gemini."}` });
    renderAgentSheet();
  } finally {
    if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = "Send"; }
  }
};

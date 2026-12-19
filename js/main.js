import { KEY } from "./config.js";
import { injectDynamicAppIcons } from "./utils.js";
import { getWeekDates } from "./dates.js";
import "./models.js";
import { app, applyGateVisibility, applyPinnedTemplatesForDates, bindCloudSync, getActiveSessionDates, isPasswordUnlocked, normalizeState, setApp } from "./state.js";
import "./navigation.js";
import "./calendar.js";
import "./picker.js";
import "./copy-dialog.js";
import "./agent.js";
import "./recipes.js";
import "./profile.js";
import "./grocery.js";
import "./portions.js";

injectDynamicAppIcons();
applyGateVisibility();
try {
  const saved = localStorage.getItem(KEY);
  if (saved) setApp(normalizeState(JSON.parse(saved)));
} catch (err) {
  console.error("[Init] Failed to restore local state:", err);
}
try {
  applyPinnedTemplatesForDates(getActiveSessionDates());
} catch (err) {
  console.error("[Init] Failed to apply pinned templates:", err);
}
try {
  goTab(app.tab);
} catch (err) {
  console.error("[Init] Failed to render initial tab:", err);
}
if (isPasswordUnlocked()) {
  bindCloudSync();
}

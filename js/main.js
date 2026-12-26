import { KEY } from "./config.js";
import { injectDynamicAppIcons } from "./utils.js";
import { getWeekDates } from "./dates.js";
import "./models.js";
import { app, applyGateVisibility, applyPersonColorTheme, bindCloudSync, isLocalPreviewMode, isPasswordUnlocked, normalizeState, seedPreviewDaysIfEmpty, setApp } from "./state.js";
import "./navigation.js";
import "./calendar.js";
import "./autofill.js";
import "./picker.js";
import "./copy-dialog.js";
import "./agent.js";
import "./recipes.js";
import "./profile.js";
import "./grocery.js";
import "./portions.js";

injectDynamicAppIcons();
try {
  const saved = localStorage.getItem(KEY);
  if (saved) setApp(normalizeState(JSON.parse(saved)));
} catch (err) {
  console.error("[Init] Failed to restore local state:", err);
}
seedPreviewDaysIfEmpty();
applyPersonColorTheme(app.people);
applyGateVisibility();
try {
  goTab(app.tab);
} catch (err) {
  console.error("[Init] Failed to render initial tab:", err);
}
if (isPasswordUnlocked() && !isLocalPreviewMode()) {
  bindCloudSync();
}

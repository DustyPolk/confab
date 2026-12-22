import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { markHomeScreenApp, trackKeyboardInset, trackShortScreen } from "./keyboard-inset";
import { initializeTheme } from "./theme";
import "./styles.css";

initializeTheme();
trackKeyboardInset();
trackShortScreen();
markHomeScreenApp();

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Could not find the #root element to mount Confab.");
}

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

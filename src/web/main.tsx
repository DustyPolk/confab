import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { ErrorBoundary } from "./ErrorBoundary";
import { initializeTheme } from "./theme";
import "./styles.css";

initializeTheme();

const container = document.getElementById("root");
if (container === null) {
  throw new Error("Could not find the #root element to mount Team Chat.");
}

createRoot(container).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

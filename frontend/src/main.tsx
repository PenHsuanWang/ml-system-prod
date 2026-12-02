import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./app/App";
import "./shared/styles/tokens.css";
import "./shared/styles/shell.css";

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root element '#root' was not found");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

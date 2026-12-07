import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// Inter for text and Space Grotesk for headings and figures, bundled with the app (OFL),
// so the content security policy stays closed and nothing is fetched from a third party.
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-500.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/space-grotesk/latin-500.css";
import "@fontsource/space-grotesk/latin-600.css";
import "@fontsource/space-grotesk/latin-700.css";

import { App } from "./App";
import "./styles.css";
import { followTheme } from "./telegram";

followTheme();

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

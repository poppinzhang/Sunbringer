import "./i18n/initializeI18n";
import { modelPreviewRequest } from "@t3tools/shared/filePreview";
import { T } from "gt-react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "./index.css";
import { ModelFilePreview } from "./components/files/ModelFilePreview";
import { SharedTooltipProvider } from "./components/ui/shared-tooltip";
import { I18nProvider } from "./i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "./i18n/runtime";
import { refreshTheme } from "./hooks/useTheme";

const request = modelPreviewRequest(new URL(location.href));
const root = document.getElementById("t3-model-preview");
if (root) {
  refreshTheme();
  startI18n();
  void whenLocaleReady().then(() =>
    createRoot(root).render(
      <I18nProvider>
        <SharedTooltipProvider>
          {request ? (
            <ModelFilePreview {...request} />
          ) : (
            <p className="p-4 text-sm">
              <T>The file is unavailable.</T>
            </p>
          )}
        </SharedTooltipProvider>
      </I18nProvider>,
    ),
  );
}

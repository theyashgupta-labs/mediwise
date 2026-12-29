import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Providers } from "./app/providers";
import { router, showStartupLoading } from "./app/router";
import { LoadingState } from "./common/components/loading-layout";
import { initializeLocale } from "./common/hooks/use-locale";
import { reloadForNewBuild } from "./common/utils/reload-new-build";
import "./styles/globals.css";

window.addEventListener("vite:preloadError", reloadForNewBuild);

const root = createRoot(document.getElementById("root")!);
root.render(<LoadingState variant="page" omitLabel />);

void initializeLocale().then(() => {
  showStartupLoading(router);
  root.render(
    <StrictMode>
      <Providers>
        <RouterProvider router={router} />
      </Providers>
    </StrictMode>,
  );
});

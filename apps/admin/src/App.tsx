import { useMemo } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { VeyraThemeProvider } from "@veyra/ui";
import {
  createActivityRepository,
  type ActivityRepository,
} from "./data/repository.js";
import { ActivityPage } from "./pages/ActivityPage.js";
import { TracePage } from "./pages/TracePage.js";

export interface AppProps {
  repository?: ActivityRepository;
}

export function App({ repository }: AppProps) {
  const activeRepo = useMemo(
    () => repository ?? createActivityRepository(),
    [repository],
  );
  const queryClient = useMemo(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60_000,
            refetchOnWindowFocus: false,
          },
        },
      }),
    [],
  );

  return (
    <VeyraThemeProvider>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            <Route
              path="/"
              element={<ActivityPage repository={activeRepo} />}
            />
            <Route
              path="/requests/:id"
              element={<TracePage repository={activeRepo} />}
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </VeyraThemeProvider>
  );
}

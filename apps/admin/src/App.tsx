import { useCallback, useEffect, useMemo, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import type { WorkspaceSession } from "@veyra/contracts";
import { VeyraThemeProvider } from "@veyra/ui";
import {
  createActivityRepository,
  type ActivityRepository,
  type SimulationPersonaOption,
} from "./data/repository.js";
import { ActivityPage } from "./pages/ActivityPage.js";
import { EvalStudioPage } from "./pages/EvalStudioPage.js";
import { OverviewPage } from "./pages/OverviewPage.js";
import { PromptDetailPage } from "./pages/PromptDetailPage.js";
import { PromptsPage } from "./pages/PromptsPage.js";
import { RoutesIndexPage } from "./pages/RoutesIndexPage.js";
import { RouteStudioPage } from "./pages/RouteStudioPage.js";
import { SandboxPage } from "./pages/SandboxPage.js";
import { TeamDetailPage } from "./pages/TeamDetailPage.js";
import { TeamsPage } from "./pages/TeamsPage.js";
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

  const [session, setSession] = useState<WorkspaceSession | null>(null);
  const [personas, setPersonas] = useState<SimulationPersonaOption[]>([]);

  useEffect(() => {
    if (activeRepo.mode !== "live" || !activeRepo.getSession) return;
    const ctrl = new AbortController();
    void (async () => {
      try {
        const s = await activeRepo.getSession?.(ctrl.signal);
        if (!ctrl.signal.aborted) setSession(s ?? null);
      } catch {
        // Leave session null on unauthenticated or network error.
      }
      try {
        if (activeRepo.listPersonas) {
          const list = await activeRepo.listPersonas(ctrl.signal);
          if (!ctrl.signal.aborted) setPersonas(list);
        }
      } catch {
        // Simulation auth disabled or unavailable.
      }
    })();
    return () => ctrl.abort();
  }, [activeRepo]);

  const handlePersonaSelect = useCallback(
    (personaId: string) => {
      if (!activeRepo.selectPersona) return;
      void activeRepo.selectPersona(personaId).then((nextSession) => {
        // Immediately drop ALL cached cross-identity / cross-tenant data!
        queryClient.clear();
        setSession(nextSession);
      });
    },
    [activeRepo, queryClient],
  );

  const handleLogout = useCallback(() => {
    if (!activeRepo.logout) return;
    void activeRepo.logout().then(() => {
      queryClient.clear();
      setSession(null);
    });
  }, [activeRepo, queryClient]);

  const showOperatorHome =
    activeRepo.mode === "live" && Boolean(session?.capabilities.canViewAllTeams);

  return (
    <VeyraThemeProvider>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <Routes>
            <Route
              path="/overview"
              element={
                <OverviewPage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/activity"
              element={
                <ActivityPage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/"
              element={
                showOperatorHome ? (
                  <OverviewPage
                    repository={activeRepo}
                    session={session}
                    personas={personas}
                    onPersonaSelect={handlePersonaSelect}
                    onLogout={handleLogout}
                  />
                ) : (
                  <ActivityPage
                    repository={activeRepo}
                    session={session}
                    personas={personas}
                    onPersonaSelect={handlePersonaSelect}
                    onLogout={handleLogout}
                  />
                )
              }
            />
            <Route
              path="/routes"
              element={
                <RoutesIndexPage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/routes/:team/:route"
              element={
                <RouteStudioPage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/prompts"
              element={
                <PromptsPage
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/prompts/:team/:name"
              element={
                <PromptDetailPage
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/evals/:runId"
              element={
                <EvalStudioPage
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/sandbox"
              element={
                <SandboxPage
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/teams"
              element={
                <TeamsPage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/teams/:slug"
              element={
                <TeamDetailPage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route
              path="/requests/:id"
              element={
                <TracePage
                  repository={activeRepo}
                  session={session}
                  personas={personas}
                  onPersonaSelect={handlePersonaSelect}
                  onLogout={handleLogout}
                />
              }
            />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </QueryClientProvider>
    </VeyraThemeProvider>
  );
}

import { type ReactNode } from "react";
import { Theme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral";

export interface VeyraThemeProviderProps {
  children: ReactNode;
}

/**
 * Central Astryx neutral theme wrapper for Veyra.
 * Isolates Astryx provider configuration inside @veyra/ui.
 */
export function VeyraThemeProvider({ children }: VeyraThemeProviderProps) {
  return (
    <Theme theme={neutralTheme} mode="light">
      {children}
    </Theme>
  );
}

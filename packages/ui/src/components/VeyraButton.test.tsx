import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { VeyraButton, VeyraThemeProvider } from "../index.js";

describe("VeyraButton (Astryx wrapper)", () => {
  it("renders a native button inside VeyraThemeProvider and handles clicks", () => {
    const onClick = vi.fn();
    render(
      <VeyraThemeProvider>
        <VeyraButton label="Retry" variant="primary" onClick={onClick} />
      </VeyraThemeProvider>,
    );

    const btn = screen.getByRole("button", { name: "Retry" });
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveClass("veyra-btn", "veyra-btn-primary");
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("exposes aria-pressed for filter toggle buttons", () => {
    render(
      <VeyraThemeProvider>
        <VeyraButton label="Fallback" variant="active" isPressed={true} />
      </VeyraThemeProvider>,
    );
    const btn = screen.getByRole("button", { name: "Fallback" });
    expect(btn).toHaveAttribute("aria-pressed", "true");
  });
});

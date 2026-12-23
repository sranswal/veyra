# Antigravity | First task

Work in the current Veyra repository. Implement milestone 01 only. Read README.md, docs/contract.md, docs/product.md, DESIGN.md, docs/architecture.md and docs/implementation-plan.md before editing. Open docs/study.html in a browser and follow R-4821. Preserve existing changes, license, docs and study. No Git reset, auto-commit, push, deployment or global installs.

## 1. Prepare local design skills

Use PowerShell on Windows. Verify the workspace path against https://antigravity.google/docs/skills/ . Install project-local skills only. Check existing folders first and preserve existing customizations. Add targeted ignores for .agents/skills/unslop/ and .agents/skills/fix-mobile/ to local .git/info/exclude if writable, otherwise .gitignore. Never ignore the entire .agents tree.

- Clone https://github.com/heydamir/unslop.git at shallow depth into a fresh temporary directory outside this repo. Record the commit SHA. Inspect skills/unslop/SKILL.md and referenced files before activation. Copy the entire skills/unslop directory into .agents/skills/unslop so references resolve. Do not copy the repository's .git directory.
- Download https://hairlineui.com/skills/fix-mobile.md to a temporary file with Invoke-WebRequest. Check the response is Markdown with name fix-mobile and a description in YAML frontmatter. Review the instructions and record the SHA-256. Copy it to .agents/skills/fix-mobile/SKILL.md. Do not pipe downloaded code into a shell.
- Verify both SKILL.md paths and check active skills under Customizations if available. If discovery requires a fresh session, read the local files directly for this review and report that limitation. If downloads are blocked, continue with DESIGN.md and report what remains unavailable. Do not upload traces, screenshots or source to external services.
- Use Unslop for a critique after rendering and Hairline fix-mobile for narrow screens. Apply only findings consistent with DESIGN.md and accessible interaction. Skip Hallmark, external MCP servers and 21st.dev for this task. Astryx is a React dependency, not an agent skill.

## 2. Build the smallest useful console

Check Node 24 and pnpm. Initialize a strict TypeScript pnpm workspace with apps/admin, packages/contracts and packages/ui. Preserve unrelated service placeholders. Pin the package manager and commit-ready lockfile. Use React 19, Vite, React Router, TanStack Query and Table, CSS Modules and custom properties. Use Vitest and Playwright. Add working root scripts dev, typecheck, lint, test, test:e2e and build. Avoid generators that overwrite existing folders.

Check https://github.com/meta/astryx and the package README for the current neutral theme setup. In packages/ui use @astryxdesign/core, @astryxdesign/theme-neutral and @stylexjs/stylex with the documented CSS imports and provider, plus React peer dependencies. Verify one wrapped primitive renders and is keyboard usable before adopting more. If incompatible, keep native semantic controls behind the same wrapper and document the exact failure. Do not install a second design system.

Build / for Support activity and /requests/R-4821 for the trace. Use the offline study's typography, warm paper, custom vermilion mark, aligned metrics and split verdict. No marketing page or dead navigation. Add useful status filtering in URL parameters, preserve Back state and support direct links. Show an explicit Sample data label, real empty, loading, unavailable, missing trace and retry states. Use a typed async data adapter with synthetic redacted fixtures only in development or explicit local demo mode. Production builds must exclude fixtures and show an honest unconfigured state until the API exists.

Compute metrics from fixtures. The study's three requests have durations 840, 1420 and a third value below 840 ms. Their costs must total ₹0.160 with R-4821 at ₹0.084. Choose and document the two remaining amounts. Show 410 ms + 1010 ms attempts, 428 tokens, masked phone category, cache bypass and ineligible tool evidence beside the incorrect promise. Mark unverified outcomes separately. Give every clickable row a real detail view. Omit replay and release controls until their milestones. No actual provider requests, backend scaffolding, database, Docker or credentials.

## 3. Verify and stop

Run all scripts including production build and browser tests. Test filtering, keyboard navigation, direct URLs, Back, missing ID, retry, computed metrics and no fixture leakage in production. Inspect screenshots at 1440, 1024, 390, 375 and 320px. Check focus visibility, 200% zoom, long identifiers and horizontal overflow. Fix issues at their source. Save screenshots locally outside tracked source and provide their paths. Update README with exact PowerShell startup and test commands. Report changed files, design skill sources and versions, test outcomes, remaining limitations and how to view the local app. Stop after milestone 01.

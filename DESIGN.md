# Veyra · Interface specification

Read [product decisions](docs/product.md) and open [the interactive study](docs/study.html) locally. The study defines the main interaction and visual proportions. Use the product document for permissions, edge states and full scope. The API contract remains authoritative for integration.

## Direction

Use the visual language of a printed incident report. Warm paper, near-black text, a vermilion routing mark, precise columns, short labels and a single horizontal timeline. The signature detail is the split verdict at the top of a trace. Put the gateway result beside the outcome of the user's task. Keep the evidence within one scroll.

- Canvas #F8F8F4, paper #FFFFFF, ink #20221F, secondary #565D57, divider #DADCD5, selected #FBECE5. Use #AD371B for primary actions and selection, #17634B for verified success, #983324 for failure. Use text plus shape for every state. No ambient gradients, glass, emoji navigation or decorative charts.
- Use system sans for controls and reading, Georgia for the incident title only, monospace with tabular figures for identifiers, durations and amounts. Title 36/40, section 18/24, body 15/23, table 14/20, metadata 12/18. Avoid all-caps paragraphs.
- Center a 1180px work surface. Use 4, 8, 12, 16, 24, 32 and 48px spacing. Separate regions with 1px rules. Controls have 5px radii and at least 40px height, 44px on touch. Reserve shadows for floating surfaces.
- Desktop activity uses an aligned list with one summary line. Trace uses a 3:2 evidence split. At 900px stack evidence below verdicts. Below 640px show rows as labeled summaries, move secondary fields into details and let only data tables scroll locally. Keep service names and money intact. Keep the active primary action in reading order.
- Show durations in ms below one second and seconds otherwise. Use IST with date at a range boundary. Align INR right, retain precision for small charges. Use explicit “Usage pending”, “Bypassed · tool call” and “No matching requests”. Reserve zero for measured zero.

## Interaction rules

Use links for navigation and buttons for changes. Restore focus and scroll on Back. Keep visible 3px focus rings, meaningful headings, table headers and text equivalents for timing graphics. Announce completed runs and errors once. Avoid announcing every token. Respect reduced motion. No hover-only detail. Never rely on green or red alone.

During loading keep stable column geometry. On fetch failure retain last known values with timestamp and Retry. For partial evidence show what is missing. Place form errors beside inputs, keep draft text and describe the recovery action. Never use a transient toast as the only record of a release.

## Antigravity review process

1. Implement the activity → trace → comparison path first. Match the study with fixture data restricted to development. Replace each fixture with measured events before release. Keep the refund app and console visually distinct.
2. Choose one primitive library. Assess [Astryx](https://github.com/meta/astryx) for forms, dialogs and tables if compatible with the chosen stack. Theme centrally. Build the verdict and timeline locally. Use [21st.dev](https://github.com/21st-dev/magic-mcp) only for a missing interaction after checking source, dependencies and license.
3. Review screenshots against this file. [Unslop](https://github.com/heydamir/unslop) can critique hierarchy, spacing and copy. [Hallmark](https://github.com/BBTB2/hallmark-frontend-design) is an alternative audit. Avoid stacking redesign passes. Use [Hairline](https://hairlineui.com/skills) for mobile layout inspection. These tools are optional. Do not send internal traces or secrets to a design service.
4. Capture 1440, 1024 and 390px views of empty, busy, failed and successful paths. Test keyboard only, 200% zoom, long names, Hindi text, ₹0.0007, missing usage and 40 teams. Reject clipped controls, unlabeled charts, ambiguous environments and fabricated live values. Record findings with the change.

# FORM — mobile art direction / UI acceptance criteria

Status: binding design brief for the next UI iteration. Overrides generic visual guidance in CLAUDE.md. Reference: user's iPhone screenshot of the first prototype (green planter, five tabs, dense bordered controls). Functional prototype is not a visual acceptance baseline.

## Product intent
A quiet, editorial, premium object-design studio, not a CAD dashboard. The object is the hero. User talks to AI, looks at the actual mesh, and refines; technical controls are progressive disclosure. Think contemporary Japanese/Scandinavian interior editorial, not an imitation of any specific brand. Do not replace actual geometry with a render or stock image.

## Primary mobile screen
- Top bar: FORM wordmark, discreet project title, collection icon, overflow. One line on phone. AI mock state remains truthful, but use a quiet text indicator; no unnecessary badges.
- Large uninterrupted 3D stage: approximately 45–55% of visible content height before keyboard, centered object with breathing room; fit the whole mesh, allow pinch zoom and rotation. Neutral warm background, restrained physically plausible shading, subtle ground shadow; grid off by default, optional technical mode. Keep geometry unchanged for the visual redesign.
- Under stage: small editorial project title, compact dimensions in one line; undo/redo/reset camera in a single context menu or unobtrusive toolbar where discoverable.
- A short chat area showing the latest instruction and concise response, with scrollable history. Composer anchored above safe area, single dominant send action, no row of permanent suggestion chips. When keyboard opens, composer remains visible and stage may collapse without losing design.
- One primary creation/editing workflow. Move dimensions, material/color, validation, and history into a clearly labeled Details bottom sheet (or equivalent accessible secondary surface); no five permanent equal-weight tabs. Save and export accessible via single clear action/menu, STL and GLB as choices. Do not lose features or bury critical validation errors.
- Collection is a separate view, not a permanent competing panel. Unsaved status is a subtle text state; do not silently lose user changes.

## Visual system
- Warm off-white #F6F4EF, stage #EAE7DF, ink #252722, secondary #656860, accent #414C3E used sparingly, line #DAD8D0 only when needed. Verify contrast, don't rely on color alone.
- Typography: restrained Japanese system sans, editorial title 24–30 px, body 14–16 px, supporting text 12–13 px. Generous spacing; 8 px base, 16–24 px section gutters; avoid all-caps except wordmark.
- Minimal visual chrome: no stack of outlined cards, heavy borders, pill badges, colorful icons, or equal-weight actions everywhere. One dominant action per state. Icon targets >=44x44 CSS px with accessible names. Respect safe areas and dynamic viewport.

## Geometry appearance
Do not conflate UI redesign with model geometry. First preserve current mesh and export correctness. Then separately improve default design with smooth intentional silhouette, defined rim and subtle fluting; optional presets must be real validated meshes. Never assert fit from nominal diameter alone or imply printability/watertightness without evidence.

## Acceptance and delivery
1. Capture real before/after screenshots at 390x844 and 430x932 CSS viewport, and at 320px width for overflow checks; include normal screen, details, export, keyboard or keyboard simulation, and error state. Use real rendered geometry. Label simulated vs real device screenshots.
2. Default screen must not contain five permanent tabs, three equally dominant export/save buttons, or a row of permanent suggestion chips. No horizontal page overflow; intentional scroll within history is okay.
3. User can rotate/zoom, send a mock prompt, inspect dimensions, edit material, check validation/history, save, export STL/GLB, and recover unsaved changes. Keep mock clearly labeled; no live API or public deployment.
4. Test with automated browser checks where available; verify exports are derived from currently selected validated model, mobile keyboard/safe area behavior, accessible names and focus handling. Report limitations.
5. Deliver a focused UI-only PR or commit on the existing work branch; attach screenshots and explain visual hierarchy changes. Do not merge independently. Visual approval is separate from Codex/CI code correctness. Do not describe a mockup or a passed build as proof of visual quality.

# FORM — visual direction v2

2026-12-07: The user judged the new editorial prototype direction to be close to the desired polished screen. This is a direction baseline, not final visual approval. The first and second app iterations are not acceptable visual baselines. This v2 replaces prior conflicting layout/color guidance. See [reference screenshot](docs/design-reference.html) (self-contained HTML, open locally; compressed screenshot, not functioning UI).

## Non-negotiable visual hierarchy

At 390×844 CSS px, reproduce the composition of the reference rather than merely removing controls:
- Header 68px: lowercase bold `form.` wordmark, 28px with tight tracking, small violet dot #7173FF. Collection and overflow line icons at right; no category name, badge, or permanent navigation tabs.
- Canvas occupies roughly 60% of the full viewport (flexible; shrink when keyboard opens). Full-width soft radial gradient from #F6F5F0 to #DEDED6; no card frame or grid by default. Inside canvas: OBJECT / 001 and V.01, a 43px normal-weight Georgia-style editorial project title (e.g. Spiral.), quiet 12px category/material subtitle. These are dynamic data, not fixed decorative text.
- Make the *actual selected mesh* the hero, occupying about 68% of viewport width and centered with room for its full silhouette. Use a neutral matte material preview, soft studio lighting, smooth normals, and subtle contact shadow; do not fake the model with an image or hide geometry defects. Support rotate/pinch zoom, camera reset, and shape-edit icon. Compact mm dimensions bottom-left, controls bottom-right, accessible names and 44px targets.
- Bottom studio dock: near-white #FAF9F6, approximately 22px horizontal padding. Small STUDIO NOTE label, conversation/history access, concise latest note in 15–16px Japanese text, roomy line-height. Main input is a distinctive near-black #252623 rounded 21px composer with a light circular 44px send action. Save/export is one subordinate action; status remains truthful.
- Secondary controls (shape, dimensions, materials, validation, version history, STL/GLB) in accessible sheets or separate collection view. No permanent chips, bordered button grids, or five equal tabs. Do not lose previous functionality.
- Ink #20211F, muted #6E7069, paper #FAF9F6, violet only as a restrained brand/focus accent; do not revert to a green-heavy interface. Keep contrast and keyboard focus visible.
- Preserve the existing model geometry, export units, data, and AI mock behavior during visual refactor. Do not change geometry to match screenshot; actual dimensions/material/selected color drive the displayed values. Improve default model aesthetics separately if needed.

## Acceptance
1. Capture actual rendered screenshots at 390×844 and 430×932, and check 320px width, short viewport, safe areas and keyboard. Compare the primary screen side-by-side with the v2 reference; report any deviation and reason. Do not use screenshots as actual production rendering.
2. Test touch rotation/pinch, keyboard input, focus, editing, mock send, saved versions, validation, STL/GLB exports and error recovery. No silent data loss; export currently selected validated geometry. Keep mock/error/unsaved indicators honest, without dominating the screen.
3. Maintain existing safety constraints: no paid API call or public deployment, no auto-printing, no arbitrary generated code, no secret exposure. CI and Codex run in parallel; do not independently merge.
4. Attach before/after screenshots to the existing PR, label Chromium emulation vs real iPhone, and keep visual approval separate from code/CI approval. No further feature expansion until the next UI revision is reviewed. This is not a final product acceptance.

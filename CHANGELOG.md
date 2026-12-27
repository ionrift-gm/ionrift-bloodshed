# Changelog

## [1.0.2] - 2026-12-27

- Reduced graphics memory usage on large maps and busy encounters.
- Cleared lingering token wounds when tokens are deleted from a scene.

## [1.0.1] - 2026-12-06

- Fixed a bug causing particles and floor stains to stop at cap, causing no new blood to be shed.
- Clearing scene blood now removes floor stains and token wounds on all connected players' screens.
- Prevented duplicate defeated-status toggles when healing NPCs in Pathfinder 2e.
- Simplified settings preview buttons and tightened settings and color override text.

## [1.0.0] - 2026-12-02

Initial public release on Foundry VTT.

- Large and bigger creatures shed fewer, heavier blood marks instead of fine spray.
- Improved movement smears.

## [0.2.0-ea.5] - 2026-11-29

- Freshly wounded combatants leave heavier directional blood smears from the site of injury that taper off over distance, rounds, and time, stopping when healed or rested.
- Dragging a creature at 0 HP across a short distance leaves a tapering floor smear.
- Scene stain history preserves strike marks and fresh wound smears ahead of older residual drips when a scene reaches its stain limit.
- Added a Blood Colors & Overrides window in module settings to customize blood and debris colors by creature type, mute creature groups, and inspect or clear token overrides across scenes.
- Replaced the Token Appearance blood toggle with a Blood & Debris selector supporting creature presets, custom fluid or shrapnel colors, and per-token disabling.

## [0.2.0-ea.4] - 2026-11-16

- Disabled desaturation filters on off-screen corpses and capped filter resolution to improve frame rates on tables with many defeated tokens.
- Entering water with dried wounds only updates wound state on clients with permission to modify the actor.

## [0.2.0-ea.3] - 2026-11-08

- Flying creatures no longer wash off blood stains or trail blood into water when crossing over water zones.
- Solid earth, stone, and metal elementals now shed dry shrapnel and surface scratches instead of skipping hit effects.
- Floor blood stains remain visible when token updates redraw the canvas.
- Healing to full health steps heavy wounds down to light dried scars, and Pathfinder 2e Treat Wounds checks clean wounds on the treated patient only when the check succeeds.

## [0.2.0-ea.2] - 2026-11-05

- Quick Setup world presets: Lightweight, Standard, and Cinematic.
- Per-player Effects Quality setting with a Reduced mode for lower-spec hardware.
- Built-in Performance Check in module settings to test effect frame times locally.
- Reduced floor stain graphics memory usage on large scenes.
- Faster scene saving when area attacks hit multiple tokens at once.
- Removed brief screen stall when the near-death heartbeat starts.
- Shoreline blood seepage in water zones now settles after 10 minutes instead of 40.

## [0.2.0-ea.1] - 2026-11-04

- Directional slash arcs, token wound scaling, and synchronized defeat overlays.
- Persistent token wounds that fade over time and clean up on healing or rest.
- Creature biology palettes and wounded movement trails across the canvas.
- Lethal blow splatter and wounds remain visible on defeated tokens.
- Hit-reaction token shake and non-overlapping wound placement on tokens.
- Blood dispersion, shoreline runoff, and wounded token leak effects in water zones.
- Healed wounds convert to dried battle stains that wash off when tokens soak in water.
- Near-death sensory state with crimson screen vignette and audio muffle for critically wounded characters.
- Camera screen shake, area-of-effect blast wave, and crimson damage vignette with settings previews.
- Combat splatter waits for Dice So Nice 3D dice rolls to finish before firing.
- Multi-level scene support for Foundry VTT v14 Levels.
- Automatic decal texture resolution scaling for large scenes.
- Intangible creature filtering and per-token splatter suppression toggle.

## v0.1.0

- Directional blood and fluid splatter bursts with persistent floor decals reactive to attack angles and damage types.
- System-agnostic HP loss detection alongside native D&D 5e damage hook integration.
- Creature biology palettes so oozes bleed in their own creature colour, constructs and skeletons shed dry debris, and incorporeal creatures do not bleed.
- Scene control button for GMs to clear splatter decals from the active scene.

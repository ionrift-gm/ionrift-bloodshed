# Changelog

## [0.2.0-ea.2] - 2026-11-05

### Added
- Effects Quality setting, chosen per player. Reduced drops the near-death blur and camera sway, halves screen shake, and keeps fewer droplets in the air at once. Floor stains still land the same as everyone else's.
- Performance Check in module settings. It plays a few seconds of test effects on your screen and reports frame times, so you can tell whether lag comes from Bloodshed or from the scene itself.
- Quick Setup presets for the world: Lightweight, Standard, and Cinematic.
- Bug reports sent from module settings now include Bloodshed's performance details.

### Fixed
- Large scenes no longer reserve hundreds of MB of graphics memory for floor stains. A 6600 x 7600 map drops from about 380 MB to under 100 MB.
- Area attacks that hit several tokens at once now save to the scene in one or two updates instead of one per token, which means less traffic for every connected player.
- The near-death heartbeat no longer stalls the screen briefly each time it starts.
- Blood seeping into water at a shoreline now settles after 10 minutes instead of 40, so the water layer stops redrawing sooner.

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

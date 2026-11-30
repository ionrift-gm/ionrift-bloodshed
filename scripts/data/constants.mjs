export const MODULE_ID = "ionrift-bloodshed";
export const MODULE_LABEL = "Bloodshed";
export const MODULE_TITLE = "Ionrift Bloodshed";

export const SETTINGS = {
    SPLATTER_ENABLED: "splatterEnabled",
    SPLATTER_INTENSITY: "splatterIntensity",
    MORE_BLOOD_ENABLED: "moreBloodEnabled",
    TOKEN_MARKS_ENABLED: "tokenMarksEnabled",
    DEATH_DESATURATION_ENABLED: "deathDesaturationEnabled",
    MOVEMENT_TRAILS_ENABLED: "movementTrailsEnabled",
    TOKEN_SHAKE_ENABLED: "tokenShakeEnabled",
    SCREEN_SHAKE_ENABLED: "screenShake",
    AOE_SHAKE_ENABLED: "aoeShake",
    DAMAGE_VIGNETTE_ENABLED: "damageVignette",
    NEAR_DEATH_SENSORY_ENABLED: "nearDeathSensory",
    SCREEN_SHAKE_RECIPIENT: "screenShakeRecipient",
    SCREEN_SHAKE_CLIENT: "screenShakeClient",
    DAMAGE_VIGNETTE_CLIENT: "damageVignetteClient",
    NEAR_DEATH_SENSORY_CLIENT: "nearDeathSensoryClient",
    PERFORMANCE_MODE: "performanceMode",
    BLOOD_PALETTE_OVERRIDES: "bloodPaletteOverrides"
};

export const PERFORMANCE_MODE = {
    FULL: "full",
    REDUCED: "reduced"
};

export const SHAKE_RECIPIENT = {
    OWNER_AND_GM: "ownerAndGm",
    EVERYONE: "everyone",
    GM_ONLY: "gmOnly"
};

export const FLAGS = {
    NO_SPLATTER: "noSplatter",
    BLOOD_OVERRIDE: "bloodOverride",
    BLOOD_COLOR: "bloodColor",
    SCENE_HISTORY: "history",
    ACTOR_WOUNDS: "tokenWounds"
};

export const SPLATTER_INTENSITY = {
    GROUNDED: "grounded",
    VISCERAL: "visceral",
    CINEMATIC: "cinematic",
    // Legacy aliases mapped gracefully
    SUBTLE: "subtle",
    MODERATE: "moderate",
    DRAMATIC: "dramatic"
};

export const SIZE_SCALES = {
    tiny: 0.5,
    sm: 0.8,
    med: 1.0,
    lg: 1.8,
    huge: 3.0,
    grg: 4.0
};

export const SHAKE_INTENSITY_FACTORS = {
    [SPLATTER_INTENSITY.GROUNDED]: 0.65,
    [SPLATTER_INTENSITY.SUBTLE]: 0.65,
    [SPLATTER_INTENSITY.VISCERAL]: 1.0,
    [SPLATTER_INTENSITY.MODERATE]: 1.0,
    [SPLATTER_INTENSITY.CINEMATIC]: 1.4,
    [SPLATTER_INTENSITY.DRAMATIC]: 1.4,
    standard: 1.0,
    punchy: 1.4
};

export const HIT_WEIGHT = {
    GRAZE: "graze",
    STANDARD: "standard",
    HEAVY: "heavy",
    CRITICAL: "critical"
};

export const TRAIL_STATE = {
    NONE: "none",
    FRESH: "fresh",
    BLOODIED: "bloodied",
    NEAR_DEATH: "neardeath",
    DOWNED: "downed"
};

export const MAX_DOWNED_DRAG_SQUARES = 6;

export const MAX_STAMPS_PER_SCENE = 1200;
export const MAX_ACTIVE_PARTICLES = 150;
export const MAX_HISTORY_EVENTS = 150;
export const MAX_ACTOR_WOUNDS = 12;
export const WORLD_TIME_DECAY_STEP_SECONDS = 7200;
export const PARTICLE_GRAVITY = 0.24;
export const SLICE_GROW_DURATION_MS = 220;
export const WATER_PLUME_DURATION_MS = 40000;
export const SHORE_RUNOFF_DURATION_MS = 36000;
export const SHORE_SEEPAGE_DURATION_MS = 600000;
export const MAX_ACTIVE_WATER_PLUMES = 90;
export const MAX_ACTIVE_SHORE_RUNOFFS = 48;
export const MAX_ACTIVE_SHORE_SEEPAGES = 36;
export const DEDUP_WINDOW_MS = 150;

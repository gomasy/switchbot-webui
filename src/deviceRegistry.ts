import type { Device, InfraredDevice } from "./types";

export type DeviceCategory =
  | "bot"
  | "plug"
  | "colorLight"
  | "rgbLight"
  | "ceilingLight"
  | "dualLight"
  | "light"
  | "curtain"
  | "roller"
  | "blindTilt"
  | "relay"
  | "relay2"
  | "lock"
  | "meter"
  | "motion"
  | "presence"
  | "contact"
  | "keypad"
  | "water"
  | "camera"
  | "motionCamera"
  | "doorbell"
  | "motionDoorbell"
  | "remote"
  | "hub"
  | "humidifier"
  | "humidifier2"
  | "vacuum"
  | "purifier"
  | "fan"
  | "circulatorFan"
  | "thermostat"
  | "garage"
  | "artFrame"
  | "weatherStation"
  | "companion"
  | "finderCard"
  | "sensorOnly"
  | "airConditioner"
  | "tv"
  | "speaker"
  | "waterHeater"
  | "unknown";

export type ControlKind =
  | "power"
  | "press"
  | "brightness"
  | "color"
  | "colorTemp"
  | "position"
  | "blindTilt"
  | "lock"
  | "vacuum"
  | "humidity"
  | "humidifier2"
  | "relayChannels"
  | "purifier"
  | "wind"
  | "thermostat"
  | "dualLight"
  | "motionDetection"
  | "artFrame"
  | "weatherText"
  | "lightEffect"
  | "companion";

interface CategoryInfo {
  icon: string;
  controls: ControlKind[];
}

const CATEGORIES: Record<DeviceCategory, CategoryInfo> = {
  bot: { icon: "🤖", controls: ["power", "press"] },
  plug: { icon: "🔌", controls: ["power"] },
  colorLight: {
    icon: "💡",
    controls: ["power", "brightness", "color", "colorTemp"],
  },
  // RGB-only strips and rope lights take setColor but no color temperature.
  rgbLight: { icon: "💡", controls: ["power", "brightness", "color"] },
  ceilingLight: { icon: "💡", controls: ["power", "brightness", "colorTemp"] },
  dualLight: { icon: "💡", controls: ["dualLight"] },
  light: { icon: "💡", controls: ["power", "brightness"] },
  curtain: { icon: "🪟", controls: ["position"] },
  roller: { icon: "🪟", controls: ["position"] },
  blindTilt: { icon: "🪟", controls: ["blindTilt"] },
  relay: { icon: "🔌", controls: ["power"] },
  // A 2PM wired to a roller blind reports a position and takes setPosition too.
  relay2: { icon: "🔌", controls: ["relayChannels", "position"] },
  lock: { icon: "🔒", controls: ["lock"] },
  meter: { icon: "🌡️", controls: [] },
  motion: { icon: "👁️", controls: [] },
  presence: { icon: "🚶", controls: [] },
  contact: { icon: "🚪", controls: [] },
  keypad: { icon: "🔢", controls: [] },
  water: { icon: "💧", controls: [] },
  camera: { icon: "📷", controls: [] },
  // Cameras whose motion detection the API can switch.
  motionCamera: { icon: "📷", controls: ["motionDetection"] },
  doorbell: { icon: "🔔", controls: [] },
  // Doorbells whose motion detection the API can switch.
  motionDoorbell: { icon: "🔔", controls: ["motionDetection"] },
  remote: { icon: "📱", controls: [] },
  hub: { icon: "📡", controls: [] },
  humidifier: { icon: "💧", controls: ["power", "humidity"] },
  humidifier2: { icon: "💧", controls: ["power", "humidifier2"] },
  vacuum: { icon: "🧹", controls: ["vacuum"] },
  purifier: { icon: "🌬️", controls: ["power", "purifier"] },
  fan: { icon: "🌀", controls: ["power"] },
  circulatorFan: { icon: "🌀", controls: ["power", "wind"] },
  thermostat: { icon: "🔥", controls: ["power", "thermostat"] },
  garage: { icon: "🚗", controls: ["power"] },
  artFrame: { icon: "🖼️", controls: ["artFrame"] },
  weatherStation: { icon: "🌤️", controls: ["weatherText"] },
  companion: { icon: "🐾", controls: ["companion"] },
  // Listed by the API, but with an empty status and no commands.
  finderCard: { icon: "💳", controls: [] },
  // Devices the API reports status for but accepts no commands from.
  sensorOnly: { icon: "📊", controls: [] },
  // Infrared remote types: their commands come from IrControls, not from here.
  airConditioner: { icon: "❄️", controls: [] },
  tv: { icon: "📺", controls: [] },
  speaker: { icon: "🔊", controls: [] },
  waterHeater: { icon: "🚿", controls: [] },
  // Unknown types likely have controllable power
  unknown: { icon: "📱", controls: ["power"] },
};

/** Robot vacuum models whose deviceType does not contain "vacuum". */
const VACUUM_MODELS = ["k10", "k11", "k20", "s10", "s20", "s30"];

/** Vacuums using startClean/pause rather than start/stop ("combo": the K10+ Pro Combo). */
const ADVANCED_VACUUM_MODELS = ["s10", "s20", "s30", "k20", "k11", "combo"];

/** Vacuums with a water base: only these mop, and wash and dry their own mop. */
const MOPPING_VACUUM_MODELS = ["s10", "s20", "s30"];

/** Only the S30 also empties its dustbin through selfClean. */
const DUSTBIN_VACUUM_MODELS = ["s30"];

/** Only the addressable lights document setLightEffect. */
const LIGHT_EFFECT_MODELS = ["rgbic", "outdoor lights"];

function matchesModel(deviceType: string, models: string[]): boolean {
  const dt = deviceType.toLowerCase();
  return models.some((model) => dt.includes(model));
}

/**
 * deviceType substrings mapped to a category. The first match wins, so a name
 * containing another's ("Blind Tilt" contains "blind") must come first.
 */
const CATEGORY_PATTERNS: [string[], DeviceCategory][] = [
  [["thermostat"], "thermostat"],
  // The Outdoor Meter reports itself as WoIOSensor, with no "meter" in sight.
  [["meter", "thermo", "woiosensor"], "meter"],
  [["presence sensor"], "presence"],
  [["motion"], "motion"],
  [["contact"], "contact"],
  [["keypad"], "keypad"],
  [["video doorbell"], "motionDoorbell"],
  [["doorbell"], "doorbell"],
  [["water detector", "water leak"], "water"],
  [["solar pan/tilt cam"], "motionCamera"],
  // The Outdoor Pan/Tilt Cam 3K reports itself as "Outdoor PTC 3K".
  [["cam", "ptc"], "camera"],
  [["remote"], "remote"],
  [["hub"], "hub"],
  [["bot"], "bot"],
  [["garage door"], "garage"],
  [["plug"], "plug"],
  [["relay switch 2pm"], "relay2"],
  [["relay switch"], "relay"],
  [["rgbicww ceiling light"], "dualLight"],
  [["ceiling light"], "ceilingLight"],
  // RGBIC without the trailing WW has no white channel, so no color temperature.
  [["rgbicww"], "colorLight"],
  [["neon"], "rgbLight"],
  [["strip light 3"], "colorLight"],
  [["strip"], "rgbLight"],
  [["color bulb", "floor lamp", "outdoor lights"], "colorLight"],
  [["bulb", "light", "lamp"], "light"],
  [["roller shade"], "roller"],
  [["blind tilt"], "blindTilt"],
  [["curtain", "blind"], "curtain"],
  [["lock"], "lock"],
  [["climate panel", "mindclip"], "sensorOnly"],
  // The evaporative "Humidifier2" takes a different setMode payload.
  [["humidifier2"], "humidifier2"],
  [["humidifier"], "humidifier"],
  [["purifier"], "purifier"],
  // The Standing Circulator Fan reports itself as "Standing Fan".
  [["circulator", "standing fan"], "circulatorFan"],
  [["fan"], "fan"],
  [["art frame"], "artFrame"],
  [["weather station", "weatherstation"], "weatherStation"],
  [["kata"], "companion"],
  [["finder card"], "finderCard"],
  [["air conditioner"], "airConditioner"],
  [["speaker"], "speaker"],
  [["water heater"], "waterHeater"],
  [["tv", "iptv", "streamer", "set top box", "dvd", "projector"], "tv"],
];

export function getCategory(deviceType: string | undefined): DeviceCategory {
  if (!deviceType) return "unknown";
  const dt = deviceType.toLowerCase();
  // Check vacuum before bot ("Robot Vacuum Cleaner" partially matches "bot")
  if (dt.includes("vacuum") || matchesModel(dt, VACUUM_MODELS)) return "vacuum";
  for (const [patterns, category] of CATEGORY_PATTERNS) {
    if (patterns.some((p) => dt.includes(p))) return category;
  }
  return "unknown";
}

export function getDeviceIcon(deviceType: string | undefined): string {
  return CATEGORIES[getCategory(deviceType)].icon;
}

export function getControls(deviceType: string): ControlKind[] {
  // The devices listed without a type (a camera, a doorbell monitor) take no commands.
  if (!deviceType) return [];
  const controls = CATEGORIES[getCategory(deviceType)].controls;
  return matchesModel(deviceType, LIGHT_EFFECT_MODELS)
    ? [...controls, "lightEffect"]
    : controls;
}

export function isHub(deviceType: string): boolean {
  return getCategory(deviceType) === "hub";
}

/** Whether turnOn/turnOff drive this device; on a dual light they switch both channels. */
export function hasPowerCommand(deviceType: string): boolean {
  return getControls(deviceType).some((c) => c === "power" || c === "dualLight");
}

export interface VacuumProfile {
  start: string;
  stop: string;
  /** True for the startClean generation, which also accepts setVolume. */
  advanced: boolean;
  /** Cleaning modes accepted by startClean; empty for the start/stop models. */
  modes: string[];
  /** Whether startClean takes a mop moisture level. */
  mopping: boolean;
  /** i18n keys of the selfClean modes; mode n is at index n - 1. */
  selfCleanModes: string[];
}

const SELF_CLEAN_MODES = ["control.washMop", "control.dryMop", "control.stop"];

/** The command set this vacuum model understands. */
export function getVacuumProfile(deviceType: string): VacuumProfile {
  if (!matchesModel(deviceType, ADVANCED_VACUUM_MODELS)) {
    // The older models take no parameters; suction is set separately.
    return {
      start: "start",
      stop: "stop",
      advanced: false,
      modes: [],
      mopping: false,
      selfCleanModes: [],
    };
  }
  const mopping = matchesModel(deviceType, MOPPING_VACUUM_MODELS);
  return {
    start: "startClean",
    stop: "pause",
    advanced: true,
    // The water-base models mop in the same pass; the others swap in a mop.
    modes: mopping ? ["sweep", "sweep_mop"] : ["sweep", "mop"],
    mopping,
    selfCleanModes: !mopping
      ? []
      : matchesModel(deviceType, DUSTBIN_VACUUM_MODELS)
        ? [...SELF_CLEAN_MODES, "control.emptyDustbin"]
        : SELF_CLEAN_MODES,
  };
}

/** Extra lock commands beyond lock/unlock that this model accepts. */
export function getLockCommands(deviceType: string): string[] {
  const dt = deviceType.toLowerCase();
  // Lock Lite has no deadbolt, and the Vision models expose passcodes instead.
  if (dt.includes("lite") || dt.includes("vision")) return [];
  const commands = ["deadbolt"];
  // Only the Matter-enabled Pro documents the EU night latch.
  if (dt.includes("wifi")) commands.push("nightLatchUnlock");
  return commands;
}

/** Presets for setLightEffect; the index is the effectId. */
export const LIGHT_EFFECTS = [
  "romance",
  "vitality",
  "heartthrob",
  "party",
  "dynamic",
  "mystery",
  "lightning",
  "rock",
  "starlight",
  "valentine",
  "dream",
  "alarm",
  "fireworks",
  "waves",
  "christmas",
  "rainbow",
  "game",
  "halloween",
  "meditation",
  "starlitSky",
  "sleep",
  "film",
  "sunrise",
  "sunset",
  "newYear",
  "cherryBlossom",
] as const;

export interface Choice<T> {
  value: T;
  /** i18n key for the label. */
  key: string;
}

/** The `mode` integers of these categories, in display order. */
export const NUMERIC_MODES = {
  purifier: [
    { value: 1, key: "purifier.normal" },
    { value: 2, key: "purifier.auto" },
    { value: 3, key: "purifier.sleep" },
    { value: 4, key: "purifier.pet" },
  ],
  humidifier2: [
    { value: 4, key: "humid.level1" },
    { value: 3, key: "humid.level2" },
    { value: 2, key: "humid.level3" },
    { value: 1, key: "humid.level4" },
    { value: 5, key: "humid.target" },
    { value: 6, key: "humid.sleep" },
    { value: 7, key: "humid.auto" },
    { value: 8, key: "humid.drying" },
  ],
  thermostat: [
    { value: 0, key: "thermo.schedule" },
    { value: 1, key: "thermo.manual" },
    { value: 2, key: "thermo.off" },
    { value: 3, key: "thermo.eco" },
    { value: 4, key: "thermo.comfort" },
    { value: 5, key: "thermo.boost" },
  ],
} satisfies Partial<Record<DeviceCategory, Choice<number>[]>>;

export interface FanProfile {
  modes: Choice<string>[];
  nightLight: Choice<string>[];
}

/** Wind modes and nightlight levels differ between circulator fan generations. */
export function getFanProfile(deviceType: string): FanProfile {
  const modes = [
    { value: "direct", key: "wind.direct" },
    { value: "natural", key: "wind.natural" },
    { value: "sleep", key: "wind.sleep" },
  ];
  // The 2 Pro replaced the ultra-quiet mode with a hurricane mode, and
  // renumbered its nightlight levels.
  if (deviceType.toLowerCase().includes("2 pro")) {
    return {
      modes: [...modes, { value: "hurricane", key: "wind.hurricane" }],
      nightLight: [
        { value: "off", key: "common.off" },
        { value: "0", key: "wind.bright" },
        { value: "1", key: "wind.soft" },
      ],
    };
  }
  return {
    modes: [...modes, { value: "baby", key: "wind.baby" }],
    nightLight: [
      { value: "off", key: "common.off" },
      { value: "1", key: "wind.bright" },
      { value: "2", key: "wind.dim" },
    ],
  };
}

/** `setPosition`'s parameter: "index,mode,position" for curtains, else a percentage. */
export function formatPosition(
  category: DeviceCategory,
  position: number,
): string {
  return category === "curtain" ? `0,ff,${position}` : `${position}`;
}

/** The control layout an infrared remote gets; coarser than the icon categories. */
export type RemoteKind =
  | "airConditioner"
  | "tv"
  | "player"
  | "light"
  | "fan"
  | "others"
  | "unknown";

export interface RemoteProfile {
  kind: RemoteKind;
  /** A DIY remote has only the buttons its owner recorded. */
  diy: boolean;
}

/** remoteType substrings mapped to a remote kind; the first match wins. */
const REMOTE_PATTERNS: [string[], RemoteKind][] = [
  [["air conditioner"], "airConditioner"],
  [["tv", "iptv", "streamer", "set top box"], "tv"],
  [["dvd", "speaker", "projector"], "player"],
  [["fan"], "fan"],
  [["light"], "light"],
];

export function getRemoteProfile(remoteType: string): RemoteProfile {
  const rt = remoteType.toLowerCase();
  // "Others" has no command set, just names the user types.
  if (rt === "others") return { kind: "others", diy: false };
  const diy = rt.startsWith("diy");
  for (const [patterns, kind] of REMOTE_PATTERNS) {
    if (patterns.some((p) => rt.includes(p))) return { kind, diy };
  }
  return { kind: "unknown", diy };
}

export function getTypeLabel(device: Device | InfraredDevice): string {
  return "remoteType" in device ? device.remoteType : device.deviceType;
}

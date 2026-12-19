export interface Device {
  deviceId: string;
  deviceName: string;
  /** "" for the cameras and doorbell monitors listed without a type. */
  deviceType: string;
  enableCloudService: boolean;
  hubDeviceId: string;
}

export interface InfraredDevice {
  deviceId: string;
  deviceName: string;
  remoteType: string;
  hubDeviceId: string;
}

export interface DeviceStatus {
  deviceId: string;
  deviceType: string;
  hubDeviceId: string;
  /** On/off state; `normalizeDeviceStatus` moves a metering device's watts to `weight`. */
  power?: string;
  temperature?: number;
  humidity?: number;
  /** A percentage on lights, but "bright"/"dim" on motion and contact sensors. */
  brightness?: number | string;
  color?: string;
  colorTemperature?: number;
  voltage?: number;
  weight?: number;
  electricityOfDay?: number;
  electricCurrent?: number;
  /** Daily consumption in watt-minutes, reported by the metering relays/plugs. */
  usedElectricity?: number;
  status?: number;
  waterDetected?: boolean;
  switchStatus?: number;
  switch1Status?: number;
  switch2Status?: number;
  /** Garage Door Opener's switch state, inverted: 0 is on, 1 is off. */
  doorStatus?: number;
  online?: boolean;
  battery?: number;
  version?: string;
  lockState?: string;
  doorState?: string;
  moveDetected?: boolean;
  /** Presence Sensor's own detection flag; `normalizeDeviceStatus` folds `detected` into it. */
  Detected?: boolean;
  openState?: string;
  slidePosition?: number;
  /** Blind Tilt's opening direction, which its setPosition parameter needs. */
  direction?: string;
  calibrate?: boolean;
  moving?: boolean;
  nebulizationEfficiency?: number;
  workingStatus?: string;
  taskType?: string;
  onlineStatus?: string;
  chargingStatus?: string;
  waterBaseBattery?: number;
  CO2?: number;
  lightLevel?: number;
  /** A device-specific integer, but a string on circulator fans and companions. */
  mode?: number | string;
  fanSpeed?: number;
  nightStatus?: string;
  oscillation?: string;
  verticalOscillation?: string;
  childLock?: boolean | number | string;
  drying?: boolean;
  filterElement?: { effectiveUsageHours?: number; usedHours?: number };
  /** Relay Switch 2PM in roller-blind mode. */
  position?: number;
  isStuck?: string;
  /** RGBICWW Ceiling Light's two independently controlled light channels. */
  mainLightPower?: string;
  mainLightBrightness?: number;
  mainLightColorTemp?: number;
  colorLightPower?: string;
  colorLightBrightness?: number;
  colorLightRGB?: string;
  /** The newer cameras' last snapshot; an empty object when there is none. */
  latestImage?: { imageUrl?: string; expireAt?: number };
  [key: string]: unknown;
}

export interface Scene {
  sceneId: string;
  sceneName: string;
}

export type ToastType = "success" | "error";
export type ToastFn = (message: string, type: ToastType) => void;

export interface ApiResponse<T> {
  statusCode: number;
  body: T;
  message: string;
}

export interface DeviceListBody {
  deviceList: Device[];
  infraredRemoteList: InfraredDevice[];
}

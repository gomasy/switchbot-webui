import { useEffect, useRef } from "react";
import { getCategory } from "./deviceRegistry";
import { normalizeDeviceStatus } from "./status";
import type { DeviceStatus } from "./types";

/** A subset of DeviceStatus derived from a webhook, always carrying deviceId. */
export type StatusUpdate = Partial<DeviceStatus> & { deviceId: string };

/** Fields carried straight across from the webhook when present, by type. */
const NUMBER_FIELDS = [
  "temperature",
  "humidity",
  "battery",
  "brightness",
  "colorTemperature",
  "slidePosition",
  "nebulizationEfficiency",
  "switchStatus",
  "switch1Status",
  "switch2Status",
  "doorStatus",
  "CO2",
  "lightLevel",
  "fanSpeed",
  "position",
  "waterBaseBattery",
  "colorLightBrightness",
];
const STRING_FIELDS = [
  "deviceType",
  "color",
  "openState",
  "workingStatus",
  "taskType",
  "onlineStatus",
  "lockState",
  "doorState",
  "direction",
  "nightStatus",
  "oscillation",
  "verticalOscillation",
  "chargingStatus",
  "isStuck",
];
const BOOLEAN_FIELDS = ["moveDetected", "drying", "calibrate", "moving", "online"];
/** Fields the API reports in more than one shape, so they are copied as-is. */
const ANY_FIELDS = ["mode", "childLock"];
/** Webhook names for fields the status API spells differently. */
const RENAMED_FIELDS: [string, string][] = [
  ["colorLightPowerState", "colorLightPower"],
  ["colorLightColor", "colorLightRGB"],
];
/** A dual light's main channel: plain light names in webhooks, mainLight* in the status API. */
const MAIN_LIGHT_FIELDS: [string, string][] = [
  ["power", "mainLightPower"],
  ["brightness", "mainLightBrightness"],
  ["colorTemperature", "mainLightColorTemp"],
];

/** Map a webhook `context` onto DeviceStatus; null when the device can't be identified. */
export function normalizeWebhook(ctx: Record<string, unknown>): StatusUpdate | null {
  const deviceId = typeof ctx.deviceMac === "string" ? ctx.deviceMac : null;
  if (!deviceId) return null;

  const out: StatusUpdate = { deviceId };
  const sink = out as Record<string, unknown>;

  for (const field of NUMBER_FIELDS) {
    if (typeof ctx[field] === "number") sink[field] = ctx[field];
  }
  for (const field of STRING_FIELDS) {
    if (typeof ctx[field] === "string") sink[field] = ctx[field];
  }
  for (const field of BOOLEAN_FIELDS) {
    if (typeof ctx[field] === "boolean") sink[field] = ctx[field];
  }
  for (const field of ANY_FIELDS) {
    const value = ctx[field];
    if (value !== undefined && value !== null) sink[field] = value;
  }
  for (const [from, to] of RENAMED_FIELDS) {
    if (ctx[from] !== undefined) sink[to] = ctx[from];
  }

  // Prefer powerState; a numeric power is a wattage, left to normalizeDeviceStatus.
  const power = ctx.powerState !== undefined ? ctx.powerState : ctx.power;
  if (typeof power === "string" || typeof power === "number") sink.power = power;

  // After `power` is resolved: the main light's state arrives as powerState.
  if (getCategory(out.deviceType) === "dualLight") {
    for (const [from, to] of MAIN_LIGHT_FIELDS) {
      if (sink[from] !== undefined) {
        sink[to] = sink[from];
        delete sink[from];
      }
    }
  }

  if (typeof ctx.detectionState === "number") {
    out.waterDetected = ctx.detectionState === 1;
  } else if (typeof ctx.detectionState === "string") {
    const detected = ctx.detectionState === "DETECTED";
    const category = getCategory(out.deviceType);
    // The Presence Sensor's status API calls occupancy Detected; elsewhere this is motion.
    if (category === "presence") out.Detected = detected;
    // The Solar Pan/Tilt Cam never reports NOT_DETECTED; don't latch motion.
    else if (category !== "motionCamera") out.moveDetected = detected;
  }

  return normalizeDeviceStatus(out);
}

const MAX_BACKOFF_MS = 30_000;

/** Keep a WebSocket to `/ws` open while `enabled`, reconnecting with exponential backoff. */
export function useRealtime(
  enabled: boolean,
  onUpdate: (update: StatusUpdate) => void,
  onReconnect: () => void,
): void {
  const onUpdateRef = useRef(onUpdate);
  const onReconnectRef = useRef(onReconnect);
  onUpdateRef.current = onUpdate;
  onReconnectRef.current = onReconnect;

  useEffect(() => {
    if (!enabled) return;

    let socket: WebSocket | null = null;
    let stopped = false;
    let attempt = 0;
    let timer: number | undefined;
    let needsResync = false;

    const connect = () => {
      if (stopped) return;
      const proto = location.protocol === "https:" ? "wss" : "ws";
      // Bind to this socket so a late event from a replaced one can't close its successor.
      const ws = new WebSocket(`${proto}://${location.host}/ws`);
      socket = ws;

      ws.onopen = () => {
        // Events were dropped while disconnected, so re-read every status.
        if (needsResync) onReconnectRef.current();
        needsResync = false;
        attempt = 0;
      };
      ws.onmessage = (ev) => {
        try {
          const update = normalizeWebhook(JSON.parse(ev.data));
          if (update) onUpdateRef.current(update);
        } catch {
          // Ignore malformed frames.
        }
      };
      ws.onclose = () => {
        if (stopped) return;
        needsResync = true;
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
        attempt += 1;
        // Jitter, so clients dropped together by a restart don't reconnect in lockstep.
        timer = window.setTimeout(connect, delay * (0.5 + Math.random() * 0.5));
      };
      ws.onerror = () => ws.close();
    };

    connect();

    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      socket?.close();
    };
  }, [enabled]);
}

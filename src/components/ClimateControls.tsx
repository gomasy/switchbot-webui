import { useEffect, useState } from "react";
import { getFanProfile, NUMERIC_MODES, type Choice } from "../deviceRegistry";
import { t } from "../i18n";
import { flagOf } from "../status";
import type { DeviceStatus } from "../types";
import {
  ControlSection,
  SegmentControl,
  Slider,
  ToggleRow,
  type PanelProps,
} from "./controls";

/** The mode integer the API reports, or undefined when it reports a string. */
function numericMode(status: DeviceStatus | null): number | undefined {
  return typeof status?.mode === "number" ? status.mode : undefined;
}

const toOptions = <T,>(choices: Choice<T>[]) =>
  choices.map(({ value, key }) => ({ value, label: t(key) }));

const purifierFanGears = () =>
  [
    { value: 1, label: "1" },
    { value: 2, label: "2" },
    { value: 3, label: "3" },
  ] as const;

/** Air Purifier: mode, and a fan level the API only accepts in normal mode. */
export function PurifierControls({ status, send, sending }: PanelProps) {
  const [fanGear, setFanGear] = useState(1);
  const mode = numericMode(status);

  const sendMode = (next: number, gear = fanGear) =>
    send("setMode", next === 1 ? { mode: 1, fanGear: gear } : { mode: next });

  return (
    <>
      <ControlSection title={t("control.mode")}>
        <SegmentControl
          options={toOptions(NUMERIC_MODES.purifier)}
          value={mode}
          onSelect={sendMode}
          disabled={sending}
        />
      </ControlSection>
      {mode === 1 && (
        <ControlSection title={t("control.fanSpeed")}>
          <SegmentControl
            options={purifierFanGears()}
            value={fanGear}
            onSelect={(gear) => {
              setFanGear(gear);
              sendMode(1, gear);
            }}
            disabled={sending}
          />
        </ControlSection>
      )}
      <ToggleRow
        title={t("control.childLock")}
        on={flagOf(status?.childLock)}
        onSelect={(on) => send("setChildLock", on ? 1 : 0)}
        disabled={sending}
      />
    </>
  );
}

/** Humidifier2's mode that uses the target humidity. */
const HUMIDITY_MODE = 5;

export function Humidifier2Controls({ status, send, sending }: PanelProps) {
  const [target, setTarget] = useState(50);
  const mode = numericMode(status);

  const sendMode = (next: number) =>
    send("setMode", { mode: next, targetHumidify: target });

  return (
    <>
      <ControlSection title={t("control.mode")}>
        <SegmentControl
          options={toOptions(NUMERIC_MODES.humidifier2)}
          value={mode}
          onSelect={sendMode}
          disabled={sending}
        />
      </ControlSection>
      {mode === HUMIDITY_MODE && (
        <ControlSection>
          <Slider
            label={t("control.targetHumidity")}
            valueLabel={`${target}%`}
            min={0}
            max={100}
            value={target}
            disabled={sending}
            onChange={setTarget}
            onCommit={() => sendMode(HUMIDITY_MODE)}
          />
        </ControlSection>
      )}
      <ToggleRow
        title={t("control.childLock")}
        on={flagOf(status?.childLock)}
        onSelect={(on) => send("setChildLock", on)}
        disabled={sending}
      />
    </>
  );
}

// Mode 2 (off) is left to turnOff.
const THERMOSTAT_MODES = NUMERIC_MODES.thermostat.filter((m) => m.value !== 2);

export function ThermostatControls({ status, send, sending }: PanelProps) {
  const [temperature, setTemperature] = useState(20);
  const mode = numericMode(status);

  useEffect(() => {
    if (typeof status?.temperature === "number")
      setTemperature(Math.round(status.temperature));
  }, [status?.temperature]);

  return (
    <>
      <ControlSection title={t("control.mode")}>
        <SegmentControl
          options={toOptions(THERMOSTAT_MODES)}
          value={mode}
          onSelect={(next) => send("setMode", next)}
          disabled={sending}
        />
      </ControlSection>
      <ControlSection>
        <Slider
          label={t("control.temperature")}
          valueLabel={`${temperature}°C`}
          min={4}
          max={35}
          value={temperature}
          disabled={sending}
          onChange={setTemperature}
          onCommit={() => send("setManualModeTemperature", temperature)}
        />
      </ControlSection>
    </>
  );
}

/** Circulator fans: wind mode, stepless speed, oscillation and a nightlight. */
export function WindControls({
  deviceType,
  status,
  send,
  sending,
}: PanelProps & { deviceType: string }) {
  const [speed, setSpeed] = useState(1);
  const profile = getFanProfile(deviceType);
  const mode = typeof status?.mode === "string" ? status.mode : undefined;

  useEffect(() => {
    if (typeof status?.fanSpeed === "number") setSpeed(status.fanSpeed);
  }, [status?.fanSpeed]);

  return (
    <>
      <ControlSection title={t("control.mode")}>
        <SegmentControl
          options={toOptions(profile.modes)}
          value={mode}
          onSelect={(next) => send("setWindMode", next)}
          disabled={sending}
        />
      </ControlSection>
      <ControlSection>
        <Slider
          label={t("control.fanSpeed")}
          valueLabel={`${speed}`}
          min={1}
          max={100}
          value={speed}
          disabled={sending}
          onChange={setSpeed}
          onCommit={() => send("setWindSpeed", speed)}
        />
      </ControlSection>
      <ToggleRow
        title={t("status.oscillation")}
        on={flagOf(status?.oscillation)}
        onSelect={(on) => send("setOscillation", on ? "on" : "off")}
        disabled={sending}
      />
      <ToggleRow
        title={t("status.verticalOscillation")}
        on={flagOf(status?.verticalOscillation)}
        onSelect={(on) => send("setVerticalOscillation", on ? "on" : "off")}
        disabled={sending}
      />
      <ControlSection title={t("control.nightLight")}>
        <SegmentControl
          options={toOptions(profile.nightLight)}
          value={status?.nightStatus}
          onSelect={(next) => send("setNightLightMode", next)}
          disabled={sending}
        />
      </ControlSection>
    </>
  );
}

import { useEffect } from "react";
import { getDeviceIcon, getTypeLabel, hasPowerCommand } from "../deviceRegistry";
import { useLiveStatus, useSendCommand } from "../hooks";
import { tFmt } from "../i18n";
import { formatStatusSummary, isAnyPowerOn } from "../status";
import type { Device, DeviceStatus, InfraredDevice, ToastFn } from "../types";

interface Props {
  device: Device | InfraredDevice;
  isInfrared: boolean;
  externalStatus?: DeviceStatus | null;
  /** Re-fetches the status whenever it changes. */
  refreshSignal: number;
  onClick: () => void;
  onToast: ToastFn;
}

export function DeviceCard({
  device,
  isInfrared,
  externalStatus,
  refreshSignal,
  onClick,
  onToast,
}: Props) {
  const { status, applyLocal, refresh } = useLiveStatus(device, externalStatus);
  const { send } = useSendCommand(device.deviceId, onToast);

  useEffect(() => {
    // On failure the card keeps its last known status, without a toast.
    if (!isInfrared) refresh();
  }, [device.deviceId, isInfrared, refreshSignal, refresh]);

  // "partial" counts as on, so the toggle turns everything off.
  const isOn = isAnyPowerOn(status);

  const handleToggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const command = isOn ? "turnOff" : "turnOn";
    const newPower = command === "turnOn" ? "on" : "off";
    if (await send(command)) {
      applyLocal({ power: newPower });
      onToast(`${device.deviceName}: ${newPower.toUpperCase()}`, "success");
    }
  };

  const typeLabel = getTypeLabel(device);
  const canToggle = !isInfrared && hasPowerCommand(typeLabel);
  const statusText = isInfrared ? typeLabel : formatStatusSummary(status);
  const battery = status?.battery;
  const lowBattery = typeof battery === "number" && battery <= 20;

  return (
    <div
      className="device-card"
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        // Ignore key presses on the nested toggle.
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <div className="device-card-icon">{getDeviceIcon(typeLabel)}</div>
      <div className="device-card-name">{device.deviceName}</div>
      {lowBattery && <span className="battery-badge">🪫 {battery}%</span>}
      <div className="device-card-status">{statusText}</div>
      {canToggle && (
        // Not a <label> with a checkbox: that fires the handler twice.
        <button
          type="button"
          className="toggle device-card-toggle"
          role="switch"
          aria-checked={isOn}
          aria-label={tFmt("device.togglePower", { name: device.deviceName })}
          onClick={handleToggle}
        >
          <span className="toggle-slider" />
        </button>
      )}
    </div>
  );
}

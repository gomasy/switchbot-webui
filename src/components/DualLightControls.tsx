import { useEffect, useState } from "react";
import { t } from "../i18n";
import { deviceColorToHex, flagOf, hexToDeviceColor, isAnyPowerOn } from "../status";
import {
  ColorInput,
  ColorTempSlider,
  ControlSection,
  OnOffButtons,
  PowerToggle,
  Slider,
  type PanelProps,
} from "./controls";

/**
 * RGBICWW Ceiling Light, which drives a white main light and a color accent
 * light independently. Its overall `power` reads "partial" when only one of
 * the two is on, so the master toggle turns everything off in that case.
 */
export function DualLightControls({ status, send, sending }: PanelProps) {
  const [mainBrightness, setMainBrightness] = useState(100);
  const [mainColorTemp, setMainColorTemp] = useState(3500);
  const [colorBrightness, setColorBrightness] = useState(100);
  const [color, setColor] = useState("#ffffff");

  useEffect(() => {
    if (!status) return;
    if (typeof status.mainLightBrightness === "number")
      setMainBrightness(status.mainLightBrightness);
    if (typeof status.mainLightColorTemp === "number")
      setMainColorTemp(status.mainLightColorTemp);
    if (typeof status.colorLightBrightness === "number")
      setColorBrightness(status.colorLightBrightness);
    if (status.colorLightRGB) setColor(deviceColorToHex(status.colorLightRGB));
  }, [status]);

  return (
    <>
      <PowerToggle
        on={status?.power === "on"}
        onToggle={() => send(isAnyPowerOn(status) ? "turnOff" : "turnOn")}
        disabled={sending}
      />

      <ControlSection title={t("control.mainLight")}>
        <OnOffButtons
          on={flagOf(status?.mainLightPower)}
          onSelect={(on) => send(on ? "turnOnMainLight" : "turnOffMainLight")}
          disabled={sending}
        />
        <Slider
          label={t("control.brightness")}
          valueLabel={`${mainBrightness}%`}
          min={1}
          max={100}
          value={mainBrightness}
          disabled={sending}
          onChange={setMainBrightness}
          onCommit={() => send("setMainLightBrightness", mainBrightness)}
        />
        <ColorTempSlider
          value={mainColorTemp}
          disabled={sending}
          onChange={setMainColorTemp}
          onCommit={() => send("setMainLightColorTemp", mainColorTemp)}
        />
      </ControlSection>

      <ControlSection title={t("control.colorLight")}>
        <OnOffButtons
          on={flagOf(status?.colorLightPower)}
          onSelect={(on) => send(on ? "turnOnColorLight" : "turnOffColorLight")}
          disabled={sending}
        />
        <Slider
          label={t("control.brightness")}
          valueLabel={`${colorBrightness}%`}
          min={1}
          max={100}
          value={colorBrightness}
          disabled={sending}
          onChange={setColorBrightness}
          onCommit={() => send("setColorLightBrightness", colorBrightness)}
        />
        <ColorInput
          value={color}
          onChange={setColor}
          onCommit={() => send("setColorLightRGB", hexToDeviceColor(color))}
        />
      </ControlSection>
    </>
  );
}

import { useCallback, useEffect, useRef, useState } from "react";
import { getDeviceStatus, sendCommand, UnauthorizedError } from "./api";
import { t, tFmt } from "./i18n";
import { readStorage, writeStorage } from "./storage";
import type {
  Device,
  DeviceStatus,
  InfraredDevice,
  ToastFn,
  ToastType,
} from "./types";

export interface Toast {
  id: number;
  message: string;
  type: ToastType;
}

export function useToasts() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const nextId = useRef(0);

  const addToast = useCallback<ToastFn>((message, type) => {
    const id = ++nextId.current;
    setToasts((prev) => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
    }, 3000);
  }, []);

  return { toasts, addToast };
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Close on Escape or back, lock scrolling and trap focus. Attach the ref to the dialog. */
export function useModalClose(close: () => void) {
  const closeRef = useRef(close);
  closeRef.current = close;
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    document.body.classList.add("modal-open");
    history.pushState({ modal: true }, "");
    const previouslyFocused = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();

    let popped = false;
    const onPop = () => {
      popped = true;
      closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const items = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
        (el) => el.offsetParent !== null,
      );
      const first = items[0] ?? dialog;
      const last = items[items.length - 1] ?? dialog;
      const active = document.activeElement;
      if (!dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("popstate", onPop);
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.classList.remove("modal-open");
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("keydown", onKey);
      previouslyFocused?.focus?.();
      if (!popped) history.back();
    };
  }, []);

  return dialogRef;
}

export function useSendCommand(deviceId: string, onToast: ToastFn) {
  const [sending, setSending] = useState(false);
  // A ref, since two clicks in one tick would both see stale state.
  const inFlight = useRef(false);

  const send = async (
    command: string,
    parameter: unknown = "default",
    commandType = "command",
  ): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setSending(true);
    try {
      const res = await sendCommand(deviceId, command, parameter, commandType);
      if (res.statusCode === 100) return true;
      onToast(tFmt("common.error", { message: res.message }), "error");
    } catch (e) {
      // Unauthorized is handled globally; avoid a misleading failure toast.
      if (!(e instanceof UnauthorizedError)) {
        onToast(t("common.commandFailed"), "error");
      }
    } finally {
      inFlight.current = false;
      setSending(false);
    }
    return false;
  };

  return { sending, send };
}

/** `superseded`: unmounted or overtaken, so the caller must leave its state alone. */
export type RefreshResult = "ok" | "failed" | "unauthorized" | "superseded";

export interface LiveStatus {
  status: DeviceStatus | null;
  /** Compare across an await to detect a realtime update. */
  version: () => number;
  /** An optimistic change, held until a newer fetch overtakes it. */
  applyLocal: (fields: Partial<DeviceStatus>) => void;
  /** Re-read the status, keeping changes made while in flight. Stable across renders. */
  refresh: () => Promise<RefreshResult>;
}

/** A field written outside a fetch, and the version at which that happened. */
interface FieldChange {
  version: number;
  value: unknown;
}

/**
 * A status written by fetches, webhooks and optimistic edits. Non-fetch writes are
 * versioned per field, so a fetch already in flight cannot revert them.
 */
export function useLiveStatus(
  device: Device | InfraredDevice,
  externalStatus?: DeviceStatus | null,
): LiveStatus {
  const [status, setStatus] = useState<DeviceStatus | null>(null);
  const versionRef = useRef(0);
  const changes = useRef<Record<string, FieldChange>>({});
  // Present at mount: shown at once, but the first fetch may replace it.
  const initialExternal = useRef(externalStatus);
  const deviceRef = useRef(device);
  deviceRef.current = device;

  // Realtime updates are partial; the identity fields cover the unfetched case.
  const merge = useCallback((fields: Partial<DeviceStatus>) => {
    const d = deviceRef.current;
    setStatus((prev) => ({
      deviceId: d.deviceId,
      deviceType: "deviceType" in d ? d.deviceType : "",
      hubDeviceId: d.hubDeviceId,
      ...prev,
      ...fields,
    }));
  }, []);

  const applyLocal = useCallback(
    (fields: Partial<DeviceStatus>) => {
      const version = ++versionRef.current;
      for (const [field, value] of Object.entries(fields)) {
        changes.current[field] = { version, value };
      }
      merge(fields);
    },
    [merge],
  );

  // Re-apply changes newer than `since`; the body already carries older ones.
  const applyFetched = useCallback((body: DeviceStatus, since: number) => {
    const newer: Record<string, unknown> = {};
    const survivors: Record<string, FieldChange> = {};
    for (const [field, change] of Object.entries(changes.current)) {
      if (change.version <= since) continue;
      newer[field] = change.value;
      survivors[field] = change;
    }
    changes.current = survivors;
    setStatus({ ...body, ...newer });
  }, []);

  const version = useCallback(() => versionRef.current, []);

  // Only the newest refresh may write.
  const fetchGeneration = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<RefreshResult> => {
    const generation = ++fetchGeneration.current;
    const since = versionRef.current;
    const current = () =>
      mounted.current && generation === fetchGeneration.current;
    try {
      const res = await getDeviceStatus(deviceRef.current.deviceId);
      if (!current()) return "superseded";
      if (res.statusCode !== 100) return "failed";
      applyFetched(res.body, since);
      return "ok";
    } catch (e) {
      if (!current()) return "superseded";
      return e instanceof UnauthorizedError ? "unauthorized" : "failed";
    }
  }, [applyFetched]);

  useEffect(() => {
    if (!externalStatus) return;
    if (initialExternal.current === externalStatus) {
      initialExternal.current = undefined;
      merge(externalStatus);
      return;
    }
    applyLocal(externalStatus);
  }, [externalStatus, applyLocal, merge]);

  return { status, version, applyLocal, refresh };
}

export function useStoredState<T>(key: string, fallback: T) {
  const [value, setValue] = useState<T>(() => {
    const raw = readStorage(key);
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      // A value written by an older version may no longer parse.
      return fallback;
    }
  });

  const set = useCallback(
    (next: T) => {
      setValue(next);
      writeStorage(key, JSON.stringify(next));
    },
    [key],
  );

  return [value, set] as const;
}

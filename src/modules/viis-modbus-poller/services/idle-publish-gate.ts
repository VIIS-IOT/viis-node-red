import type { TelemetryValue } from "./change-detector";
import type { PollingConfig } from "../types";

/**
 * Cloud-only noise filter for analog sensors while the machine is idle (boss 2026-12-13).
 *
 * Only the ThingsBoard output is filtered. Globals and local MQTT keep every poll, so on-gateway logic (flow checks,
 * EC checks, dosing, tank logic) always sees fresh values.
 *
 * - Active: any `activeKeys` value is truthy (true or > 0), plus `graceMs` after the last truthy read. Schedules switch
 *   pumps/valves on, so a running schedule counts as active through those coils.
 * - Active: a gated key goes to TB when it moved by at least its normal threshold since the value TB last got.
 * - Idle: a gated key goes to TB only when it moved by `idleThresholdFactor` x its threshold, or, after `heartbeatMs`,
 *   when it moved by at least its normal threshold.
 * - Keys that are not gated (controls, states, floats, settings) pass through unchanged.
 */
export interface IdlePublishConfig {
  activeKeys: string[];
  gatedKeys: string[];
  gatedGroups: string[];
  graceMs: number;
  heartbeatMs: number;
  idleThresholdFactor: number;
}

export interface IdleGateState {
  lastActiveAt: number;
  sent: Record<string, TelemetryValue>;
  sentAt: Record<string, number>;
}

export function createIdleGateState(): IdleGateState {
  return { lastActiveAt: 0, sent: {}, sentAt: {} };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : [];
}

function positive(value: unknown, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Returns null when the gate is not configured or has no active or gated keys, so TB gets exactly what local gets. */
export function parseIdlePublishConfig(raw: unknown): IdlePublishConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }

  const source = raw as Record<string, unknown>;
  if (source.enabled === false) {
    return null;
  }

  const config: IdlePublishConfig = {
    activeKeys: stringList(source.activeKeys),
    gatedKeys: stringList(source.gatedKeys),
    gatedGroups: stringList(source.gatedGroups),
    graceMs: positive(source.graceMs, 120000),
    heartbeatMs: positive(source.heartbeatMs, 600000),
    idleThresholdFactor: positive(source.idleThresholdFactor, 5),
  };

  if (config.activeKeys.length === 0 || (config.gatedKeys.length === 0 && config.gatedGroups.length === 0)) {
    return null;
  }

  return config;
}

export function resolveGatedKeys(config: IdlePublishConfig, pollingConfig: PollingConfig): Set<string> {
  const keys = new Set(config.gatedKeys);

  for (const groupName of config.gatedGroups) {
    const group = pollingConfig[groupName];
    if (!group) {
      continue;
    }

    for (const key of [...(group.coils ?? []), ...(group.discreteInputs ?? []), ...(group.input ?? []), ...(group.holding ?? [])]) {
      keys.add(key);
    }
  }

  for (const key of config.activeKeys) {
    keys.delete(key);
  }

  return keys;
}

function isTruthy(value: unknown): boolean {
  return value === true || (typeof value === "number" && value > 0);
}

function movedBy(current: TelemetryValue, previous: TelemetryValue): number {
  if (typeof current === "number" && typeof previous === "number") {
    return Math.abs(current - previous);
  }

  return current === previous ? 0 : Number.POSITIVE_INFINITY;
}

export interface IdleGateInput {
  config: IdlePublishConfig;
  gatedKeys: Set<string>;
  state: IdleGateState;
  /** Latest value of every key, after this poll was merged (globals): used for the active test. */
  currentValues: Record<string, unknown>;
  /** Values read in this poll. */
  latestData: Record<string, TelemetryValue>;
  /** Values the local output publishes in this poll (threshold-filtered). */
  changedData: Record<string, TelemetryValue>;
  thresholds: Record<string, number>;
  now: number;
}

export interface IdleGateResult {
  values: Record<string, TelemetryValue>;
  active: boolean;
}

/** Picks the values for the ThingsBoard output and records what was sent in `state`. */
export function applyIdleGate(input: IdleGateInput): IdleGateResult {
  const { config, gatedKeys, state, now } = input;

  if (config.activeKeys.some((key) => isTruthy(input.currentValues[key]))) {
    state.lastActiveAt = now;
  }

  const active = state.lastActiveAt > 0 && now - state.lastActiveAt <= config.graceMs;
  const values: Record<string, TelemetryValue> = {};

  for (const [key, value] of Object.entries(input.changedData)) {
    if (!gatedKeys.has(key)) {
      values[key] = value;
    }
  }

  for (const [key, value] of Object.entries(input.latestData)) {
    if (!gatedKeys.has(key)) {
      continue;
    }

    const previous = state.sent[key];
    const threshold = Number.isFinite(input.thresholds[key]) && input.thresholds[key] > 0 ? input.thresholds[key] : 0;
    let send: boolean;

    if (previous === undefined) {
      send = true;
    } else {
      const moved = movedBy(value, previous);
      const normal = moved > 0 && moved >= threshold;
      const heartbeatDue = now - (state.sentAt[key] ?? 0) >= config.heartbeatMs;
      // A gated key without a threshold only gets the heartbeat while idle.
      const bigMove = threshold > 0 && moved >= threshold * config.idleThresholdFactor;
      send = active ? normal : normal && (bigMove || heartbeatDue);
    }

    if (send) {
      values[key] = value;
      state.sent[key] = value;
      state.sentAt[key] = now;
    }
  }

  return { values, active };
}

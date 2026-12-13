import type { ScaleConfig } from "../viis-telemetry/viis-telemetry-utils";

/** Poll/mapping areas. `discreteInputs` = FC02 read-only bits; optional so older configs keep their shape. */
export type RegisterType = "coils" | "discreteInputs" | "input" | "holding";

export interface PollGroupConfig {
  interval: number;
  coils?: string[];
  discreteInputs?: string[];
  input?: string[];
  holding?: string[];
}

export interface PollingConfig {
  [groupName: string]: PollGroupConfig;
}

export interface BoardMappings {
  coils: Record<string, number>;
  discreteInputs?: Record<string, number>;
  input: Record<string, number>;
  holding: Record<string, number>;
}

export interface ResolvedBoardPollConfig {
  boardId: string;
  unitId: number;
  mappings: BoardMappings;
  pollingConfig: PollingConfig;
}

export interface ResolvedPollerConfig {
  deviceId: string;
  boardId: string;
  pollingConfig: PollingConfig;
  mappings: BoardMappings;
  thresholds: Record<string, number>;
  scaleConfigs: ScaleConfig[];
  boards?: ResolvedBoardPollConfig[];
  /** Raw idle publish gate config (global `modbus_idle_publish`); parsed by services/idle-publish-gate. */
  idlePublish?: unknown;
}

export interface AddressRange {
  registerType: RegisterType;
  functionCode: 1 | 2 | 3 | 4;
  start: number;
  quantity: number;
  addresses: number[];
  keysByAddress: Record<number, string[]>;
}

export interface RangePlanInput {
  registerType: RegisterType;
  functionCode: 1 | 2 | 3 | 4;
  requestedKeys: string[];
  mapping: Record<string, number>;
  maxGap: number;
  maxQuantity: number;
}

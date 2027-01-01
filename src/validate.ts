/**
 * Runtime coercion helpers for tool inputs. Tool schemas are plain JSON Schema,
 * so the execute callback receives `unknown` input and validates it here with
 * actionable error messages for the model.
 */
import { GoalCycleError } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function requireRecord(input: unknown, toolName: string): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (!isRecord(input)) {
    throw new GoalCycleError("invalid", `${toolName} expects an object argument.`);
  }
  return input;
}

export function optionalString(record: Record<string, unknown>, key: string, toolName: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" must be a string.`);
  }
  return value;
}

export function requireString(record: Record<string, unknown>, key: string, toolName: string): string {
  const value = optionalString(record, key, toolName);
  if (value === undefined || !value.trim()) {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" is required and must be a non-empty string.`);
  }
  return value;
}

export function optionalBoolean(record: Record<string, unknown>, key: string, toolName: string): boolean | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" must be a boolean.`);
  }
  return value;
}

export function requireBoolean(record: Record<string, unknown>, key: string, toolName: string): boolean {
  const value = optionalBoolean(record, key, toolName);
  if (value === undefined) {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" is required and must be true or false.`);
  }
  return value;
}

export function optionalStringArray(record: Record<string, unknown>, key: string, toolName: string): string[] | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" must be an array of strings.`);
  }
  return value as string[];
}

export function optionalInteger(record: Record<string, unknown>, key: string, toolName: string): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" must be an integer.`);
  }
  return value;
}

export function optionalEnum<T extends string>(
  record: Record<string, unknown>,
  key: string,
  values: readonly T[],
  toolName: string,
): T | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(values as readonly string[]).includes(value)) {
    throw new GoalCycleError("invalid", `${toolName}: "${key}" must be one of ${values.join(", ")}.`);
  }
  return value as T;
}

/** Accepts either a `{ role -> sessionID }` map or an array of `{ role?, model?, sessionID }` entries. */
export function optionalSessionMap(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): Record<string, string> | Array<Record<string, unknown>> | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    if (value.some((item) => !isRecord(item))) {
      throw new GoalCycleError(
        "invalid",
        `${toolName}: "${key}" must be an object mapping role/model to sessionID, or an array of { role?, model?, sessionID } objects.`,
      );
    }
    return value as Array<Record<string, unknown>>;
  }
  if (isRecord(value)) {
    for (const [sessionKey, sessionID] of Object.entries(value)) {
      if (typeof sessionID !== "string") {
        throw new GoalCycleError("invalid", `${toolName}: "${key}.${sessionKey}" must be a sessionID string.`);
      }
    }
    return value as Record<string, string>;
  }
  throw new GoalCycleError(
    "invalid",
    `${toolName}: "${key}" must be an object mapping role/model to sessionID, or an array of { role?, model?, sessionID } objects.`,
  );
}

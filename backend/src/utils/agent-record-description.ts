/**
 * The registry record's `description` field on an agent configuration save
 * (CIT-851).
 *
 * A fabricated agent keeps its configuration in the descriptor
 * (`customDescriptorContent.config`, which registry-sync projects to the agents
 * table row and the brokers read) and its human description as plain text in
 * the record's `description`. The Details and Code saves send the whole form
 * config, and the resolver used to write that JSON into `description`, so every
 * save replaced the text with the config. A legacy record has no descriptor
 * config: its description IS the config blob, and keeps being written that way.
 */

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asObject(value: unknown): JsonObject | undefined {
  if (isObject(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** A non-empty string that does not parse to a JSON object. */
function plainText(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return asObject(value) === undefined ? value : undefined;
}

/**
 * True when the stored descriptor holds the agent's configuration, so the
 * record's `description` is human text.
 */
export function descriptorHoldsConfig(descriptor: JsonObject): boolean {
  return asObject(descriptor.config) !== undefined;
}

/**
 * The text to write into the record's `description` on a config save of a
 * record that has a descriptor config: the form's `description` when it is
 * plain text; else the stored description when it is plain text; else the
 * descriptor's manifest or config description; else the stored value.
 */
export function humanDescriptionForSave(args: {
  formConfig: unknown;
  existingDescription: string | undefined;
  descriptor: JsonObject;
}): string | undefined {
  const fromForm = plainText(asObject(args.formConfig)?.description);
  if (fromForm !== undefined) return fromForm;
  const stored = plainText(args.existingDescription);
  if (stored !== undefined) return stored;
  const fromManifest = plainText(
    asObject(args.descriptor.manifest)?.description,
  );
  if (fromManifest !== undefined) return fromManifest;
  const fromConfig = plainText(asObject(args.descriptor.config)?.description);
  if (fromConfig !== undefined) return fromConfig;
  return args.existingDescription;
}

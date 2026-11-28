/**
 * Links CloudWatch alarms to their triage section in docs/RUNBOOKS.md.
 *
 * Every alarm description is routed through `describeAlarm` so an operator
 * who receives the alarm can jump straight to the matching runbook section.
 * The guard test `test/every-alarm-has-runbook.test.ts` fails when an alarm
 * has no link or when the linked anchor does not exist in the document.
 */

/** Path of the runbook document, relative to the repository root. */
export const RUNBOOKS_DOC = "docs/RUNBOOKS.md";

/**
 * Anchor of an alarm's section in docs/RUNBOOKS.md.
 *
 * `alarmName` is the alarm name WITHOUT the trailing environment suffix
 * (for example `citadel-step-runner-errors`, not
 * `citadel-step-runner-errors-dev`). The anchor is its kebab-case form:
 * lower-cased, with every run of characters outside [a-z0-9] replaced by a
 * single hyphen. Alarms generated in a loop share one section, so callers
 * pass the section name (`citadel-function-errors`) for those.
 */
export function runbookAnchor(alarmName: string): string {
  return alarmName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Appends the runbook link for `alarmName` to an alarm description. */
export function describeAlarm(text: string, alarmName: string): string {
  return `${text} Runbook: ${RUNBOOKS_DOC}#${runbookAnchor(alarmName)}`;
}

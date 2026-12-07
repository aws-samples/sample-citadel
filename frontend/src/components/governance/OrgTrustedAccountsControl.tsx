/**
 * OrgTrustedAccountsControl — one organisation's registered cross-account role
 * ARNs (CIT-651; CIT-573 listed whole accounts).
 *
 * A registered role is an explicit exception: Citadel assumes that exact role
 * without reading its trust policy. Other roles in the same account are still
 * inspected, including roles added later. An admin adds and removes role ARNs,
 * each change after a confirm step. An architect sees the list read-only.
 * Anyone else sees nothing.
 *
 * Account ids stored by the earlier allowlist are shown as no longer in
 * effect: they exempt nothing, and the admin registers role ARNs instead.
 *
 * The backend is authoritative: it requires an admin, validates the ARNs (full
 * IAM role ARNs, no wildcard, at most 50) and replaces the whole list. The
 * checks here only give early feedback and mirror the backend's rules. The
 * server returns the lists to admins only, so an architect sees "not
 * available" until they are exposed to that role.
 */
import { useId, useState } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { userManagementService } from "../../services/userManagementService";
import type { Organization } from "../../services/userManagementService";

/** Most role ARNs one organisation may register (backend MAX_TRUSTED_ROLE_ARNS). */
const MAX_TRUSTED_ROLE_ARNS = 50;

/**
 * Same shape as the backend's isRegistrableRoleArn: a full IAM role ARN, the
 * IAM character set (no `*` or `?`), a name of at most 64 characters, a path of
 * at most 511 characters after the leading slash, no all-dots segment.
 */
const IAM_SEGMENT = "[A-Za-z0-9+=,._@-]+";
const ROLE_ARN_PATTERN = new RegExp(
  `^arn:aws(?:-[a-z]+)*:iam::\\d{12}:role/((?:${IAM_SEGMENT}/)*)(${IAM_SEGMENT})$`,
);

export function isRoleArn(value: string): boolean {
  const match = ROLE_ARN_PATTERN.exec(value);
  if (!match) return false;
  const [, path, name] = match;
  if (name.length > 64 || path.length > 511) return false;
  const segments = [...path.split("/").filter((s) => s !== ""), name];
  return !segments.some((s) => /^\.+$/.test(s));
}

export interface OrgTrustedAccountsControlProps {
  org: Pick<
    Organization,
    "orgId" | "name" | "trustedCrossAccountIds" | "trustedCrossAccountRoleArns"
  >;
  isAdmin: boolean;
  /** An architect sees the list but cannot change it. */
  isArchitect?: boolean;
  /** Called with the organisation the backend returned after a successful change. */
  onChanged?: (updated: Organization) => void;
}

type PendingChange = { kind: "add" | "remove"; roleArn: string };

function sorted(values: string[] | null | undefined): string[] {
  return [...(values ?? [])].sort();
}

export function OrgTrustedAccountsControl({
  org,
  isAdmin,
  isArchitect = false,
  onChanged,
}: OrgTrustedAccountsControlProps) {
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const headingId = useId();

  if (!isAdmin && !isArchitect) return null;

  const roleArns = sorted(org.trustedCrossAccountRoleArns);
  const storedAccounts = sorted(org.trustedCrossAccountIds);
  const listUnavailable = !isAdmin && org.trustedCrossAccountRoleArns == null;

  const handleAdd = () => {
    const roleArn = input.trim();
    if (!isRoleArn(roleArn)) {
      setInputError(
        "Enter a full IAM role ARN, for example arn:aws:iam::123456789012:role/name. Wildcards are not allowed.",
      );
      return;
    }
    if (roleArns.includes(roleArn)) {
      setInputError("That role is already registered.");
      return;
    }
    if (roleArns.length >= MAX_TRUSTED_ROLE_ARNS) {
      setInputError(
        `An organisation can register at most ${MAX_TRUSTED_ROLE_ARNS} roles.`,
      );
      return;
    }
    setInputError(null);
    setDialogError(null);
    setPending({ kind: "add", roleArn });
  };

  const handleRemove = (roleArn: string) => {
    setDialogError(null);
    setPending({ kind: "remove", roleArn });
  };

  const handleCancel = () => {
    setPending(null);
    setDialogError(null);
  };

  const handleConfirm = async () => {
    if (!pending) return;
    const next =
      pending.kind === "add"
        ? sorted([...roleArns, pending.roleArn])
        : roleArns.filter((arn) => arn !== pending.roleArn);
    try {
      setSubmitting(true);
      setDialogError(null);
      const updated =
        await userManagementService.setOrganizationTrustedRoleArns(
          org.orgId,
          next,
        );
      setPending(null);
      if (pending.kind === "add") setInput("");
      onChanged?.(updated);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      setDialogError(message || "Failed to update registered roles");
    } finally {
      setSubmitting(false);
    }
  };

  const adding = pending?.kind === "add";

  return (
    <div
      className="flex flex-col gap-3 mt-3"
      role="group"
      aria-labelledby={headingId}
      data-testid="org-trusted-roles-control"
    >
      <span id={headingId} className="text-foreground font-medium text-sm">
        Trusted Roles
      </span>

      <p
        className="text-muted-foreground text-xs"
        data-testid="org-trusted-roles-note"
      >
        Citadel skips the trust-policy inspection for only these exact roles
        when this organisation assumes them. Other roles in the same account are
        still inspected. Registering a role does not show it is safe, so add
        only roles this organisation owns.
      </p>

      {listUnavailable ? (
        <p
          className="text-muted-foreground text-sm"
          data-testid="org-trusted-roles-unavailable"
        >
          The registered role list is not available for your role.
        </p>
      ) : roleArns.length === 0 ? (
        <p
          className="text-muted-foreground text-sm"
          data-testid="org-trusted-roles-empty"
        >
          No registered roles. Every cross-account role is inspected.
        </p>
      ) : (
        <ul
          className="flex flex-col gap-1"
          data-testid="org-trusted-roles-list"
        >
          {roleArns.map((roleArn) => (
            <li key={roleArn} className="flex items-center gap-2 text-sm">
              <Badge
                variant="outline"
                className="font-mono bg-muted text-foreground border-border break-all"
              >
                {roleArn}
              </Badge>
              {isAdmin && (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Remove registered role ${roleArn} for ${org.name}`}
                  onClick={() => handleRemove(roleArn)}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {storedAccounts.length > 0 && (
        <div
          className="flex flex-col gap-1 rounded-md border border-border p-2"
          data-testid="org-trusted-legacy"
        >
          <p className="text-foreground text-xs font-medium">
            Stored account entries (no longer in effect)
          </p>
          <ul className="flex flex-wrap gap-1">
            {storedAccounts.map((accountId) => (
              <li key={accountId}>
                <Badge
                  variant="outline"
                  className="font-mono bg-muted text-muted-foreground border-border"
                >
                  {accountId}
                </Badge>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground text-xs">
            These account ids exempt nothing. Roles in these accounts are
            inspected again, and in strict mode an unsafe one is refused until
            it is fixed or registered above. Register the role ARNs instead.
          </p>
        </div>
      )}

      {isAdmin ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Input
              className="w-96 bg-card border-border text-foreground text-sm font-mono"
              placeholder="arn:aws:iam::<account>:role/<name>"
              aria-label={`Role ARN to register for ${org.name}`}
              aria-invalid={inputError ? true : undefined}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setInputError(null);
              }}
            />
            <Button
              size="sm"
              aria-label={`Register role ARN for ${org.name}`}
              onClick={handleAdd}
            >
              Add
            </Button>
          </div>
          {inputError && (
            <p
              className="text-destructive text-sm"
              role="alert"
              data-testid="org-trusted-role-error"
            >
              {inputError}
            </p>
          )}
        </div>
      ) : (
        <p
          className="text-muted-foreground text-xs"
          data-testid="org-trusted-roles-readonly"
        >
          Read-only. Only an admin can change this list.
        </p>
      )}

      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) handleCancel();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {adding
                ? `Register role ${pending?.roleArn} for ${org.name}?`
                : `Remove role ${pending?.roleArn} from ${org.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">
                {adding ? (
                  <p>
                    Citadel will assume this role for {org.name} without reading
                    its trust policy. Other roles in that account are still
                    inspected. Confirm this organisation owns the role.
                  </p>
                ) : (
                  <p>
                    Citadel will inspect the trust policy of this role again. A
                    role whose trust policy has no sts:ExternalId condition is
                    refused in strict mode.
                  </p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {dialogError && (
            <p
              className="text-destructive text-sm"
              role="alert"
              data-testid="org-trusted-roles-dialog-error"
            >
              {dialogError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting} onClick={handleCancel}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={submitting}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirm();
              }}
            >
              {submitting
                ? "Saving…"
                : adding
                  ? "Register role"
                  : "Remove role"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

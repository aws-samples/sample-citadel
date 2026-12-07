/**
 * Governance approval policies (CIT-031).
 *
 * Lists the caller's organisation's approval policies and lets an admin
 * create, edit, enable or disable, and delete them. An architect sees the same
 * list read-only (decision d13e33a0 D4: an approver does not edit the rules
 * that bind them). Anyone else sees a notice and nothing is requested.
 *
 * The server (approval-policy-resolver.ts) is authoritative for the role
 * gate, the organisation check and validation; this page hides what a role
 * cannot do and gives early feedback, and a refused call still surfaces as an
 * error. The organisation is the caller's own (`currentUser.organization`),
 * not the admin's organisation picker: policies bind one tenant's tool calls.
 *
 * What a policy does at run time is described in
 * docs/GOVERNANCE_POLICY_MODEL.md section 9.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { PageContainer } from '../../components/PageContainer';
import { GovernanceBreadcrumbs } from '../../components/governance/GovernanceBreadcrumbs';
import { Button } from '../../components/ui/button';
import { Badge } from '../../components/ui/badge';
import { Skeleton } from '../../components/ui/skeleton';
import { Switch } from '../../components/ui/switch';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/alert-dialog';
import { useOrganization } from '../../contexts/OrganizationContext';
import {
  APPROVAL_POLICY_ACTIONS,
  APPROVAL_POLICY_APPROVER_ROLES,
  APPROVAL_POLICY_ARG_OPS,
  APPROVAL_POLICY_CACHE_SCOPES,
  APPROVAL_POLICY_RISK_CLASSES,
  approvalPolicyService,
  type ApprovalPolicy,
} from '../../services/approvalPolicyService';
import {
  MAX_ARG_MATCHES,
  describeSelector,
  emptyForm,
  formFromPolicy,
  formToInput,
  friendlyPolicyError,
  toggledInput,
  validateForm,
  type FormErrors,
  type PolicyFormState,
} from './approvalPolicyForm';

const ACTION_LABEL: Record<string, string> = {
  require_approval: 'Require approval',
  auto_approve: 'Auto-approve',
  deny: 'Deny',
};

const ACTION_BADGE_CLASS: Record<string, string> = {
  require_approval: 'bg-amber-500/10 text-amber-500 border-amber-500/40',
  auto_approve: 'bg-chart-2/10 text-chart-2 border-chart-2/40',
  deny: 'bg-destructive/10 text-destructive border-destructive/40',
};

const CACHE_LABEL: Record<string, string> = {
  call: 'This call only',
  execution: 'Whole execution',
};

type EditorState = { mode: 'create' } | { mode: 'edit'; policy: ApprovalPolicy };

function formatTimeout(seconds: number | null): string {
  if (seconds === null) return 'none';
  if (seconds % 86400 === 0) return `${seconds / 86400} d`;
  if (seconds % 3600 === 0) return `${seconds / 3600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return (
    <p className="text-destructive text-xs mt-1" role="alert" data-testid={`error-${id}`}>
      {message}
    </p>
  );
}

function FieldHelp({
  children,
  id,
  testId,
}: {
  children: React.ReactNode;
  id?: string;
  testId?: string;
}) {
  return (
    <p id={id} data-testid={testId} className="text-muted-foreground text-xs mt-1">
      {children}
    </p>
  );
}

// Tied to the argument-match controls with aria-describedby, so a screen reader
// announces it with the group and with each control in it.
const ARG_MATCH_HELP_ID = 'ap-argmatch-help';
const ARG_MATCH_LABEL_ID = 'ap-argmatch-label';

interface EditorDialogProps {
  state: EditorState | null;
  orgId: string;
  onClose: () => void;
  onSaved: () => void;
}

function PolicyEditorDialog({ state, orgId, onClose, onSaved }: EditorDialogProps) {
  const [form, setForm] = useState<PolicyFormState>(emptyForm());
  const [errors, setErrors] = useState<FormErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setForm(state.mode === 'edit' ? formFromPolicy(state.policy) : emptyForm());
    setErrors({});
    setSaveError(null);
    setSaving(false);
  }, [state]);

  if (!state) return null;
  const isEdit = state.mode === 'edit';

  const set = <K extends keyof PolicyFormState>(key: K, value: PolicyFormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }));

  const setArg = (index: number, patch: Partial<PolicyFormState['argMatch'][number]>) =>
    setForm((f) => ({
      ...f,
      argMatch: f.argMatch.map((m, i) => (i === index ? { ...m, ...patch } : m)),
    }));

  const handleSave = async () => {
    const found = validateForm(form);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      await approvalPolicyService.putApprovalPolicy(formToInput(orgId, form));
      toast.success(isEdit ? 'Approval policy updated' : 'Approval policy created');
      onSaved();
    } catch (err) {
      setSaveError(friendlyPolicyError(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !saving ? onClose() : undefined)}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-y-auto" data-testid="approval-policy-dialog">
        <DialogHeader>
          <DialogTitle>{isEdit ? 'Edit approval policy' : 'New approval policy'}</DialogTitle>
          <DialogDescription>
            Decides what happens when a matching tool call is made. The most specific match wins;
            see the policy model for the full order.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="md:col-span-2">
            <Label htmlFor="ap-policy-id">Policy id</Label>
            <Input
              id="ap-policy-id"
              data-testid="approval-policy-form-policyId"
              value={form.policyId}
              disabled={isEdit}
              placeholder="Generated when left empty"
              onChange={(e) => set('policyId', e.target.value)}
            />
            <FieldError id="policyId" message={errors.policyId} />
          </div>

          <div className="md:col-span-2">
            <Label htmlFor="ap-description">Description</Label>
            <Input
              id="ap-description"
              data-testid="approval-policy-form-description"
              value={form.description}
              onChange={(e) => set('description', e.target.value)}
            />
            <FieldError id="description" message={errors.description} />
          </div>

          <div>
            <Label htmlFor="ap-agent">Agent id</Label>
            <Input
              id="ap-agent"
              data-testid="approval-policy-form-agentId"
              value={form.agentId}
              onChange={(e) => set('agentId', e.target.value)}
            />
            <FieldHelp>An exact agent id, or * for any agent.</FieldHelp>
            <FieldError id="agentId" message={errors.agentId} />
          </div>

          <div>
            <Label htmlFor="ap-tool">Tool</Label>
            <Input
              id="ap-tool"
              data-testid="approval-policy-form-toolName"
              value={form.toolName}
              onChange={(e) => set('toolName', e.target.value)}
            />
            <FieldHelp>An exact name, a name ending in * (aws_s3_*), or * for any tool.</FieldHelp>
            <FieldError id="toolName" message={errors.toolName} />
          </div>

          <div>
            <Label htmlFor="ap-risk">Risk class</Label>
            <Select value={form.riskClass} onValueChange={(v) => set('riskClass', v)}>
              <SelectTrigger id="ap-risk" data-testid="approval-policy-form-riskClass">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="*">Any</SelectItem>
                {APPROVAL_POLICY_RISK_CLASSES.map((r) => (
                  <SelectItem key={r} value={r}>
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldHelp>
              A tool&apos;s class comes from a built-in list. A tool that is not on it matches only
              Any.
            </FieldHelp>
            <FieldError id="riskClass" message={errors.riskClass} />
          </div>

          <div>
            <Label htmlFor="ap-action">Action</Label>
            <Select value={form.action} onValueChange={(v) => set('action', v)}>
              <SelectTrigger id="ap-action" data-testid="approval-policy-form-action">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {APPROVAL_POLICY_ACTIONS.map((a) => (
                  <SelectItem key={a} value={a}>
                    {ACTION_LABEL[a]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldError id="action" message={errors.action} />
          </div>

          <div>
            <Label htmlFor="ap-cache">Approval is reused for</Label>
            <Select value={form.cache} onValueChange={(v) => set('cache', v)}>
              <SelectTrigger id="ap-cache" data-testid="approval-policy-form-cache">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {APPROVAL_POLICY_CACHE_SCOPES.map((c) => (
                  <SelectItem key={c} value={c}>
                    {CACHE_LABEL[c]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldHelp>Whole execution reuses one approval for the tool with any arguments.</FieldHelp>
            <FieldError id="cache" message={errors.cache} />
          </div>

          <div>
            <Label htmlFor="ap-approver">Approver role</Label>
            <Select value={form.approverRole} onValueChange={(v) => set('approverRole', v)}>
              <SelectTrigger id="ap-approver" data-testid="approval-policy-form-approverRole">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {APPROVAL_POLICY_APPROVER_ROLES.map((r) => (
                  <SelectItem key={r} value={r}>
                    {r}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldHelp>
              Recorded on the approval request. It is not yet checked when someone approves.
            </FieldHelp>
            <FieldError id="approverRole" message={errors.approverRole} />
          </div>

          <div>
            <Label htmlFor="ap-timeout">Timeout (seconds)</Label>
            <Input
              id="ap-timeout"
              data-testid="approval-policy-form-timeoutSeconds"
              inputMode="numeric"
              value={form.timeoutSeconds}
              placeholder="No timeout"
              onChange={(e) => set('timeoutSeconds', e.target.value)}
            />
            <FieldHelp>How long a request waits for a decision. 60 to 604800.</FieldHelp>
            <FieldError id="timeoutSeconds" message={errors.timeoutSeconds} />
          </div>

          <div>
            <Label htmlFor="ap-priority">Priority</Label>
            <Input
              id="ap-priority"
              data-testid="approval-policy-form-priority"
              inputMode="numeric"
              value={form.priority}
              onChange={(e) => set('priority', e.target.value)}
            />
            <FieldHelp>0 to 1000. Breaks a tie between equally specific policies; lower first.</FieldHelp>
            <FieldError id="priority" message={errors.priority} />
          </div>

          <div className="flex items-center gap-2 md:col-span-2">
            <Switch
              id="ap-enabled"
              data-testid="approval-policy-form-enabled"
              checked={form.enabled}
              onCheckedChange={(v: boolean) => set('enabled', v)}
            />
            <Label htmlFor="ap-enabled">Enabled</Label>
          </div>

          <div
            className="md:col-span-2"
            role="group"
            aria-labelledby={ARG_MATCH_LABEL_ID}
            aria-describedby={ARG_MATCH_HELP_ID}
          >
            <div className="flex items-center justify-between mb-1">
              <Label id={ARG_MATCH_LABEL_ID}>Argument matches</Label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-describedby={ARG_MATCH_HELP_ID}
                data-testid="approval-policy-add-arg"
                disabled={form.argMatch.length >= MAX_ARG_MATCHES}
                onClick={() =>
                  set('argMatch', [...form.argMatch, { path: '', op: 'eq', valueText: '' }])
                }
              >
                Add match
              </Button>
            </div>
            <FieldHelp id={ARG_MATCH_HELP_ID} testId="approval-policy-argmatch-help">
              All matches must hold. The path is dotted (options.region); the value is JSON. On a
              supervisor task the arguments of a call are not known in advance, so a deny or
              require-approval policy with argument matches blocks the tool for the whole task, and
              a more specific auto-approve does not lift a deny there. So a deny on every tool with
              auto-approve exceptions blocks every supervisor tool.
            </FieldHelp>
            <FieldError id="argMatch" message={errors.argMatch} />
            {form.argMatch.map((m, i) => (
              <div
                key={i}
                className="grid grid-cols-12 gap-2 mt-2 items-start"
                data-testid={`approval-policy-arg-${i}`}
              >
                <div className="col-span-4">
                  <Input
                    aria-label={`Argument path ${i + 1}`}
                    aria-describedby={ARG_MATCH_HELP_ID}
                    data-testid={`approval-policy-arg-${i}-path`}
                    value={m.path}
                    placeholder="path"
                    onChange={(e) => setArg(i, { path: e.target.value })}
                  />
                  <FieldError id={`argMatch.${i}.path`} message={errors[`argMatch.${i}.path`]} />
                </div>
                <div className="col-span-3">
                  <Select value={m.op} onValueChange={(v) => setArg(i, { op: v })}>
                    <SelectTrigger
                      aria-label={`Argument operator ${i + 1}`}
                      data-testid={`approval-policy-arg-${i}-op`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {APPROVAL_POLICY_ARG_OPS.map((o) => (
                        <SelectItem key={o} value={o}>
                          {o}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <FieldError id={`argMatch.${i}.op`} message={errors[`argMatch.${i}.op`]} />
                </div>
                <div className="col-span-4">
                  <Input
                    aria-label={`Argument value ${i + 1}`}
                    aria-describedby={ARG_MATCH_HELP_ID}
                    data-testid={`approval-policy-arg-${i}-value`}
                    value={m.valueText}
                    placeholder='"prod"'
                    onChange={(e) => setArg(i, { valueText: e.target.value })}
                  />
                  <FieldError id={`argMatch.${i}.value`} message={errors[`argMatch.${i}.value`]} />
                </div>
                <div className="col-span-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove argument match ${i + 1}`}
                    data-testid={`approval-policy-arg-${i}-remove`}
                    onClick={() =>
                      set(
                        'argMatch',
                        form.argMatch.filter((_, j) => j !== i),
                      )
                    }
                  >
                    ×
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {saveError && (
          <p className="text-destructive text-sm" role="alert" data-testid="approval-policy-save-error">
            {saveError}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={saving} data-testid="approval-policy-cancel">
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={saving} data-testid="approval-policy-save">
            {saving ? 'Saving…' : isEdit ? 'Save changes' : 'Create policy'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function GovernanceApprovalPolicies() {
  const org = useOrganization();
  const isAdmin = !!org.isAdmin;
  const isArchitect = org.currentUser?.role === 'architect';
  const canView = isAdmin || isArchitect;
  const orgId = org.currentUser?.organization ?? null;

  const [policies, setPolicies] = useState<ApprovalPolicy[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ApprovalPolicy | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const reload = useCallback(() => setRefreshKey((k) => k + 1), []);

  useEffect(() => {
    if (!canView || !orgId) {
      setLoading(false);
      return;
    }
    let mounted = true;
    setLoading(true);
    setError(null);
    approvalPolicyService
      .listApprovalPolicies(orgId)
      .then((rows) => {
        if (mounted) setPolicies(rows);
      })
      .catch((err: unknown) => {
        if (mounted) setError(friendlyPolicyError(err));
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [canView, orgId, refreshKey]);

  const handleToggle = async (policy: ApprovalPolicy, enabled: boolean) => {
    if (!orgId) return;
    setBusyId(policy.policyId);
    setActionError(null);
    try {
      await approvalPolicyService.putApprovalPolicy(toggledInput(orgId, policy, enabled));
      toast.success(enabled ? 'Approval policy enabled' : 'Approval policy disabled');
      reload();
    } catch (err) {
      setActionError(friendlyPolicyError(err));
      reload();
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async () => {
    if (!orgId || !pendingDelete) return;
    setDeleting(true);
    setActionError(null);
    try {
      const result = await approvalPolicyService.deleteApprovalPolicy(orgId, pendingDelete.policyId);
      toast.success(result.deleted ? 'Approval policy deleted' : 'Approval policy was already deleted');
      setPendingDelete(null);
      reload();
    } catch (err) {
      setActionError(friendlyPolicyError(err));
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <PageContainer className="flex-1 flex flex-col bg-background">
      <GovernanceBreadcrumbs title="Approval policies" />

      <div className="flex items-start justify-between mb-4 gap-4">
        <div>
          <h2 className="text-foreground text-2xl font-semibold mb-2">Approval policies</h2>
          <p className="text-muted-foreground text-sm max-w-3xl">
            Which tool calls need a human, are pre-approved, or are refused, by agent, tool and risk
            class. The most specific matching policy wins.
          </p>
        </div>
        {isAdmin && orgId && (
          <Button onClick={() => setEditor({ mode: 'create' })} data-testid="approval-policy-create">
            New policy
          </Button>
        )}
      </div>

      {!canView && (
        <p className="text-muted-foreground text-sm" data-testid="approval-policies-forbidden">
          Approval policies are visible to admins and architects.
        </p>
      )}

      {canView && !orgId && (
        <p className="text-muted-foreground text-sm" data-testid="approval-policies-no-org">
          Your account is not part of an organisation, so there are no policies to show.
        </p>
      )}

      {canView && orgId && (
        <>
          {!isAdmin && (
            <p
              className="text-muted-foreground text-sm border border-border rounded p-3 mb-3"
              data-testid="approval-policies-readonly-banner"
            >
              You can view approval policies. Only an admin can change them.
            </p>
          )}
          <p
            className="text-muted-foreground text-xs border border-border rounded p-3 mb-3"
            data-testid="approval-policies-effect-note"
          >
            A saved change reaches running workers within about a minute. Whether a match blocks a call
            depends on the organisation&apos;s enforcement mode: under shadow or permissive mode it is
            recorded and the call goes ahead.
          </p>

          {actionError && (
            <p className="text-destructive text-sm mb-3" role="alert" data-testid="approval-policies-action-error">
              {actionError}
            </p>
          )}

          {loading && (
            <div data-testid="approval-policies-loading">
              <Skeleton className="h-10 w-full mb-2" />
              <Skeleton className="h-10 w-full mb-2" />
            </div>
          )}

          {!loading && error && (
            <div className="border border-destructive/40 rounded p-3" data-testid="approval-policies-error">
              <p className="text-destructive text-sm mb-2">{error}</p>
              <Button variant="outline" size="sm" onClick={reload} data-testid="approval-policies-retry">
                Retry
              </Button>
            </div>
          )}

          {!loading && !error && policies.length === 0 && (
            <p className="text-muted-foreground text-sm" data-testid="approval-policies-empty">
              No approval policies. Every tool call follows the platform defaults.
            </p>
          )}

          {!loading && !error && policies.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm" data-testid="approval-policies-table">
                <thead>
                  <tr className="text-left text-muted-foreground border-b border-border">
                    <th className="py-2 pr-3">Priority</th>
                    <th className="py-2 pr-3">Matches</th>
                    <th className="py-2 pr-3">Action</th>
                    <th className="py-2 pr-3">Reused for</th>
                    <th className="py-2 pr-3">Timeout</th>
                    <th className="py-2 pr-3">Approver</th>
                    <th className="py-2 pr-3">Enabled</th>
                    {isAdmin && <th className="py-2 pr-3">Actions</th>}
                  </tr>
                </thead>
                <tbody>
                  {policies.map((p) => (
                    <tr
                      key={p.policyId}
                      className="border-b border-border align-top"
                      data-testid={`approval-policy-row-${p.policyId}`}
                    >
                      <td className="py-2 pr-3">{p.priority}</td>
                      <td className="py-2 pr-3">
                        <div className="font-medium text-foreground">{p.policyId}</div>
                        {p.description && <div className="text-muted-foreground text-xs">{p.description}</div>}
                        <div className="text-muted-foreground text-xs">{describeSelector(p)}</div>
                        {p.selector.argMatch.map((m, i) => (
                          <div key={i} className="font-mono text-[11px] text-muted-foreground">
                            {m.path} {m.op} {m.value}
                          </div>
                        ))}
                        {!p.valid && (
                          <Badge
                            className="mt-1 bg-destructive/10 text-destructive border-destructive/40"
                            data-testid={`approval-policy-invalid-${p.policyId}`}
                          >
                            Ignored by workers: not a valid policy
                          </Badge>
                        )}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge
                          className={ACTION_BADGE_CLASS[p.action] ?? 'bg-muted text-muted-foreground'}
                          data-testid={`approval-policy-action-${p.policyId}`}
                        >
                          {ACTION_LABEL[p.action] ?? p.action}
                        </Badge>
                      </td>
                      <td className="py-2 pr-3">{CACHE_LABEL[p.cache] ?? p.cache}</td>
                      <td className="py-2 pr-3">{formatTimeout(p.timeoutSeconds)}</td>
                      <td className="py-2 pr-3">{p.approverRole}</td>
                      <td className="py-2 pr-3">
                        {isAdmin ? (
                          <Switch
                            aria-label={`${p.enabled ? 'Disable' : 'Enable'} ${p.policyId}`}
                            data-testid={`approval-policy-toggle-${p.policyId}`}
                            checked={p.enabled}
                            disabled={busyId === p.policyId}
                            onCheckedChange={(v: boolean) => handleToggle(p, v)}
                          />
                        ) : (
                          <span data-testid={`approval-policy-enabled-${p.policyId}`}>
                            {p.enabled ? 'Yes' : 'No'}
                          </span>
                        )}
                      </td>
                      {isAdmin && (
                        <td className="py-2 pr-3 whitespace-nowrap">
                          <Button
                            variant="outline"
                            size="sm"
                            className="mr-2"
                            data-testid={`approval-policy-edit-${p.policyId}`}
                            onClick={() => setEditor({ mode: 'edit', policy: p })}
                          >
                            Edit
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid={`approval-policy-delete-${p.policyId}`}
                            onClick={() => setPendingDelete(p)}
                          >
                            Delete
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}

      {isAdmin && orgId && (
        <PolicyEditorDialog
          state={editor}
          orgId={orgId}
          onClose={() => setEditor(null)}
          onSaved={() => {
            setEditor(null);
            reload();
          }}
        />
      )}

      <AlertDialog open={!!pendingDelete} onOpenChange={(open) => (!open && !deleting ? setPendingDelete(null) : undefined)}>
        <AlertDialogContent data-testid="approval-policy-delete-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete approval policy?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingDelete
                ? `${pendingDelete.policyId} stops applying within about a minute. Tool calls it matched fall back to the next matching policy, or to the platform defaults. To keep it but stop it applying, disable it instead.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleting}
              onClick={(e) => {
                e.preventDefault();
                void handleDelete();
              }}
              data-testid="approval-policy-delete-confirm"
            >
              {deleting ? 'Deleting…' : 'Delete'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageContainer>
  );
}

export default GovernanceApprovalPolicies;

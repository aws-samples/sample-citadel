/**
 * DesignAssessmentForm (CIT-735, PR 2 of 3): collects and submits a Project's
 * AgentDesignAssessment. DesignAssessmentPanel mounts it on the Project page
 * and checks the caller's role first.
 *
 * Flow: get the row, start one only when get returns null, reuse a PENDING row,
 * and show a completed row read-only. The unsent input is kept per user and
 * Project in localStorage (utils/userScopedStorage.ts) and removed after a
 * successful submit. A confirm step warns that a submitted assessment cannot be
 * changed. The rules in utils/designAssessmentRules.ts mirror the server's.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Label } from './ui/label';
import { Textarea } from './ui/textarea';
import { useOrganization } from '../contexts/OrganizationContext';
import {
  loadOrStartDesignAssessment,
  submitDesignAssessment,
  type DesignAssessment,
} from '../services/designAssessmentService';
import {
  ARCHETYPES,
  DIMENSIONS,
  RANKS,
  buildSubmitInput,
  emptyFormValues,
  parseDraft,
  validateForm,
  type FormValues,
  type ListErrors,
} from '../utils/designAssessmentRules';
import { designAssessmentDraftKey } from '../utils/userScopedStorage';

export interface DesignAssessmentFormProps {
  projectId: string;
  /** Called once with the completed assessment after a successful submit. */
  onSubmitted?: (assessment: DesignAssessment) => void;
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'form' }
  | { kind: 'done'; assessment: DesignAssessment };

const SELECT_CLASS =
  'border-input bg-input-background h-9 w-full rounded-md border px-3 text-sm aria-invalid:border-destructive';

const message = (err: unknown): string => (err instanceof Error ? err.message : 'Something went wrong.');

function draftStore(userId: string | undefined, projectId: string) {
  const key = userId ? designAssessmentDraftKey(userId, projectId) : null;
  return {
    read: (): FormValues | null => {
      try {
        return key ? parseDraft(localStorage.getItem(key)) : null;
      } catch {
        return null; // localStorage unavailable
      }
    },
    write: (values: FormValues | null): void => {
      try {
        if (!key) return;
        if (values) localStorage.setItem(key, JSON.stringify(values));
        else localStorage.removeItem(key);
      } catch {
        // localStorage full or unavailable: the draft is a convenience only.
      }
    },
  };
}

interface ControlProps {
  id: string;
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

/** A labelled control with its field-level message, announced as an alert. */
function Field(props: {
  id: string;
  label: string;
  error?: string;
  hideLabel?: boolean;
  children: (control: ControlProps) => ReactNode;
}) {
  const { id, label, error, hideLabel, children } = props;
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className={hideLabel ? 'sr-only' : undefined}>
        {label}
      </Label>
      {children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': error ? `${id}-error` : undefined })}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

interface EntryListProps {
  field: 'dataSources' | 'riskAreas';
  title: string;
  noun: string;
  help: string;
  values: string[];
  errors: ListErrors;
  touched: Set<string>;
  onChange: (next: string[]) => void;
  onTouch: (...keys: string[]) => void;
}

function EntryList({ field, title, noun, help, values, errors, touched, onChange, onTouch }: EntryListProps) {
  const name = noun.charAt(0).toUpperCase() + noun.slice(1);
  const listError = touched.has(field) ? errors.list : undefined;
  return (
    <fieldset className="flex flex-col gap-2" aria-describedby={`da-${field}-help`}>
      <legend className="text-sm font-medium">{title}</legend>
      <p id={`da-${field}-help`} className="text-xs text-muted-foreground">
        {help}
      </p>
      {values.map((value, i) => (
        <div key={i} className="flex items-start gap-2">
          <div className="flex-1">
            <Field
              id={`da-${field}-${i}`}
              label={`${name} ${i + 1}`}
              hideLabel
              error={touched.has(`${field}:${i}`) ? errors.entries[i] : undefined}
            >
              {(c) => (
                <Input
                  {...c}
                  value={value}
                  onChange={(e) => {
                    onChange(values.map((v, j) => (j === i ? e.target.value : v)));
                    onTouch(`${field}:${i}`);
                  }}
                  onBlur={() => onTouch(`${field}:${i}`)}
                />
              )}
            </Field>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Remove ${noun} ${i + 1}`}
            onClick={() => {
              onChange(values.filter((_, j) => j !== i));
              onTouch(field, ...values.slice(1).map((_, j) => `${field}:${j}`));
            }}
          >
            Remove
          </Button>
        </div>
      ))}
      {listError && (
        <p role="alert" className="text-xs text-destructive">
          {listError}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          onChange([...values, '']);
          onTouch(field);
        }}
      >
        {`Add ${noun}`}
      </Button>
    </fieldset>
  );
}

function Summary({ assessment }: { assessment: DesignAssessment }) {
  const archetype = ARCHETYPES.find((a) => a.value === assessment.archetype)?.label ?? assessment.archetype;
  const ranked = [...assessment.dimensionRanking].sort((a, b) => a.rank - b.rank);
  const list = (title: string, items: string[]) => (
    <div>
      <h4 className="font-medium">{title}</h4>
      <ul className="list-disc pl-5">
        {items.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ul>
    </div>
  );
  return (
    <section aria-labelledby="da-done-title" className="flex flex-col gap-3 text-sm">
      <h3 id="da-done-title" className="text-base font-semibold">
        Design assessment completed
      </h3>
      <p>
        <span className="font-medium">Archetype: </span>
        <span>{archetype}</span>
        {assessment.archetypeConfidence !== null && <span>{` (confidence ${assessment.archetypeConfidence})`}</span>}
      </p>
      <p>
        <span className="font-medium">Completed: </span>
        <span>{assessment.completedAt && new Date(assessment.completedAt).toLocaleString()}</span>
      </p>
      {assessment.completedBy && <p>{`Submitted by ${assessment.completedBy}`}</p>}
      <ol className="list-decimal pl-5">
        {ranked.map((d) => (
          <li key={d.dimension} className="mb-1">
            <span className="font-medium">{DIMENSIONS.find((x) => x.value === d.dimension)?.label}: </span>
            <span>{d.rationale}</span>
          </li>
        ))}
      </ol>
      {list('Data sources', assessment.accessibleDataSources)}
      {list('Risk areas', assessment.primaryRiskAreas)}
    </section>
  );
}

export function DesignAssessmentForm({ projectId, onSubmitted }: DesignAssessmentFormProps) {
  const { currentUser } = useOrganization();
  const userId = currentUser?.userId;
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [values, setValues] = useState<FormValues>(emptyFormValues);
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const confirmRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const draft = draftStore(userId, projectId);
    setPhase({ kind: 'loading' });
    loadOrStartDesignAssessment(projectId)
      .then((assessment) => {
        if (cancelled) return;
        if (assessment.completedAt) {
          draft.write(null);
          setPhase({ kind: 'done', assessment });
          return;
        }
        setValues(draft.read() ?? emptyFormValues());
        setTouched(new Set());
        setConfirming(false);
        setSubmitError(null);
        setPhase({ kind: 'form' });
      })
      .catch((err: unknown) => {
        if (!cancelled) setPhase({ kind: 'error', message: message(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, userId, reloadKey]);

  useEffect(() => {
    if (confirming) confirmRef.current?.focus();
  }, [confirming]);

  if (phase.kind === 'loading') return <p role="status">Loading design assessment…</p>;
  if (phase.kind === 'error') {
    return (
      <div className="flex flex-col gap-2">
        <p role="alert" className="text-sm text-destructive">
          {phase.message}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={() => setReloadKey((k) => k + 1)}>
          Try again
        </Button>
      </div>
    );
  }
  if (phase.kind === 'done') return <Summary assessment={phase.assessment} />;

  const draft = draftStore(userId, projectId);
  const { valid, errors } = validateForm(values);
  const shown = (key: string, text?: string) => (touched.has(key) ? text : undefined);
  const touch = (...keys: string[]) =>
    setTouched((prev) => (keys.every((k) => prev.has(k)) ? prev : new Set([...prev, ...keys])));
  const update = (next: FormValues) => {
    setValues(next);
    draft.write(next);
  };

  const send = async () => {
    setSubmitting(true);
    setSubmitError(null);
    try {
      const assessment = await submitDesignAssessment(buildSubmitInput(projectId, values));
      draft.write(null);
      setPhase({ kind: 'done', assessment });
      onSubmitted?.(assessment);
    } catch (err: unknown) {
      setSubmitError(message(err));
      setConfirming(false);
    } finally {
      setSubmitting(false);
    }
  };

  if (confirming) {
    return (
      <div ref={confirmRef} role="group" aria-labelledby="da-confirm-title" tabIndex={-1} className="flex flex-col gap-3">
        <h3 id="da-confirm-title" className="text-base font-semibold">
          Submit this assessment?
        </h3>
        <p className="text-sm">This assessment cannot be changed after you submit it.</p>
        <div className="flex gap-2">
          <Button type="button" disabled={submitting} onClick={send}>
            {submitting ? 'Submitting…' : 'Submit assessment'}
          </Button>
          <Button type="button" variant="outline" disabled={submitting} onClick={() => setConfirming(false)}>
            Back to editing
          </Button>
        </div>
      </div>
    );
  }

  const onReview = (e: FormEvent) => {
    e.preventDefault();
    if (valid) setConfirming(true);
  };

  return (
    <form noValidate onSubmit={onReview} className="flex flex-col gap-5" aria-label="Design assessment">
      <Field id="da-archetype" label="Archetype" error={shown('archetype', errors.archetype)}>
        {(c) => (
          <select
            {...c}
            className={SELECT_CLASS}
            value={values.archetype}
            onChange={(e) => {
              update({ ...values, archetype: e.target.value as FormValues['archetype'] });
              touch('archetype');
            }}
            onBlur={() => touch('archetype')}
          >
            <option value="">Select an archetype</option>
            {ARCHETYPES.map((a) => (
              <option key={a.value} value={a.value}>
                {a.label}
              </option>
            ))}
          </select>
        )}
      </Field>

      <Field id="da-confidence" label="Confidence (optional, 0 to 1)" error={shown('confidence', errors.confidence)}>
        {(c) => (
          <Input
            {...c}
            inputMode="decimal"
            value={values.confidence}
            onChange={(e) => {
              update({ ...values, confidence: e.target.value });
              touch('confidence');
            }}
            onBlur={() => touch('confidence')}
          />
        )}
      </Field>

      <fieldset className="flex flex-col gap-4">
        <legend className="text-sm font-medium">Dimension complexity</legend>
        <p className="text-xs text-muted-foreground">Give each dimension a different rank from 1 to 4 and say why.</p>
        {values.dimensions.map((entry, i) => {
          const { dimension } = entry;
          const label = DIMENSIONS[i].label;
          const change = (patch: Partial<typeof entry>) =>
            update({ ...values, dimensions: values.dimensions.map((d, j) => (j === i ? { ...d, ...patch } : d)) });
          return (
            <div key={dimension} className="flex flex-col gap-2">
              <Field
                id={`da-rank-${dimension}`}
                label={`Rank for ${label}`}
                error={shown(`rank:${dimension}`, errors.ranks[dimension])}
              >
                {(c) => (
                  <select
                    {...c}
                    className={SELECT_CLASS}
                    value={entry.rank === null ? '' : String(entry.rank)}
                    onChange={(e) => {
                      change({ rank: e.target.value === '' ? null : Number(e.target.value) });
                      touch(`rank:${dimension}`);
                    }}
                    onBlur={() => touch(`rank:${dimension}`)}
                  >
                    <option value="">Select a rank</option>
                    {RANKS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field
                id={`da-rationale-${dimension}`}
                label={`Rationale for ${label}`}
                error={shown(`rationale:${dimension}`, errors.rationales[dimension])}
              >
                {(c) => (
                  <Textarea
                    {...c}
                    value={entry.rationale}
                    onChange={(e) => {
                      change({ rationale: e.target.value });
                      touch(`rationale:${dimension}`);
                    }}
                    onBlur={() => touch(`rationale:${dimension}`)}
                  />
                )}
              </Field>
            </div>
          );
        })}
      </fieldset>

      <EntryList
        field="dataSources"
        title="Data sources"
        noun="data source"
        help="Systems or stores the agents can reach. One per entry."
        values={values.dataSources}
        errors={errors.dataSources}
        touched={touched}
        onChange={(next) => update({ ...values, dataSources: next })}
        onTouch={touch}
      />
      <EntryList
        field="riskAreas"
        title="Primary risk areas"
        noun="risk area"
        help="The main risks for this design. One per entry."
        values={values.riskAreas}
        errors={errors.riskAreas}
        touched={touched}
        onChange={(next) => update({ ...values, riskAreas: next })}
        onTouch={touch}
      />

      {submitError && (
        <p role="alert" className="text-sm text-destructive">
          {submitError}
        </p>
      )}
      <div className="flex flex-col gap-1">
        <Button type="submit" disabled={!valid} aria-describedby={valid ? undefined : 'da-review-hint'}>
          Review and submit
        </Button>
        {!valid && (
          <p id="da-review-hint" className="text-xs text-muted-foreground">
            Complete every field to continue.
          </p>
        )}
      </div>
    </form>
  );
}

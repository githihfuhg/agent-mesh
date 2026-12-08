import React from 'react';
import { Play, Plus } from 'lucide-react';
import { testRouter } from '../api/client';
import type {
  ProfilesConfig,
  ProviderStatus,
  RouterConfig,
  RouterTestResponse,
  RunnerTarget,
  ScoreLevel,
  SpecializedRouteConfig,
} from '../api/types';
import { TargetControlRow } from '../components/TargetEditorRow';
import {
  Button,
  Checkbox,
  FormField,
  Metric,
  Panel,
  Select,
  StateBand,
  ViewHeader,
} from '../shared/ui/ui';

const SCORES: ScoreLevel[] = ['1', '2', '3', '4', '5'];

const DEFAULT_UI_ROUTE: SpecializedRouteConfig = {
  enabled: true,
  label: 'UI / Design',
  description:
    'Visual design, frontend layout, CSS/Tailwind styling, typography, animations, design systems, and UI components.',
  target: {
    runner: 'opencode',
    agent: 'coder',
    model: 'opencode-go/qwen3.8-max',
    variant: 'high',
  },
  fallback: [],
};

export function RouterView({
  config,
  providers,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
  providers: ProviderStatus[];
  onUpdateConfig: (updater: (prev: ProfilesConfig) => ProfilesConfig) => void;
}) {
  const router = config.router;
  const roleNames = Object.keys(config.roles);

  const [testPrompt, setTestPrompt] = React.useState(
    'Refactor authentication token refresh flow and add unit tests for expired sessions.',
  );
  const [testRole, setTestRole] = React.useState<string>(
    config.roles.coder_routine ? 'coder_routine' : roleNames[0] ?? 'coder_routine',
  );
  const [runningTest, setRunningTest] = React.useState(false);
  const [testError, setTestError] = React.useState<string | null>(null);
  const [testResult, setTestResult] = React.useState<RouterTestResponse | null>(null);

  const updateRouter = (updater: (prev: RouterConfig) => RouterConfig) => {
    onUpdateConfig((prev) => ({
      ...prev,
      router: updater(prev.router),
    }));
  };

  const uiRoute = router.uiRoute ?? DEFAULT_UI_ROUTE;
  const updateUiRoute = (updater: (prev: SpecializedRouteConfig) => SpecializedRouteConfig) => {
    updateRouter((r) => ({
      ...r,
      uiRoute: updater(r.uiRoute ?? DEFAULT_UI_ROUTE),
    }));
  };

  const runJudgeTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testPrompt.trim()) return;
    setRunningTest(true);
    setTestError(null);
    try {
      const res = await testRouter(testPrompt.trim(), testRole);
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningTest(false);
    }
  };

  return (
    <div className="view">
      <ViewHeader
        title="Complexity Router"
        copy="Score incoming tasks 1–5 with a judge model and map each complexity level to a model tier."
      />

      <Panel
        title="Judge & status"
        actions={
          <Checkbox
            checked={router.enabled}
            onCheckedChange={(checked) => updateRouter((r) => ({ ...r, enabled: checked }))}
          >
            Enable complexity router
          </Checkbox>
        }
      >
        <div className="grid gap-1.5">
          <span className="muted" style={{ fontSize: 'var(--text-xs)', fontWeight: 600 }}>
            Judge model
          </span>
          <TargetControlRow
            target={router.judge}
            providers={providers}
            onChange={(nextJudge) => updateRouter((r) => ({ ...r, judge: nextJudge }))}
          />
        </div>
      </Panel>

      <Panel title="Policy guardrails" subtitle="Safety thresholds applied after the judge returns a raw complexity score.">
        <div className="fields-grid-4">
          <FormField
            id="guard-confidence"
            label="Min downgrade confidence"
            hintTooltip="If judge confidence falls below this value, low scores are escalated to safer defaults."
          >
            <input
              id="guard-confidence"
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={router.minDowngradeConfidence}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  updateRouter((r) => ({
                    ...r,
                    minDowngradeConfidence: Math.min(1, Math.max(0, v)),
                  }));
                }
              }}
            />
          </FormField>

          <FormField id="guard-coding-min" label="Min coding score (1–5)">
            <Select
              id="guard-coding-min"
              value={String(router.minCodingScore)}
              options={SCORES.map((s) => ({ value: s, label: `Tier ${s}` }))}
              onValueChange={(v) =>
                updateRouter((r) => ({
                  ...r,
                  minCodingScore: Number(v) as RouterConfig['minCodingScore'],
                }))
              }
            />
          </FormField>

          <FormField id="guard-checker-min" label="Min checker score (1–5)">
            <Select
              id="guard-checker-min"
              value={String(router.minCheckerScore)}
              options={SCORES.map((s) => ({ value: s, label: `Tier ${s}` }))}
              onValueChange={(v) =>
                updateRouter((r) => ({
                  ...r,
                  minCheckerScore: Number(v) as RouterConfig['minCheckerScore'],
                }))
              }
            />
          </FormField>

          <FormField
            id="guard-risk"
            label="Risk escalation threshold"
            hintTooltip="Tasks whose estimated risk equals or exceeds this threshold escalate toward stronger models."
          >
            <input
              id="guard-risk"
              type="number"
              min={0}
              max={1}
              step={0.05}
              value={router.riskEscalationThreshold}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  updateRouter((r) => ({
                    ...r,
                    riskEscalationThreshold: Math.min(1, Math.max(0, v)),
                  }));
                }
              }}
            />
          </FormField>
        </div>
      </Panel>

      <Panel
        title="UI / Design route"
        subtitle="Dedicated model override selected automatically when the judge classifies a task as UI or visual design."
        actions={
          <Checkbox
            checked={uiRoute.enabled}
            onCheckedChange={(checked) => updateUiRoute((u) => ({ ...u, enabled: checked }))}
          >
            Enable UI route
          </Checkbox>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            aria-label="UI route label"
            value={uiRoute.label}
            style={{ maxWidth: '220px' }}
            onChange={(e) => updateUiRoute((u) => ({ ...u, label: e.target.value }))}
          />
          <input
            type="text"
            aria-label="UI route classification criteria"
            className="flex-1 min-w-[240px]"
            value={uiRoute.description}
            onChange={(e) => updateUiRoute((u) => ({ ...u, description: e.target.value }))}
          />
        </div>

        <div className="grid gap-1.5">
          <span className="muted" style={{ fontSize: 'var(--text-xs)', fontWeight: 600 }}>
            Primary UI / Design model
          </span>
          <TargetControlRow
            target={uiRoute.target}
            providers={providers}
            onChange={(nextTarget) => updateUiRoute((u) => ({ ...u, target: nextTarget }))}
          />
        </div>

        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="muted" style={{ fontSize: 'var(--text-xs)', fontWeight: 600 }}>
              UI fallback targets ({uiRoute.fallback?.length ?? 0})
            </span>
            <Button
              icon={Plus}
              onClick={() => {
                const ready = providers.find((p) => p.authStatus === 'ok') ?? providers[0];
                const extra: RunnerTarget = {
                  runner: ready?.runner ?? 'codex',
                  model: ready?.models[0],
                  variant: 'high',
                };
                updateUiRoute((u) => ({
                  ...u,
                  fallback: [...(u.fallback ?? []), extra],
                }));
              }}
            >
              Add fallback
            </Button>
          </div>

          {(uiRoute.fallback ?? []).map((fb, idx) => (
            <TargetControlRow
              key={`ui-fb-${idx}`}
              target={fb}
              providers={providers}
              onChange={(nextFb) =>
                updateUiRoute((u) => ({
                  ...u,
                  fallback: (u.fallback ?? []).map((item, i) => (i === idx ? nextFb : item)),
                }))
              }
              onRemove={() =>
                updateUiRoute((u) => ({
                  ...u,
                  fallback: (u.fallback ?? []).filter((_, i) => i !== idx),
                }))
              }
            />
          ))}
        </div>
      </Panel>

      <Panel title="Score map (1–5)" subtitle="Primary provider, model, and reasoning effort selected for each complexity tier.">
        <div className="chain-list">
          {SCORES.map((scoreKey) => {
            const tier = router.scoreMap[scoreKey];
            return (
              <div
                key={scoreKey}
                className="grid gap-2 p-3 border border-[var(--border)] rounded-[var(--radius)] bg-[var(--surface-1)]"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rank-num">{scoreKey}</span>
                  <input
                    type="text"
                    aria-label={`Tier ${scoreKey} label`}
                    value={tier.label}
                    style={{ maxWidth: '220px' }}
                    onChange={(e) =>
                      updateRouter((r) => ({
                        ...r,
                        scoreMap: {
                          ...r.scoreMap,
                          [scoreKey]: { ...tier, label: e.target.value },
                        },
                      }))
                    }
                  />
                  <input
                    type="text"
                    aria-label={`Tier ${scoreKey} description`}
                    className="flex-1 min-w-[200px]"
                    value={tier.description}
                    onChange={(e) =>
                      updateRouter((r) => ({
                        ...r,
                        scoreMap: {
                          ...r.scoreMap,
                          [scoreKey]: { ...tier, description: e.target.value },
                        },
                      }))
                    }
                  />
                </div>

                <TargetControlRow
                  target={tier.target}
                  providers={providers}
                  onChange={(nextTarget) =>
                    updateRouter((r) => ({
                      ...r,
                      scoreMap: {
                        ...r.scoreMap,
                        [scoreKey]: { ...tier, target: nextTarget },
                      },
                    }))
                  }
                />
              </div>
            );
          })}
        </div>
      </Panel>

      <Panel
        title="Test judge classification"
        subtitle="Runs the saved judge configuration against a sample prompt without executing the task."
      >
        <form className="panel-stack" onSubmit={runJudgeTest}>
          <FormField id="judge-test-prompt" label="Task prompt">
            <textarea
              id="judge-test-prompt"
              value={testPrompt}
              onChange={(e) => setTestPrompt(e.target.value)}
            />
          </FormField>

          <div className="flex flex-wrap items-end gap-3">
            <div style={{ width: '220px' }}>
              <FormField id="judge-test-role" label="Target role">
                <Select
                  id="judge-test-role"
                  value={testRole}
                  options={roleNames.map((n) => ({ value: n, label: n }))}
                  onValueChange={setTestRole}
                />
              </FormField>
            </div>
            <Button primary type="submit" icon={Play} loading={runningTest}>
              Run judge
            </Button>
          </div>
        </form>

        {testError ? <StateBand tone="danger">{testError}</StateBand> : null}

        {testResult ? (
          <div className="grid gap-3 pt-2 border-t border-[var(--border)]">
            <div className="mini-grid cols-4">
              <Metric label="Raw score" value={testResult.judge.rawScore} />
              <Metric label="Effective score" value={testResult.judge.effectiveScore} />
              <Metric
                label="Confidence"
                value={
                  testResult.judge.confidence !== null
                    ? `${Math.round(testResult.judge.confidence * 100)}%`
                    : '—'
                }
              />
              <Metric
                label="Risk"
                value={
                  testResult.judge.risky !== null
                    ? `${Math.round(testResult.judge.risky * 100)}%`
                    : '—'
                }
              />
            </div>

            <dl>
              <div className="config-row">
                <dt>Category / Route</dt>
                <dd className="mono">
                  {testResult.judge.category ?? 'general'} ({testResult.judge.matchedRoute ?? 'score'})
                </dd>
              </div>
              <div className="config-row">
                <dt>Selected target</dt>
                <dd className="mono">
                  {testResult.selectedTarget
                    ? `${testResult.selectedTarget.runner} / ${testResult.selectedTarget.model ?? 'default'} (${testResult.selectedTarget.variant ?? 'auto'})`
                    : '—'}
                </dd>
              </div>
              <div className="config-row">
                <dt>Policy note</dt>
                <dd>{testResult.judge.policyNote || '—'}</dd>
              </div>
              <div className="config-row">
                <dt>Reason</dt>
                <dd>{testResult.judge.reason || '—'}</dd>
              </div>
            </dl>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

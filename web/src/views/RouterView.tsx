import React from 'react';
import { ChevronDown, ChevronUp, Plus } from 'lucide-react';
import { testRouter } from '../api/client';
import type {
  PresetSummary,
  ProfilesConfig,
  ProviderStatus,
  RouterConfig,
  RouterTestResponse,
  RunnerTarget,
  ScoreLevel,
  SpecializedRouteConfig,
} from '../api/types';
import { TargetControlRow } from '../components/TargetEditorRow';
import { cx } from '../shared/lib/cn';
import {
  Button,
  Checkbox,
  FormField,
  Section,
  SegmentedControl,
  Select,
  StateBand,
} from '../shared/ui/ui';

const SCORES: ScoreLevel[] = ['1', '2', '3', '4', '5'];

const DEFAULT_UI_ROUTE: SpecializedRouteConfig = {
  enabled: true,
  label: 'UI / Design',
  description:
    'Visual design, frontend layout, CSS/Tailwind styling, typography, animations, design systems, and UI components.',
  target: {
    runner: 'antigravity',
    model: 'gemini-4-neon-high',
  },
  fallback: [],
};

const SAMPLE_PROMPTS: Array<{ id: string; label: string; role: string; prompt: string }> = [
  {
    id: 'lookup',
    label: 'Lookup auth files',
    role: 'research',
    prompt: 'Find all places where auth tokens are refreshed and summarize.',
  },
  {
    id: 'tests',
    label: 'Add unit tests',
    role: 'coder_routine',
    prompt: 'Add unit tests for token refresh expiration edge cases.',
  },
  {
    id: 'ui',
    label: 'Redesign sidebar CSS',
    role: 'coder_routine',
    prompt: 'Redesign sidebar layout and Tailwind spacing for dark mode.',
  },
  {
    id: 'risk',
    label: 'Prod DB migration',
    role: 'coder_routine',
    prompt: 'Write production database migration to split user billing accounts table.',
  },
  {
    id: 'review',
    label: 'Security review',
    role: 'checker',
    prompt: 'Security review of OAuth callback handler and session cookies.',
  },
  {
    id: 'qa',
    label: 'Playwright QA',
    role: 'manual_tester',
    prompt: 'Start the dev server, open Playwright/Chrome DevTools, and verify the login flow.',
  },
  {
    id: 'architect',
    label: 'Migration architecture',
    role: 'architect',
    prompt:
      'Review our pre-implementation plan for a zero-downtime 24k-record tenant migration with dual-write and rollback checkpoints.',
  },
  {
    id: 'security',
    label: 'Defensive audit',
    role: 'security',
    prompt:
      'Run an authorized defensive security audit of JWT auth middleware, Vault token encryption at rest, and Docker container permissions.',
  },
];

function formatShortTarget(target: RunnerTarget): string {
  const model = target.model ?? 'default';
  const variant = target.variant ? `#${target.variant}` : '';
  if (target.runner === 'opencode') {
    const clean = model.replace(/^opencode-go\//, 'go:');
    return `${clean}${variant}`;
  }
  if (target.runner === 'antigravity') {
    return `agy:${model}${variant}`;
  }
  return `${target.runner}:${model}${variant}`;
}

export function RouterView({
  config,
  providers,
  presets,
  applyingPreset,
  onApplyPreset,
  onOpenSavePreset,
  onUpdateConfig,
}: {
  config: ProfilesConfig;
  providers: ProviderStatus[];
  presets: PresetSummary[];
  applyingPreset: string | null;
  onApplyPreset: (presetId: string) => void;
  onOpenSavePreset: () => void;
  onUpdateConfig: (updater: (prev: ProfilesConfig) => ProfilesConfig) => void;
}) {
  const router = config.router;
  const roleNames = Object.keys(config.roles);

  const [judgeEditOpen, setJudgeEditOpen] = React.useState(true);
  const [guardsEditOpen, setGuardsEditOpen] = React.useState(false);
  const [expandedRoute, setExpandedRoute] = React.useState<string | null>(null);

  const [testPrompt, setTestPrompt] = React.useState(
    'Add unit tests for token refresh expiration edge cases.',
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

  const judgeFallbacks = router.judgeFallback ?? [];
  const updateJudgeFallback = (updater: (prev: RunnerTarget[]) => RunnerTarget[]) => {
    updateRouter((r) => {
      const next = updater(r.judgeFallback ?? []);
      return { ...r, judgeFallback: next.length > 0 ? next : undefined };
    });
  };

  const executeJudgeTest = async (promptText: string, roleName: string) => {
    if (!promptText.trim()) return;
    setRunningTest(true);
    setTestError(null);
    try {
      const res = await testRouter(promptText.trim(), roleName);
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningTest(false);
    }
  };

  const effectiveRole: string | null = roleNames.includes(testRole) ? testRole : roleNames[0] ?? null;

  const handleSubmitTest = (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveRole) {
      setTestError('No roles configured.');
      return;
    }
    void executeJudgeTest(testPrompt, effectiveRole);
  };

  const handleSampleClick = (sample: (typeof SAMPLE_PROMPTS)[number]) => {
    if (!effectiveRole) {
      setTestError('No roles configured.');
      return;
    }
    const targetRole = roleNames.includes(sample.role) ? sample.role : effectiveRole;
    setTestRole(targetRole);
    setTestPrompt(sample.prompt);
    void executeJudgeTest(sample.prompt, targetRole);
  };

  const defaultFallbackTarget = (): RunnerTarget => {
    const ready = providers.find((p) => p.authStatus === 'ok') ?? providers[0];
    return {
      runner: ready?.runner ?? 'opencode',
      model: ready?.models[0],
      variant: 'high',
    };
  };

  const matchedRouteId = React.useMemo<string | null>(() => {
    if (!testResult) return null;
    if (testResult.judge.matchedRoute === 'ui') return 'ui';
    if (testResult.judge.matchedRoute === 'role') return null;
    const eff = testResult.judge.effectiveScore;
    if (eff >= 1 && eff <= 5) return String(eff);
    return null;
  }, [testResult]);

  const activePresetId =
    config.activePreset ?? presets.find((p) => p.active)?.id ?? '';
  const judgeTimeoutSec = Math.round((router.judge.timeoutMs ?? 25_000) / 1000);

  return (
    <div className="view">
      {/* Judge & Guardrails */}
      <Section
        title="Router"
        meta={activePresetId || undefined}
        padded
        actions={
          <>
            <Checkbox
              checked={router.enabled}
              onCheckedChange={(checked) => updateRouter((r) => ({ ...r, enabled: checked }))}
            >
              Enabled
            </Checkbox>
            {presets.length > 0 && presets.length <= 3 ? (
              <SegmentedControl
                value={activePresetId}
                options={presets.map((p) => ({
                  value: p.id,
                  label: p.id,
                  disabled: applyingPreset !== null,
                }))}
                onValueChange={(nextId) => {
                  if (nextId && nextId !== activePresetId) {
                    onApplyPreset(nextId);
                  }
                }}
              />
            ) : presets.length > 3 ? (
              <div style={{ minWidth: '170px' }}>
                <Select
                  aria-label="Active preset"
                  value={activePresetId}
                  disabled={applyingPreset !== null}
                  options={presets.map((p) => ({ value: p.id, label: p.name }))}
                  onValueChange={(nextId) => {
                    if (nextId && nextId !== activePresetId) {
                      onApplyPreset(nextId);
                    }
                  }}
                />
              </div>
            ) : null}
            <Button ghost icon={Plus} onClick={onOpenSavePreset}>
              Save preset
            </Button>
          </>
        }
      >
        <div className="router-summary-grid">
          <div className="router-summary-col">
            <div className="router-summary-head">
              <span className="router-summary-label">Router model (judge)</span>
              <button
                type="button"
                className="link-btn"
                style={{ fontSize: 'var(--text-xs)' }}
                aria-expanded={judgeEditOpen}
                onClick={() => setJudgeEditOpen((v) => !v)}
              >
                {judgeEditOpen ? 'Collapse' : 'Edit model & fallbacks'}
              </button>
            </div>
            <div className="mono" style={{ fontSize: 'var(--text-xs)', color: 'var(--fg-strong)' }}>
              {router.judge.runner} / {router.judge.model ?? 'default'}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {router.judge.variant ? <span className="tag">{router.judge.variant}</span> : null}
              <span className="muted" style={{ fontSize: 'var(--text-xs)' }}>
                {judgeTimeoutSec}s timeout
              </span>
            </div>
            {judgeFallbacks.length > 0 ? (
              <div
                className="mono muted"
                style={{ fontSize: 'var(--text-xs)', overflowWrap: 'anywhere' }}
                title={judgeFallbacks.map(formatShortTarget).join(' → ')}
              >
                {judgeFallbacks.length} fallback{judgeFallbacks.length === 1 ? '' : 's'}:{' '}
                {judgeFallbacks.map(formatShortTarget).join(' → ')}
              </div>
            ) : null}
          </div>

          <div className="router-summary-col">
            <div className="router-summary-head">
              <span className="router-summary-label">Guardrails</span>
              <button
                type="button"
                className="link-btn"
                style={{ fontSize: 'var(--text-xs)' }}
                onClick={() => setGuardsEditOpen((v) => !v)}
              >
                {guardsEditOpen ? 'Done' : 'Edit'}
              </button>
            </div>
            <div className="router-guard-row">
              <span className="tag tag-warn">
                Risk ≥ {router.riskEscalationThreshold.toFixed(2)} → Tier 5
              </span>
              <span className="tag">
                Confidence &lt; {router.minDowngradeConfidence.toFixed(2)} → Tier 3+
              </span>
              <span className="tag">Coding → Tier {router.minCodingScore}+</span>
              <span className="tag">Checker → Tier {router.minCheckerScore}+</span>
            </div>
          </div>
        </div>

        {judgeEditOpen ? (
          <div className="grid gap-3 pt-3 surface-divider">
            <TargetControlRow
              target={router.judge}
              providers={providers}
              onChange={(nextJudge) => updateRouter((r) => ({ ...r, judge: nextJudge }))}
            />
            <FormField id="judge-timeout-ms" label="Timeout (ms)">
              <input
                id="judge-timeout-ms"
                type="number"
                className="mono"
                min={5000}
                step={5000}
                style={{ maxWidth: '140px' }}
                value={router.judge.timeoutMs ?? 25_000}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 5000) {
                    updateRouter((r) => ({
                      ...r,
                      judge: { ...r.judge, timeoutMs: Math.round(v) },
                    }));
                  }
                }}
              />
            </FormField>

            <div className="grid gap-2 pt-3 surface-divider">
              <div className="router-summary-head">
                <span className="router-summary-label">Router fallback chain ({judgeFallbacks.length})</span>
                <Button
                  ghost
                  onClick={() => updateJudgeFallback((prev) => [...prev, defaultFallbackTarget()])}
                >
                  + Add fallback
                </Button>
              </div>

              {judgeFallbacks.map((fb, idx) => (
                <TargetControlRow
                  key={`judge-fb-${idx}`}
                  target={fb}
                  providers={providers}
                  showReorder
                  canMoveUp={idx > 0}
                  canMoveDown={idx < judgeFallbacks.length - 1}
                  onMoveUp={() =>
                    updateJudgeFallback((prev) => {
                      const next = [...prev];
                      if (idx > 0) {
                        [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                      }
                      return next;
                    })
                  }
                  onMoveDown={() =>
                    updateJudgeFallback((prev) => {
                      const next = [...prev];
                      if (idx < next.length - 1) {
                        [next[idx], next[idx + 1]] = [next[idx + 1]!, next[idx]!];
                      }
                      return next;
                    })
                  }
                  onChange={(nextFb) =>
                    updateJudgeFallback((prev) =>
                      prev.map((item, i) => (i === idx ? nextFb : item)),
                    )
                  }
                  onRemove={() => updateJudgeFallback((prev) => prev.filter((_, i) => i !== idx))}
                />
              ))}
            </div>
          </div>
        ) : null}

        {guardsEditOpen ? (
          <div className="fields-grid-4 pt-3 surface-divider">
            <FormField
              id="guard-risk"
              label="Risk escalation"
              hintTooltip="Tasks at or above this risk score escalate to Tier 5."
            >
              <input
                id="guard-risk"
                type="number"
                className="mono"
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

            <FormField
              id="guard-confidence"
              label="Min confidence"
              hintTooltip="Low scores hold at Tier 3 when judge confidence falls below this threshold."
            >
              <input
                id="guard-confidence"
                type="number"
                className="mono"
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

            <FormField id="guard-coding-min" label="Min coding tier">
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

            <FormField id="guard-checker-min" label="Min checker tier">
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
          </div>
        ) : null}
      </Section>

      {/* Test judge */}
      <Section
        title="Test judge"
        padded
        actions={SAMPLE_PROMPTS.map((sample) => (
          <Button
            key={sample.id}
            ghost
            disabled={runningTest || roleNames.length === 0}
            onClick={() => handleSampleClick(sample)}
          >
            {sample.label}
          </Button>
        ))}
      >
        <form className="router-sim-form" onSubmit={handleSubmitTest}>
          <FormField id="judge-test-role" label="Role">
            <Select
              id="judge-test-role"
              value={testRole}
              options={roleNames.map((n) => ({ value: n, label: n }))}
              onValueChange={setTestRole}
            />
          </FormField>

          <FormField id="judge-test-prompt" label="Prompt">
            <input
              id="judge-test-prompt"
              type="text"
              value={testPrompt}
              onChange={(e) => setTestPrompt(e.target.value)}
            />
          </FormField>

          <Button primary type="submit" loading={runningTest} disabled={roleNames.length === 0}>
            Run test
          </Button>
        </form>

        {testError ? <StateBand tone="danger">{testError}</StateBand> : null}

        {testResult ? (
          <div className="router-trace">
            <div className="router-trace-main">
              <span className="tag tag-good">
                {testResult.judge.matchedRoute === 'ui'
                  ? 'UI'
                  : testResult.judge.matchedRoute === 'role'
                    ? 'Role'
                    : `Tier ${testResult.judge.effectiveScore}`}
              </span>
              <span>
                {testResult.judge.reason || 'Classified'} (raw {testResult.judge.rawScore}
                {testResult.judge.confidence !== null
                  ? `, conf ${Math.round(testResult.judge.confidence * 100)}%`
                  : ''}
                {testResult.judge.risky !== null
                  ? `, risk ${testResult.judge.risky.toFixed(2)}`
                  : ''}
                )
              </span>
              {testResult.judge.policyNote ? (
                <span className="tag tag-warn">{testResult.judge.policyNote}</span>
              ) : null}
            </div>
            <div className="mono muted">
              {testResult.chain.length > 0
                ? testResult.chain.map(formatShortTarget).join(' → ')
                : '—'}
            </div>
          </div>
        ) : null}
      </Section>

      {/* Unified Routes table inside a single .surface */}
      <Section title="Routes" meta="UI, 1–5">
        <div className="route-list">
          {/* UI / Design route */}
          {(() => {
            const isExpanded = expandedRoute === 'ui';
            const isMatched = matchedRouteId === 'ui';
            const fallbacks = uiRoute.fallback ?? [];
            return (
              <div className={cx('route-row', isMatched && 'is-matched')}>
                <button
                  type="button"
                  className="route-summary"
                  aria-expanded={isExpanded}
                  onClick={() => setExpandedRoute(isExpanded ? null : 'ui')}
                >
                  <div className="route-left">
                    <span className="route-rank">UI</span>
                    <div className="route-meta">
                      <div className="route-title-row">
                        <span className="route-name">{uiRoute.label}</span>
                        {isMatched ? <span className="tag tag-good">Matched</span> : null}
                        {!uiRoute.enabled ? <span className="tag">Disabled</span> : null}
                      </div>
                      <p className="route-desc">{uiRoute.description}</p>
                    </div>
                  </div>
                  <div className="route-right">
                    <span className="tag">{formatShortTarget(uiRoute.target)}</span>
                    {fallbacks.map((fb, idx) => (
                      <span key={`ui-fb-pill-${idx}`} className="route-fb-pill">
                        {formatShortTarget(fb)}
                      </span>
                    ))}
                    {isExpanded ? (
                      <ChevronUp size={14} className="muted" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} className="muted" aria-hidden="true" />
                    )}
                  </div>
                </button>

                {isExpanded ? (
                  <div className="route-editor">
                    <Checkbox
                      checked={uiRoute.enabled}
                      onCheckedChange={(checked) =>
                        updateUiRoute((u) => ({ ...u, enabled: checked }))
                      }
                    >
                      Enabled
                    </Checkbox>

                    <div className="fields-grid-2">
                      <FormField id="ui-route-label" label="Label">
                        <input
                          id="ui-route-label"
                          type="text"
                          value={uiRoute.label}
                          onChange={(e) =>
                            updateUiRoute((u) => ({ ...u, label: e.target.value }))
                          }
                        />
                      </FormField>

                      <FormField id="ui-route-criteria" label="Match criteria">
                        <input
                          id="ui-route-criteria"
                          type="text"
                          value={uiRoute.description}
                          onChange={(e) =>
                            updateUiRoute((u) => ({ ...u, description: e.target.value }))
                          }
                        />
                      </FormField>
                    </div>

                    <div className="grid gap-1.5">
                      <span className="router-summary-label">Primary model</span>
                      <TargetControlRow
                        target={uiRoute.target}
                        providers={providers}
                        onChange={(nextTarget) =>
                          updateUiRoute((u) => ({ ...u, target: nextTarget }))
                        }
                      />
                    </div>

                    <div className="grid gap-2 pt-3 surface-divider">
                      <div className="router-summary-head">
                        <span className="router-summary-label">Fallback chain ({fallbacks.length})</span>
                        <Button
                          ghost
                          onClick={() =>
                            updateUiRoute((u) => ({
                              ...u,
                              fallback: [...(u.fallback ?? []), defaultFallbackTarget()],
                            }))
                          }
                        >
                          + Add fallback
                        </Button>
                      </div>

                      {fallbacks.map((fb, idx) => (
                        <TargetControlRow
                          key={`ui-fb-${idx}`}
                          target={fb}
                          providers={providers}
                          showReorder
                          canMoveUp={idx > 0}
                          canMoveDown={idx < fallbacks.length - 1}
                          onMoveUp={() =>
                            updateUiRoute((u) => {
                              const next = [...(u.fallback ?? [])];
                              if (idx > 0) {
                                [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                              }
                              return { ...u, fallback: next };
                            })
                          }
                          onMoveDown={() =>
                            updateUiRoute((u) => {
                              const next = [...(u.fallback ?? [])];
                              if (idx < next.length - 1) {
                                [next[idx], next[idx + 1]] = [next[idx + 1]!, next[idx]!];
                              }
                              return { ...u, fallback: next };
                            })
                          }
                          onChange={(nextFb) =>
                            updateUiRoute((u) => ({
                              ...u,
                              fallback: (u.fallback ?? []).map((item, i) =>
                                i === idx ? nextFb : item,
                              ),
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
                  </div>
                ) : null}
              </div>
            );
          })()}

          {/* Complexity tiers 1-5 */}
          {SCORES.map((scoreKey) => {
            const tier = router.scoreMap[scoreKey];
            const scoreNum = Number(scoreKey);
            const isExpanded = expandedRoute === scoreKey;
            const isMatched = matchedRouteId === scoreKey;
            const fallbacks = tier.fallback ?? [];

            const updateTier = (updater: (prev: typeof tier) => typeof tier) => {
              updateRouter((r) => ({
                ...r,
                scoreMap: {
                  ...r.scoreMap,
                  [scoreKey]: updater(r.scoreMap[scoreKey]),
                },
              }));
            };

            return (
              <div key={scoreKey} className={cx('route-row', isMatched && 'is-matched')}>
                <button
                  type="button"
                  className="route-summary"
                  aria-expanded={isExpanded}
                  onClick={() => setExpandedRoute(isExpanded ? null : scoreKey)}
                >
                  <div className="route-left">
                    <span className="route-rank">{scoreKey}</span>
                    <div className="route-meta">
                      <div className="route-title-row">
                        <span className="route-name">{tier.label}</span>
                        {isMatched ? <span className="tag tag-good">Matched</span> : null}
                        {scoreNum === router.minCodingScore ? (
                          <span className="tag">Coding floor</span>
                        ) : null}
                        {scoreNum === router.minCheckerScore ? (
                          <span className="tag">Checker floor</span>
                        ) : null}
                        {scoreKey === '5' ? (
                          <span className="tag tag-warn">
                            Risk ≥ {router.riskEscalationThreshold.toFixed(2)}
                          </span>
                        ) : null}
                      </div>
                      <p className="route-desc">{tier.description}</p>
                    </div>
                  </div>

                  <div className="route-right">
                    <span className="tag">{formatShortTarget(tier.target)}</span>
                    {fallbacks.map((fb, idx) => (
                      <span key={`tier-${scoreKey}-fb-pill-${idx}`} className="route-fb-pill">
                        {formatShortTarget(fb)}
                      </span>
                    ))}
                    {isExpanded ? (
                      <ChevronUp size={14} className="muted" aria-hidden="true" />
                    ) : (
                      <ChevronDown size={14} className="muted" aria-hidden="true" />
                    )}
                  </div>
                </button>

                {isExpanded ? (
                  <div className="route-editor">
                    <div className="fields-grid-2">
                      <FormField id={`tier-${scoreKey}-label`} label="Label">
                        <input
                          id={`tier-${scoreKey}-label`}
                          type="text"
                          value={tier.label}
                          onChange={(e) => updateTier((t) => ({ ...t, label: e.target.value }))}
                        />
                      </FormField>

                      <FormField id={`tier-${scoreKey}-desc`} label="Match criteria">
                        <input
                          id={`tier-${scoreKey}-desc`}
                          type="text"
                          value={tier.description}
                          onChange={(e) =>
                            updateTier((t) => ({ ...t, description: e.target.value }))
                          }
                        />
                      </FormField>
                    </div>

                    <div className="grid gap-1.5">
                      <span className="router-summary-label">Primary model</span>
                      <TargetControlRow
                        target={tier.target}
                        providers={providers}
                        onChange={(nextTarget) => updateTier((t) => ({ ...t, target: nextTarget }))}
                      />
                    </div>

                    <div className="grid gap-2 pt-3 surface-divider">
                      <div className="router-summary-head">
                        <span className="router-summary-label">Fallback chain ({fallbacks.length})</span>
                        <Button
                          ghost
                          onClick={() =>
                            updateTier((t) => ({
                              ...t,
                              fallback: [...(t.fallback ?? []), defaultFallbackTarget()],
                            }))
                          }
                        >
                          + Add fallback
                        </Button>
                      </div>

                      {fallbacks.map((fb, idx) => (
                        <TargetControlRow
                          key={`tier-${scoreKey}-fb-${idx}`}
                          target={fb}
                          providers={providers}
                          showReorder
                          canMoveUp={idx > 0}
                          canMoveDown={idx < fallbacks.length - 1}
                          onMoveUp={() =>
                            updateTier((t) => {
                              const next = [...(t.fallback ?? [])];
                              if (idx > 0) {
                                [next[idx - 1], next[idx]] = [next[idx]!, next[idx - 1]!];
                              }
                              return { ...t, fallback: next };
                            })
                          }
                          onMoveDown={() =>
                            updateTier((t) => {
                              const next = [...(t.fallback ?? [])];
                              if (idx < next.length - 1) {
                                [next[idx], next[idx + 1]] = [next[idx + 1]!, next[idx]!];
                              }
                              return { ...t, fallback: next };
                            })
                          }
                          onChange={(nextFb) =>
                            updateTier((t) => ({
                              ...t,
                              fallback: (t.fallback ?? []).map((item, i) =>
                                i === idx ? nextFb : item,
                              ),
                            }))
                          }
                          onRemove={() =>
                            updateTier((t) => ({
                              ...t,
                              fallback: (t.fallback ?? []).filter((_, i) => i !== idx),
                            }))
                          }
                        />
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </Section>
    </div>
  );
}

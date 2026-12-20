import React from 'react';
import { ArrowDown, ArrowUp, GripVertical, Trash2 } from 'lucide-react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import {
  RUNNERS,
  VARIANTS,
  type ModelLedgerStats,
  type ProviderStatus,
  type RunnerKind,
  type RunnerTarget,
  type VariantLevel,
} from '../api/types';
import { cx } from '../shared/lib/cn';
import { lookupModelSpeed } from '../shared/lib/format';
import {
  ModelPickerDialog,
  ModelSpeedLabel,
  providerLabel,
  providerTone,
  splitModelId,
} from '../shared/ui/model-picker';
import { IconButton, Select, StatusText } from '../shared/ui/ui';

export function TargetControlRow({
  target,
  byModel,
  providers,
  onChange,
  leading,
  trailing,
  showReorder,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  onRemove,
  className,
  rowRef,
  rowStyle,
  dragHandleProps,
}: {
  target: RunnerTarget;
  byModel?: Record<string, ModelLedgerStats>;
  providers: ProviderStatus[];
  onChange: (next: RunnerTarget) => void;
  leading?: React.ReactNode;
  trailing?: React.ReactNode;
  showReorder?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRemove?: () => void;
  className?: string;
  rowRef?: (node: HTMLElement | null) => void;
  rowStyle?: React.CSSProperties;
  dragHandleProps?: React.HTMLAttributes<HTMLButtonElement>;
}) {
  const [pickerOpen, setPickerOpen] = React.useState(false);
  const providerStatus = providers.find((p) => p.runner === target.runner);
  const statusTone = providerTone(providerStatus);
  const hasIssue = providerStatus && providerStatus.authStatus !== 'ok';

  const runnerOptions = React.useMemo(
    () =>
      RUNNERS.map((runner) => ({
        value: runner,
        label: runner,
      })),
    [],
  );

  const hasActions = Boolean(trailing || showReorder || onRemove);
  const parts = target.model ? splitModelId(target.model) : null;
  const speed = lookupModelSpeed(byModel, target.runner, target.model, target.variant);

  return (
    <div
      ref={rowRef}
      style={rowStyle}
      className={cx(
        'chain-row',
        Boolean(leading || dragHandleProps) && 'has-leading',
        hasActions && 'has-actions',
        className,
      )}
    >
      {leading ? (
        leading
      ) : dragHandleProps ? (
        <button
          type="button"
          className="drag-handle"
          aria-label="Drag to reorder"
          {...dragHandleProps}
        >
          <GripVertical size={14} aria-hidden="true" />
        </button>
      ) : null}

      <Select
        aria-label="Provider"
        value={target.runner}
        options={runnerOptions}
        onValueChange={(next) => {
          const nextRunner = next as RunnerKind;
          onChange({
            ...target,
            runner: nextRunner,
            model: nextRunner === target.runner ? target.model : undefined,
          });
        }}
      />

      <button
        type="button"
        className="model-trigger"
        title={target.model || 'Runner default model'}
        onClick={() => setPickerOpen(true)}
      >
        <span className="model-trigger-main">
          {!hasIssue ? (
            <span
              className={cx('status-dot', `tone-${statusTone}`)}
              title={providerLabel(providerStatus)}
              aria-hidden="true"
            />
          ) : null}
          <span className={cx('model-trigger-name', !parts && 'is-default')}>
            {parts ? (
              <>
                {parts.prefix ? <span className="model-prefix">{parts.prefix}</span> : null}
                <span className="model-id">{parts.name}</span>
              </>
            ) : (
              'Default model'
            )}
          </span>
        </span>
        {speed ? <ModelSpeedLabel speed={speed} badge /> : null}
        {hasIssue ? (
          <StatusText tone={statusTone}>{providerLabel(providerStatus)}</StatusText>
        ) : null}
      </button>

      <Select
        aria-label="Reasoning effort"
        title="Reasoning effort"
        value={target.variant ?? ''}
        options={VARIANTS}
        onValueChange={(next) =>
          onChange({
            ...target,
            variant: next ? (next as VariantLevel) : undefined,
          })
        }
      />

      {hasActions ? (
        <div className="chain-actions">
          {trailing}
          {showReorder ? (
            <>
              <IconButton
                ghost
                icon={ArrowUp}
                aria-label="Move up"
                title="Move up"
                disabled={!canMoveUp}
                onClick={onMoveUp}
              />
              <IconButton
                ghost
                icon={ArrowDown}
                aria-label="Move down"
                title="Move down"
                disabled={!canMoveDown}
                onClick={onMoveDown}
              />
            </>
          ) : null}
          {onRemove ? (
            <IconButton
              ghost
              danger
              icon={Trash2}
              aria-label="Remove target"
              title="Remove target"
              onClick={onRemove}
            />
          ) : null}
        </div>
      ) : null}

      <ModelPickerDialog
        open={pickerOpen}
        byModel={byModel}
        onOpenChange={setPickerOpen}
        providers={providers}
        currentRunner={target.runner}
        currentModel={target.model}
        onSelect={(runner, model) =>
          onChange({
            ...target,
            runner,
            model,
          })
        }
      />
    </div>
  );
}

export function SortableChainRow({
  id,
  index,
  total,
  target,
  byModel,
  providers,
  onChange,
  onMoveUp,
  onMoveDown,
  onRemove,
}: {
  id: string;
  index: number;
  total: number;
  target: RunnerTarget;
  byModel?: Record<string, ModelLedgerStats>;
  providers: ProviderStatus[];
  onChange: (next: RunnerTarget) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onRemove: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
  };

  return (
    <TargetControlRow
      rowRef={setNodeRef}
      rowStyle={style}
      className={isDragging ? 'is-dragging' : undefined}
      target={target}
      byModel={byModel}
      providers={providers}
      onChange={onChange}
      leading={
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            className="drag-handle"
            aria-label={`Drag priority ${index + 1}`}
            {...attributes}
            {...listeners}
          >
            <GripVertical size={14} aria-hidden="true" />
          </button>
          <span className="rank-num">{index + 1}</span>
        </div>
      }
      showReorder
      canMoveUp={index > 0}
      canMoveDown={index < total - 1}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      onRemove={onRemove}
    />
  );
}

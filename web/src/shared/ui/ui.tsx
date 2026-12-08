import React from 'react';
import {
  AlertTriangle,
  Info,
  Loader2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { Tone } from '../../api/types';
import { cx } from '../lib/cn';
import { CheckboxRoot } from './primitives/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './primitives/dialog';
import {
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectRoot,
  SelectTrigger,
  SelectValue,
} from './primitives/select';
import { Tooltip, TooltipContent, TooltipTrigger } from './primitives/tooltip';

export interface SelectOption {
  value: string;
  label: React.ReactNode;
  disabled?: boolean;
  group?: string;
}

const emptyOptionValue = '__empty__';
const toItemValue = (value: string) => (value === '' ? emptyOptionValue : value);
const fromItemValue = (value: string) => (value === emptyOptionValue ? '' : value);

type SelectProps = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'defaultValue' | 'name' | 'onChange' | 'value'
> & {
  value?: string;
  options: SelectOption[];
  onValueChange?: (value: string) => void;
};

export function Select({
  value = '',
  options,
  onValueChange,
  className = '',
  disabled,
  id,
  ...buttonProps
}: SelectProps) {
  const hasSelectedOption = options.some((o) => o.value === value);
  const groups = options.reduce<Array<{ label?: string; options: SelectOption[] }>>((result, option) => {
    const last = result[result.length - 1];
    if (last && last.label === option.group) last.options.push(option);
    else result.push({ label: option.group, options: [option] });
    return result;
  }, []);

  return (
    <div className={cx('app-select', disabled && 'is-disabled', className)}>
      <SelectRoot
        value={hasSelectedOption ? toItemValue(value) : undefined}
        disabled={disabled}
        onValueChange={(next) => onValueChange?.(fromItemValue(next))}
      >
        <SelectTrigger {...buttonProps} id={id}>
          <SelectValue>
            {hasSelectedOption ? options.find((o) => o.value === value)?.label : value}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          {groups.map((group, index) =>
            group.label ? (
              <SelectGroup key={`${group.label}:${index}`}>
                <SelectLabel>{group.label}</SelectLabel>
                {group.options.map((option) => (
                  <SelectItem key={option.value} value={toItemValue(option.value)} disabled={option.disabled}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : (
              group.options.map((option) => (
                <SelectItem key={option.value} value={toItemValue(option.value)} disabled={option.disabled}>
                  {option.label}
                </SelectItem>
              ))
            ),
          )}
        </SelectContent>
      </SelectRoot>
    </div>
  );
}

type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement>;

export function Button({
  icon: Icon,
  loading,
  children,
  primary,
  danger,
  ghost,
  className = '',
  disabled,
  ...props
}: ButtonProps & {
  icon?: LucideIcon;
  loading?: boolean;
  primary?: boolean;
  danger?: boolean;
  ghost?: boolean;
}) {
  const hasLabel = children !== undefined && children !== null && children !== '';
  const RenderedIcon = loading ? Loader2 : Icon;
  return (
    <button
      type="button"
      disabled={disabled || loading}
      className={cx(
        'button select-none transition-transform active:scale-[0.97]',
        !hasLabel && 'icon-only',
        primary && 'primary',
        danger && 'danger',
        ghost && 'ghost',
        className,
      )}
      {...props}
    >
      {RenderedIcon ? <RenderedIcon size={15} aria-hidden="true" className={loading ? 'spin' : undefined} /> : null}
      {hasLabel ? <span>{children}</span> : null}
    </button>
  );
}

export const IconButton = Button;

export function SegmentedControl({
  label,
  value,
  options,
  onValueChange,
  size = 'sm',
  className,
}: {
  label?: string;
  value: string;
  options: SelectOption[];
  onValueChange: (value: string) => void;
  size?: 'sm' | 'md';
  className?: string;
}) {
  return (
    <fieldset className={cx('segmented-control', className)}>
      {label ? <legend>{label}</legend> : null}
      <div className={cx('segmented-options', size === 'md' && 'size-md')}>
        {options.map((option) => (
          <button
            type="button"
            key={option.value}
            aria-pressed={value === option.value}
            disabled={option.disabled}
            onClick={() => onValueChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </fieldset>
  );
}

export function Checkbox({
  id,
  checked,
  disabled,
  onCheckedChange,
  children,
  className,
}: {
  id?: string;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  children?: React.ReactNode;
  className?: string;
}) {
  const box = (
    <CheckboxRoot
      id={id}
      checked={checked}
      disabled={disabled}
      onCheckedChange={(v) => onCheckedChange(v === true)}
    />
  );
  if (!children) return box;
  return (
    <label className={cx('boolean-control', className)}>
      {box}
      <span>{children}</span>
    </label>
  );
}

export function InfoTip({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Tooltip>
      <span className="info-tip">
        <TooltipTrigger asChild>
          <button type="button" className="info-tip-trigger" aria-label={label}>
            <Info size={14} aria-hidden="true" />
          </button>
        </TooltipTrigger>
      </span>
      <TooltipContent side="bottom" align="start">
        {children}
      </TooltipContent>
    </Tooltip>
  );
}

export function FormField({
  id,
  label,
  hintTooltip,
  children,
  className,
}: {
  id: string;
  label: React.ReactNode;
  hintTooltip?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cx('field', className)}>
      <div className="field-label-row">
        <label htmlFor={id}>{label}</label>
        {hintTooltip ? <InfoTip label={`About ${String(label)}`}>{hintTooltip}</InfoTip> : null}
      </div>
      {children}
    </div>
  );
}

type StatusTone = Exclude<Tone, ''>;

const statusGlyphs: Record<StatusTone, React.ReactNode> = {
  good: <path d="M2.4 5.3 4.3 7.1 7.7 3.2" />,
  warn: (
    <>
      <path d="M5 2.4v3.2" />
      <path d="M5 7.5v.1" />
    </>
  ),
  danger: (
    <>
      <path d="M3.3 3.3 6.7 6.7" />
      <path d="M6.7 3.3 3.3 6.7" />
    </>
  ),
  info: <circle cx="5" cy="5" r="1.5" fill="currentColor" stroke="none" />,
  muted: <path d="M3.2 5h3.6" />,
};

export function StatusText({ children, tone = 'muted' }: { children: React.ReactNode; tone?: Tone }) {
  const statusTone: StatusTone = tone === '' ? 'muted' : tone;
  return (
    <span className={cx('status-text', statusTone)}>
      <span className="status-mark" aria-hidden="true">
        <svg viewBox="0 0 10 10">{statusGlyphs[statusTone]}</svg>
      </span>
      {children}
    </span>
  );
}

export function StateBand({
  children,
  icon: Icon = AlertTriangle,
  tone = '',
  label = null,
}: {
  children: React.ReactNode;
  icon?: LucideIcon;
  tone?: Tone;
  label?: string | null;
}) {
  const liveRole = tone === 'danger' ? 'alert' : 'status';
  return (
    <div className={cx('state-band', tone, label === null && 'no-tag')} role={liveRole}>
      <span className="state-icon">
        <Icon size={14} aria-hidden="true" />
      </span>
      <div className="wrap">{children}</div>
      {label === null ? null : <span className="state-band-label">{label}</span>}
    </div>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
  actions,
}: {
  icon: LucideIcon;
  title: React.ReactNode;
  children?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon">
        <Icon size={20} aria-hidden="true" />
      </span>
      <h3 className="empty-state-title">{title}</h3>
      {children ? <p className="empty-state-copy">{children}</p> : null}
      {actions ? <div className="action-row">{actions}</div> : null}
    </div>
  );
}

export function ViewHeader({
  title,
  copy,
  children,
}: {
  title: React.ReactNode;
  copy?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <header className="view-header">
      <div>
        <h1 className="view-title">{title}</h1>
        {copy ? <p className="view-copy">{copy}</p> : null}
      </div>
      {children ? <div className="action-row">{children}</div> : null}
    </header>
  );
}

export function Metric({
  label,
  value,
  note,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  note?: React.ReactNode;
}) {
  return (
    <div className="metric">
      <span className="metric-label">{label}</span>
      <strong className="metric-value tabular-nums">{value}</strong>
      {note ? <span className="metric-note">{note}</span> : null}
    </div>
  );
}

export function Panel({
  title,
  subtitle,
  actions,
  children,
  className,
}: {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cx('panel', className)}>
      <div className="panel-header">
        <div>
          <h2 className="panel-title">{title}</h2>
          {subtitle ? <p className="panel-subtitle">{subtitle}</p> : null}
        </div>
        {actions ? <div className="action-row">{actions}</div> : null}
      </div>
      {children ? <div className="panel-body panel-stack">{children}</div> : null}
    </section>
  );
}

export function DialogShell({
  open,
  onOpenChange,
  title,
  description,
  size = 'md',
  footer,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: React.ReactNode;
  description?: React.ReactNode;
  size?: 'md' | 'lg';
  footer?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cx('editor-dialog', size === 'lg' && 'dialog-lg')}>
        <div className="dialog-header">
          <div className="dialog-heading">
            <DialogTitle className="dialog-title">{title}</DialogTitle>
            {description ? <DialogDescription className="dialog-description">{description}</DialogDescription> : null}
          </div>
          <Button ghost icon={X} aria-label="Close" onClick={() => onOpenChange(false)} />
        </div>
        <div className="dialog-scroll">{children}</div>
        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </DialogContent>
    </Dialog>
  );
}

import React from 'react';
import { Button, DialogShell, FormField, StateBand } from '../shared/ui/ui';

function slugifyId(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 64);
}

export function SavePresetDialog({
  open,
  onOpenChange,
  existingIds,
  saving,
  initialValues,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existingIds: string[];
  saving: boolean;
  initialValues?: { id?: string; name?: string; description?: string };
  onSubmit: (payload: { id: string; name: string; description: string }) => Promise<void>;
}) {
  const [name, setName] = React.useState('');
  const [id, setId] = React.useState('');
  const [idTouched, setIdTouched] = React.useState(false);
  const [description, setDescription] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      const nextName = initialValues?.name ?? '';
      const nextId = initialValues?.id ?? '';
      setName(nextName);
      setId(nextId);
      setIdTouched(Boolean(nextId));
      setDescription(initialValues?.description ?? '');
      setError(null);
    }
  }, [open, initialValues]);

  const trimmedId = id.trim();
  const willOverwrite = trimmedId.length > 0 && existingIds.includes(trimmedId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalId = trimmedId || slugifyId(name);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(finalId)) {
      setError('Use 1–64 letters, digits, dots, underscores, or hyphens starting with a letter or digit.');
      return;
    }
    setError(null);
    try {
      await onSubmit({
        id: finalId,
        name: name.trim() || finalId,
        description: description.trim() || `Custom preset "${name.trim() || finalId}"`,
      });
      onOpenChange(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <DialogShell
      open={open}
      onOpenChange={onOpenChange}
      title="Save preset"
      description="Snapshot your current roles, router tiers, and fallbacks into a reusable preset."
      footer={
        <>
          <Button ghost onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button primary type="submit" form="save-preset-form" loading={saving}>
            {willOverwrite ? 'Overwrite preset' : 'Save preset'}
          </Button>
        </>
      }
    >
      <form id="save-preset-form" className="grid gap-3" onSubmit={handleSubmit}>
        {error ? <StateBand tone="danger">{error}</StateBand> : null}

        <FormField id="preset-name-input" label="Name">
          <input
            id="preset-name-input"
            type="text"
            autoFocus
            placeholder="Antigravity $50 Balanced"
            value={name}
            onChange={(e) => {
              const nextName = e.target.value;
              setName(nextName);
              if (!idTouched) {
                setId(slugifyId(nextName));
              }
            }}
          />
        </FormField>

        <FormField id="preset-id-input" label="ID">
          <input
            id="preset-id-input"
            type="text"
            className="mono"
            placeholder="antigravity-50"
            value={id}
            onChange={(e) => {
              setIdTouched(true);
              setId(e.target.value);
              setError(null);
            }}
          />
        </FormField>

        <FormField id="preset-desc-input" label="Description">
          <input
            id="preset-desc-input"
            type="text"
            placeholder="Optional summary of when to use this preset"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </FormField>

        {willOverwrite ? (
          <StateBand tone="warn">
            Preset <code className="mono">{trimmedId}</code> already exists and will be updated in{' '}
            <code className="mono">~/.agent-mesh/presets/</code>.
          </StateBand>
        ) : null}
      </form>
    </DialogShell>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Check, Save, Trash2 } from 'lucide-react';
import type { PromptTemplate } from '../shared/types';
import { errorMessage } from './ui';

type PendingOperation = 'save' | 'delete' | null;

export function PromptTemplatePicker({
  prompt,
  active = true,
  disabled = false,
  onApply,
}: {
  prompt: string;
  active?: boolean;
  disabled?: boolean;
  onApply: (prompt: string) => void;
}) {
  const [templates, setTemplates] = useState<PromptTemplate[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [name, setName] = useState('');
  const [loading, setLoading] = useState(active);
  const [operation, setOperation] = useState<PendingOperation>(null);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(false);
  const activeRef = useRef(active);
  const requestRef = useRef(0);
  const operationRef = useRef<PendingOperation>(null);
  activeRef.current = active;

  const isCurrent = (requestId: number): boolean =>
    mountedRef.current && activeRef.current && requestRef.current === requestId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
      operationRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!active) {
      requestRef.current += 1;
      operationRef.current = null;
      setLoading(false);
      setOperation(null);
      return;
    }

    const requestId = ++requestRef.current;
    operationRef.current = null;
    setLoading(true);
    setError(null);
    void window.smo.promptTemplates.list()
      .then((items) => {
        if (!isCurrent(requestId)) return;
        setTemplates(items);
        setSelectedId((current) =>
          items.some((item) => item.id === current)
            ? current
            : items[0]?.id ?? '',
        );
      })
      .catch((listError) => {
        if (isCurrent(requestId)) setError(errorMessage(listError));
      })
      .finally(() => {
        if (isCurrent(requestId)) setLoading(false);
      });

    return () => {
      requestRef.current += 1;
    };
  }, [active]);

  const selectedTemplate = templates.find((item) => item.id === selectedId) ?? null;
  const busy = loading || operation !== null;
  const controlsDisabled = disabled || !active || busy;

  const saveCurrentPrompt = async (): Promise<void> => {
    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    if (
      !activeRef.current ||
      disabled ||
      loading ||
      operationRef.current !== null ||
      trimmedName.length === 0 ||
      trimmedPrompt.length === 0
    ) {
      return;
    }

    const requestId = ++requestRef.current;
    operationRef.current = 'save';
    setOperation('save');
    setError(null);
    try {
      const saved = await window.smo.promptTemplates.save({
        name: trimmedName,
        prompt: trimmedPrompt,
      });
      if (!isCurrent(requestId)) return;
      setTemplates((current) => [
        ...current.filter((item) => item.id !== saved.id),
        saved,
      ]);
      setSelectedId(saved.id);
      setName('');
    } catch (saveError) {
      if (isCurrent(requestId)) setError(errorMessage(saveError));
    } finally {
      if (isCurrent(requestId)) {
        operationRef.current = null;
        setOperation(null);
      }
    }
  };

  const deleteSelectedTemplate = async (): Promise<void> => {
    if (
      selectedTemplate === null ||
      selectedTemplate.builtIn ||
      !activeRef.current ||
      disabled ||
      loading ||
      operationRef.current !== null
    ) {
      return;
    }

    const deletedId = selectedTemplate.id;
    const remaining = templates.filter((item) => item.id !== deletedId);
    const requestId = ++requestRef.current;
    operationRef.current = 'delete';
    setOperation('delete');
    setError(null);
    try {
      await window.smo.promptTemplates.delete(deletedId);
      if (!isCurrent(requestId)) return;
      setTemplates(remaining);
      setSelectedId((current) =>
        current === deletedId ? remaining[0]?.id ?? '' : current,
      );
    } catch (deleteError) {
      if (isCurrent(requestId)) setError(errorMessage(deleteError));
    } finally {
      if (isCurrent(requestId)) {
        operationRef.current = null;
        setOperation(null);
      }
    }
  };

  return (
    <div className="prompt-template-picker" aria-busy={busy}>
      <div className="prompt-template-row">
        <select
          className="prompt-template-input"
          aria-label="选择模板"
          value={selectedId}
          disabled={controlsDisabled || templates.length === 0}
          onChange={(event) => {
            setSelectedId(event.target.value);
            setError(null);
          }}
        >
          {templates.length === 0 && <option value="">暂无模板</option>}
          <optgroup label="内置模板">
            {templates.filter((item) => item.builtIn).map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </optgroup>
          <optgroup label="我的模板">
            {templates.filter((item) => !item.builtIn).map((item) => (
              <option key={item.id} value={item.id}>{item.name}</option>
            ))}
          </optgroup>
        </select>
        <button
          className="button button-secondary"
          type="button"
          disabled={controlsDisabled || selectedTemplate === null}
          onClick={() => {
            if (selectedTemplate !== null) onApply(selectedTemplate.prompt);
          }}
        >
          <Check size={15} aria-hidden="true" />
          应用模板
        </button>
        {selectedTemplate !== null && !selectedTemplate.builtIn && (
          <button
            className="button button-secondary prompt-template-delete"
            type="button"
            disabled={controlsDisabled}
            onClick={() => void deleteSelectedTemplate()}
          >
            <Trash2 size={15} aria-hidden="true" />
            删除模板
          </button>
        )}
      </div>
      <div className="prompt-template-row">
        <input
          className="prompt-template-input"
          aria-label="模板名称"
          value={name}
          maxLength={80}
          placeholder="模板名称"
          disabled={controlsDisabled}
          onChange={(event) => {
            setName(event.target.value);
            setError(null);
          }}
        />
        <button
          className="button button-secondary"
          type="button"
          disabled={controlsDisabled || name.trim().length === 0 || prompt.trim().length === 0}
          onClick={() => void saveCurrentPrompt()}
        >
          <Save size={15} aria-hidden="true" />
          {operation === 'save' ? '正在保存…' : '保存当前提示词'}
        </button>
      </div>
      {error && <p className="form-error prompt-template-error" role="alert">{error}</p>}
    </div>
  );
}

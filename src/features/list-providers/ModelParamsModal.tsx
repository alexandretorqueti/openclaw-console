import { useState, type FormEvent } from 'react';
import { Loader2, Plus, Trash2, Undo2, X } from 'lucide-react';
import { saveProviderModelParams } from './api';
import {
  parseParamValue,
  type ModelParamValue,
  type ProviderInfo,
  type ProviderModel,
} from './schema';

interface ParamRow {
  key: string;
  value: string;
  remove?: boolean;
}

interface ModelParamsModalProps {
  provider: ProviderInfo;
  model: ProviderModel;
  onClose: () => void;
  onSaved: () => void;
}

function rowsFromParams(
  params?: Record<string, ModelParamValue>,
): ParamRow[] {
  const entries = Object.entries(params ?? {});
  if (entries.length === 0) return [{ key: '', value: '' }];
  return entries.map(([key, value]) => ({
    key,
    value: value === null ? 'null' : typeof value === 'string' ? value : String(value),
  }));
}

export function ModelParamsModal({
  provider,
  model,
  onClose,
  onSaved,
}: ModelParamsModalProps) {
  const modelRef = `${provider.id}/${model.id}`;
  const [initialRows] = useState<ParamRow[]>(() => rowsFromParams(model.params));
  const [rows, setRows] = useState<ParamRow[]>(() => rowsFromParams(model.params));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = JSON.stringify(rows) !== JSON.stringify(initialRows);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const params: Record<string, ModelParamValue> = {};
    for (const row of rows) {
      const key = row.key.trim();
      if (!key) continue;
      if (row.remove) {
        params[key] = null;
        continue;
      }
      if (row.value.trim() === '' && !initialRows.some((item) => item.key === key)) {
        continue;
      }
      params[key] = parseParamValue(row.value);
    }

    if (Object.keys(params).length === 0) {
      onClose();
      return;
    }

    setSaving(true);
    setError(null);
    try {
      await saveProviderModelParams(modelRef, params);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  }

  return (
    <div
      style={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <form onSubmit={(e) => void handleSubmit(e)} style={styles.modal}>
        <div style={styles.header}>
          <div>
            <div style={styles.title}>
              Parâmetros de runtime · {model.alias ?? model.id}
            </div>
            <div style={styles.subtitle}>{modelRef}</div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            style={styles.iconBtn}
            aria-label="Fechar"
          >
            <X size={16} />
          </button>
        </div>

        <div style={styles.body}>
          <p style={styles.hint}>
            Gravado em <code>agents.defaults.models["{modelRef}"].params</code>{' '}
            (hot-reload no Gateway, sem reiniciar). Números, booleanos e{' '}
            <code>null</code> são convertidos automaticamente. Não use para segredos.
          </p>

          {error && <div style={styles.error}>{error}</div>}

          <div style={styles.rows}>
            {rows.map((row, index) => (
              <div key={index} style={styles.row}>
                <input
                  type="text"
                  placeholder="chave"
                  value={row.key}
                  disabled={saving}
                  onChange={(e) =>
                    setRows((curr) =>
                      curr.map((item, i) =>
                        i === index ? { ...item, key: e.target.value } : item,
                      ),
                    )
                  }
                  style={{
                    ...styles.input,
                    flex: 1,
                    textDecoration: row.remove ? 'line-through' : 'none',
                    opacity: row.remove ? 0.55 : 1,
                  }}
                />
                <input
                  type="text"
                  placeholder="valor"
                  value={row.value}
                  disabled={saving || Boolean(row.remove)}
                  onChange={(e) =>
                    setRows((curr) =>
                      curr.map((item, i) =>
                        i === index ? { ...item, value: e.target.value } : item,
                      ),
                    )
                  }
                  style={{
                    ...styles.input,
                    flex: 1.4,
                    opacity: row.remove ? 0.45 : 1,
                  }}
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    setRows((curr) =>
                      curr.map((item, i) =>
                        i === index ? { ...item, remove: !item.remove } : item,
                      ),
                    )
                  }
                  style={{
                    ...styles.rowActionBtn,
                    color: row.remove ? '#38bdf8' : '#f87171',
                    borderColor: row.remove ? '#0369a1' : '#7f1d1d',
                  }}
                  title={row.remove ? 'Restaurar chave' : 'Marcar para remover'}
                >
                  {row.remove ? <Undo2 size={14} /> : <Trash2 size={14} />}
                </button>
              </div>
            ))}
          </div>

          <button
            type="button"
            disabled={saving}
            onClick={() => setRows((curr) => [...curr, { key: '', value: '' }])}
            style={styles.addBtn}
          >
            <Plus size={14} />
            <span>Adicionar parâmetro</span>
          </button>
        </div>

        <div style={styles.footer}>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            style={styles.cancelBtn}
          >
            Cancelar
          </button>
          <button
            type="submit"
            disabled={saving || !dirty}
            style={{
              ...styles.saveBtn,
              opacity: saving || !dirty ? 0.55 : 1,
            }}
          >
            {saving && <Loader2 size={14} className="painel-spin" />}
            <span>{saving ? 'Salvando…' : 'Salvar alterações'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: 'fixed',
    inset: 0,
    zIndex: 60,
    backgroundColor: 'rgba(0, 0, 0, 0.72)',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '16px',
  },
  modal: {
    width: '100%',
    maxWidth: '540px',
    backgroundColor: '#111114',
    border: '1px solid #27272a',
    borderRadius: '12px',
    overflow: 'hidden',
    display: 'flex',
    flexDirection: 'column',
    boxShadow: '0 20px 60px rgba(0, 0, 0, 0.6)',
  },
  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '12px',
    padding: '14px 16px',
    borderBottom: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  title: {
    fontSize: '14px',
    fontWeight: 600,
    color: '#f4f4f5',
  },
  subtitle: {
    fontSize: '12px',
    color: '#71717a',
    marginTop: '2px',
    wordBreak: 'break-all',
  },
  iconBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    borderRadius: '6px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#a1a1aa',
    cursor: 'pointer',
  },
  body: {
    padding: '16px',
    display: 'flex',
    flexDirection: 'column',
    gap: '12px',
    maxHeight: '65vh',
    overflowY: 'auto',
  },
  hint: {
    margin: 0,
    fontSize: '12px',
    lineHeight: 1.5,
    color: '#a1a1aa',
  },
  error: {
    fontSize: '12px',
    color: '#f87171',
    backgroundColor: '#2a1215',
    border: '1px solid #7f1d1d',
    borderRadius: '8px',
    padding: '8px 10px',
  },
  rows: {
    display: 'flex',
    flexDirection: 'column',
    gap: '8px',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
  input: {
    minWidth: 0,
    padding: '8px 10px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#09090b',
    color: '#f4f4f5',
    fontSize: '13px',
    outline: 'none',
    fontFamily: 'monospace',
  },
  rowActionBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    cursor: 'pointer',
    flexShrink: 0,
  },
  addBtn: {
    alignSelf: 'flex-start',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 10px',
    borderRadius: '8px',
    border: '1px dashed #3f3f46',
    backgroundColor: 'transparent',
    color: '#d4d4d8',
    fontSize: '12px',
    cursor: 'pointer',
  },
  footer: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: '8px',
    padding: '12px 16px',
    borderTop: '1px solid #27272a',
    backgroundColor: '#0c0c0f',
  },
  cancelBtn: {
    padding: '7px 14px',
    borderRadius: '8px',
    border: '1px solid #27272a',
    backgroundColor: '#18181b',
    color: '#d4d4d8',
    fontSize: '13px',
    cursor: 'pointer',
  },
  saveBtn: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 14px',
    borderRadius: '8px',
    border: 'none',
    backgroundColor: '#0284c7',
    color: '#ffffff',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer',
  },
};

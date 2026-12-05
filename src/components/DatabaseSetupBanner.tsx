import React, { useState } from 'react';
import { Database, AlertTriangle } from 'lucide-react';
import type { DatabaseStatus } from '../../electron/shared/types';

export const DatabaseSetupBanner: React.FC<{
  status: DatabaseStatus;
  onConfigure: (databaseUrl: string) => Promise<void>;
}> = ({ status, onConfigure }) => {
  const [urlInput, setUrlInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setErr(null);
    try {
      await onConfigure(urlInput.trim());
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={{
        height: '100vh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'var(--bg-root)'
      }}
    >
      <div className="card" style={{ width: 'min(560px, 100%)', padding: 24 }}>
        <div className="brand-row" style={{ marginBottom: 14 }}>
          <div className="brand-mark">S</div>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700 }}>Sudhi AI — PostgreSQL Setup Required</div>
            <div style={{ color: 'var(--text-secondary)', fontSize: 12 }}>
              Connect to PostgreSQL to load your projects, provider connections and runs.
            </div>
          </div>
        </div>

        {status.error && (
          <div className="error-banner" style={{ marginBottom: 14, display: 'flex', gap: 8 }}>
            <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
            <div>{status.error}</div>
          </div>
        )}

        {err && (
          <div className="error-banner" style={{ marginBottom: 14 }}>
            {err}
          </div>
        )}

        <form onSubmit={handleSave} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <label style={{ fontWeight: 600, fontSize: 12 }}>
            PostgreSQL Connection String (DATABASE_URL)
          </label>
          <input
            className="input mono"
            type="password"
            placeholder="postgresql://postgres:password@localhost:5432/SIDHUAI"
            value={urlInput}
            onChange={(e) => setUrlInput(e.target.value)}
            required
          />
          <div style={{ color: 'var(--text-muted)', fontSize: 11 }}>
            Sudhi checks the connection and applies its database migrations before saving your settings.
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button className="btn btn-primary" type="submit" disabled={saving || !urlInput.trim()}>
              <Database size={14} />
              {saving ? 'Connecting & Migrating...' : 'Connect & Initialize Schema'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

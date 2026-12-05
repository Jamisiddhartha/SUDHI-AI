import { useEffect, useState } from 'react';

export function StitchConnection() {
  const [stored, setStored] = useState<boolean | null>(null);
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    window.sudhi.hasStitchKey().then(value => { if (active) setStored(value); })
      .catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, []);
  const save = async (value: string | null) => {
    setBusy(true);
    setError('');
    try {
      await window.sudhi.setStitchKey(value);
      setStored(value !== null);
      setKey('');
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };
  return <section className="card design-card">
    <div className="section-label">Google Stitch</div>
    <label htmlFor="stitch-key">{stored ? 'Replace saved Stitch API key' : 'Stitch API key'}</label>
    <input id="stitch-key" className="input" type="password" autoComplete="off" value={key}
      onChange={event => setKey(event.target.value)} />
    <div className="design-actions">
      <button className="btn btn-sm" disabled={busy || !key.trim()} onClick={() => save(key.trim())}>Save key</button>
      {stored && <button className="btn btn-sm" disabled={busy} onClick={() => save(null)}>Remove saved key</button>}
      <span role="status">{stored === null ? '' : stored ? 'Key stored on this machine' : 'Setup required'}</span>
    </div>
    {error && <div role="alert" className="error-banner">{error}</div>}
  </section>;
}

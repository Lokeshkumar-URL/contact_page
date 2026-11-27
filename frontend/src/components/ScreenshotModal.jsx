import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fetchApiAsset } from '../api/httpClient.js';

export default function ScreenshotModal({ result, onClose }) {
  const dialogRef = useRef(null);
  const [asset, setAsset] = useState({ url: '', error: '' });
  const [zoom, setZoom] = useState(100);
  useEffect(() => {
    setZoom(100);
    if (!result?.screenshot) { setAsset({ url: '', error: '' }); return undefined; }
    let active = true;
    let objectUrl = '';
    fetchApiAsset(result.screenshot).then((blob) => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setAsset({ url: objectUrl, error: '' });
    }).catch(() => {
      if (active) setAsset({ url: '', error: 'Screenshot could not be loaded.' });
    });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [result]);
  useEffect(() => {
    if (!result) return undefined;
    const previous = document.activeElement;
    const dialog = dialogRef.current;
    dialog?.querySelector('button')?.focus();
    function handleKeyDown(event) {
      if (event.key === 'Escape') onClose();
      if (event.key === 'Tab') {
        const focusable = [...dialog.querySelectorAll('button,[href],[tabindex]:not([tabindex="-1"])')];
        if (!focusable.length) return;
        const first = focusable[0], last = focusable.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    document.body.classList.add('modal-open');
    return () => { document.removeEventListener('keydown', handleKeyDown); document.body.classList.remove('modal-open'); previous?.focus(); };
  }, [result, onClose]);
  if(!result)return null;
  return createPortal(
    <div className="screenshot-viewer-overlay" role="presentation">
      <section className="screenshot-viewer-dialog" role="dialog" aria-modal="true" aria-labelledby="screenshot-title" ref={dialogRef}>
        <header>
          <div className="screenshot-viewer-heading"><span className="section-kicker">Submission evidence</span><h2 id="screenshot-title">{result.url.replace(/^https?:\/\//,'')}</h2></div>
          <div className="screenshot-viewer-actions" aria-label="Screenshot controls">
            <button type="button" onClick={() => setZoom((value) => Math.max(25, value - 25))} disabled={zoom <= 25} aria-label="Zoom out">−</button>
            <span aria-live="polite">{zoom}%</span>
            <button type="button" onClick={() => setZoom((value) => Math.min(300, value + 25))} disabled={zoom >= 300} aria-label="Zoom in">+</button>
            <button type="button" onClick={() => setZoom(100)} aria-label="Fit screenshot to width">Fit width</button>
            <button className="modal-close" type="button" onClick={onClose} aria-label="Close screenshot viewer">×</button>
          </div>
        </header>
        <div className="screenshot-viewer-frame">
          {asset.url ? <img src={asset.url} alt={`Full-page submission evidence for ${result.url}`} style={{ width: `${zoom}%` }} /> : <p role={asset.error ? 'alert' : 'status'}>{asset.error || 'Loading screenshot…'}</p>}
        </div>
        <footer><span>{formatEvidenceTime(result.timestamp)}</span>{asset.url && <a href={asset.url} target="_blank" rel="noreferrer">Open original</a>}</footer>
      </section>
    </div>,
    document.body,
  );
}
function formatEvidenceTime(value){return value?`Captured ${new Date(value).toLocaleString()}`:'Capture time unavailable';}

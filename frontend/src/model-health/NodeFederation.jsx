// frontend/src/model-health/NodeFederation.jsx
// "Federated training (lab nodes)": real federated training across the labs'
// own nodes (Module 11), coordinated by /model-health/node-federation.
// Each round every chosen lab's node downloads the global network, trains on
// its own rows and sends back only its update: plaintext weights, or Paillier
// ciphertext that the server adds without being able to decrypt. Each lab also
// scores the network it received on its own rows (counts only), so progress is
// visible even when the server cannot see the weights.
//
// Administrators (model:register) start and stop runs; health officials watch.
// A run is a recorded experiment: it does not change the model doctors use.
import { useCallback, useEffect, useState } from 'react';
import { Play, Square, Lock, LockOpen, Server, KeyRound, Info, ShieldCheck } from 'lucide-react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
} from 'recharts';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import { pct1, relativeTime } from '../lib/format';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Badge } from '../components/ui/badge';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert';

const STATE_STYLE = {
  online: 'bg-success/15 text-success', degraded: 'bg-warning/15 text-warning', offline: 'bg-destructive/15 text-destructive',
};
const RUN_STYLE = {
  running: 'bg-primary/15 text-primary', finished: 'bg-success/15 text-success',
  failed: 'bg-destructive/15 text-destructive', stopped: 'bg-muted text-muted-foreground',
};
const fmtBytes = (n) => (n == null ? '—' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const fmtSeconds = (s) => (s == null ? '—' : s < 90 ? `${s.toFixed(s < 10 ? 1 : 0)} s` : `${Math.round(s / 60)} min`);

export function NodesTable({ nodes, selected, onToggle, canRun, keyId }) {
  if (!nodes.length) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="nf-no-nodes">
        No lab node has connected yet. A lab engineer creates a node key on the Lab Node page and starts the node
        (Module 11 Lab Node); it then appears here.
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm" data-testid="nf-nodes">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            {canRun && <th className="w-8 py-2" aria-label="Include" />}
            <th className="py-2">Lab</th><th>Node</th><th className="pr-6 text-right">Rows ready</th>
            <th className="pr-4">Paillier key</th><th className="pr-4">Connection</th><th>Last heartbeat</th>
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => {
            const usable = n.state === 'online' && n.has_key && n.rows_accepted > 0;
            const keyMismatch = keyId && n.paillier_key_id !== keyId;
            return (
              <tr key={n.lab_id} className="border-b last:border-0">
                {canRun && (
                  <td className="py-2">
                    <input type="checkbox" aria-label={`Include ${n.lab_name}`} disabled={!usable}
                           checked={selected.includes(n.lab_id)} onChange={() => onToggle(n.lab_id)}
                           data-testid={`nf-pick-${n.lab_name}`} />
                  </td>
                )}
                <td className="py-2 font-medium">{n.lab_name}</td>
                <td><span className={`rounded px-1.5 py-0.5 text-xs font-medium ${STATE_STYLE[n.state]}`}>{n.state}</span>
                  {!n.has_key && <span className="ml-1 text-xs text-muted-foreground">(key revoked)</span>}</td>
                <td className="pr-6 text-right font-mono tabular-nums">{n.rows_accepted.toLocaleString()}</td>
                <td className={`pr-4 font-mono text-xs ${keyMismatch ? 'text-warning' : ''}`}>
                  {n.paillier_key_id ? `${n.paillier_key_id} (${n.paillier_key_bits}-bit)` : <span className="text-muted-foreground">none</span>}
                </td>
                <td className="pr-4 text-xs">{n.transport === 'TLS' ? <span className="text-success">HTTPS</span> : <span className="text-warning">HTTP</span>}</td>
                <td className="text-xs text-muted-foreground">{relativeTime(n.last_heartbeat_at)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function StartForm({ nodes, selected, onStart, busy, disabled, keyInfo, setKeyInfo }) {
  const [rounds, setRounds] = useState(5);
  const [start, setStart] = useState('deployed');
  const [encryption, setEncryption] = useState('none');
  const [publicKey, setPublicKey] = useState('');

  function readKey(text) {
    setPublicKey(text);
    try {
      const n = JSON.parse(text).n;
      if (!/^[0-9]+$/.test(n)) throw new Error();
      crypto.subtle.digest('SHA-256', new TextEncoder().encode(n)).then((d) => {
        const hex = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
        setKeyInfo({ id: hex.slice(0, 16), bits: BigInt(n).toString(2).length });
      });
    } catch { setKeyInfo(null); }
  }
  const missingKey = encryption === 'paillier' && !keyInfo;
  const names = nodes.filter((n) => selected.includes(n.lab_id)).map((n) => n.lab_name);
  return (
    <div className="space-y-3 rounded-lg border p-4" data-testid="nf-start-form">
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-muted-foreground">Rounds
          <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))} data-testid="nf-rounds"
                  className="mt-1 block h-9 rounded-lg border border-input bg-transparent px-2 text-sm text-foreground">
            {[1, 2, 3, 5, 8, 10, 15, 20, 30].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className="text-xs text-muted-foreground">Starting network
          <select value={start} onChange={(e) => setStart(e.target.value)} data-testid="nf-start"
                  className="mt-1 block h-9 rounded-lg border border-input bg-transparent px-2 text-sm text-foreground">
            <option value="deployed">Fine-tune the deployed network</option>
            <option value="scratch">From scratch</option>
          </select>
        </label>
        <label className="text-xs text-muted-foreground">Updates
          <select value={encryption} onChange={(e) => setEncryption(e.target.value)} data-testid="nf-encryption"
                  className="mt-1 block h-9 rounded-lg border border-input bg-transparent px-2 text-sm text-foreground">
            <option value="none">Plaintext weights</option>
            <option value="paillier">Paillier-encrypted</option>
          </select>
        </label>
      </div>
      {encryption === 'paillier' && (
        <div className="space-y-1.5">
          <label className="block text-xs text-muted-foreground" htmlFor="nf-pubkey">
            Federation public key (public.json from <code>tools\make-federation-keys.ps1</code>). The labs hold the private key; this server never sees it.
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <input type="file" accept=".json,application/json" className="text-xs" data-testid="nf-pubkey-file"
                   onChange={(e) => e.target.files?.[0]?.text().then(readKey)} />
            <textarea id="nf-pubkey" rows={2} value={publicKey} onChange={(e) => readKey(e.target.value)}
                      placeholder='{"n": "…"}' data-testid="nf-pubkey"
                      className="min-w-64 flex-1 rounded-lg border border-input bg-transparent px-2 py-1 font-mono text-xs" />
          </div>
          {keyInfo && <p className="text-xs text-muted-foreground" data-testid="nf-key-id">Key {keyInfo.id}, {keyInfo.bits}-bit. Every chosen node must hold this key.</p>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Button className="h-9" data-testid="nf-start-run" disabled={busy || disabled || !selected.length || missingKey}
                onClick={() => onStart({ lab_ids: selected, rounds, start, encryption, ...(encryption === 'paillier' ? { public_key: publicKey } : {}) })}>
          <Play /> {busy ? 'Starting…' : 'Start federated run'}
        </Button>
        <span className="text-xs text-muted-foreground">
          {selected.length ? `${names.join(', ')} will train on their own rows.` : 'Choose the labs above (online nodes with a key and usable rows).'}
          {' '}The model doctors use is not changed.
        </span>
      </div>
    </div>
  );
}

function RunView({ detail, canRun, onStop }) {
  const { run, rounds, labs } = detail;
  const labName = Object.fromEntries(labs.map((l) => [l.id, l.name]));
  const fitRounds = rounds.filter((r) => r.kind === 'fit');
  // Lab-side scores are of the network RECEIVED, so round r's score belongs to network r-1.
  const curve = rounds.filter((r) => r.pooled).map((r) => ({
    network: r.round - 1,
    labs: r.pooled.accuracy,
    validation: rounds.find((x) => x.round === r.round - 1)?.validation?.accuracy ?? (r.round === 1 ? run.start_validation?.accuracy : undefined),
  }));
  const current = rounds[rounds.length - 1];
  const done = run.status !== 'running';
  return (
    <div className="space-y-4" data-testid="nf-run">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className={`rounded px-2 py-0.5 text-xs font-medium ${RUN_STYLE[run.status]}`} data-testid="nf-run-status">{run.stage}</span>
        <span>{run.total_rounds} round{run.total_rounds > 1 ? 's' : ''} · {run.labs} lab{run.labs > 1 ? 's' : ''} ·{' '}
          {run.start === 'scratch' ? 'from scratch' : 'fine-tuning the deployed network'}</span>
        <Badge variant="outline" className="gap-1">
          {run.encryption === 'paillier' ? <><Lock className="size-3" /> Paillier {run.key_bits}-bit, key {run.key_id}</> : <><LockOpen className="size-3" /> plaintext updates</>}
        </Badge>
        <span className="text-xs text-muted-foreground">started {relativeTime(run.started_at)}</span>
        {canRun && !done && <Button size="sm" variant="outline" className="ml-auto" onClick={onStop} data-testid="nf-stop"><Square /> Stop</Button>}
      </div>
      {run.error && <Alert variant="destructive"><AlertDescription data-testid="nf-run-error">{run.error}</AlertDescription></Alert>}
      {!done && current && (
        <p className="text-sm text-muted-foreground" data-testid="nf-waiting">
          {current.kind === 'evaluate' ? 'Final evaluation' : `Round ${current.round}`}: {current.updates.length} of {run.labs} lab{run.labs > 1 ? 's' : ''} reported
          {current.updates.length < run.labs ? ` (waiting for ${labs.filter((l) => !current.updates.some((u) => u.lab_id === l.id)).map((l) => l.name).join(', ')})` : '; aggregating…'}.
        </p>
      )}
      {run.status === 'finished' && run.final_pooled && (
        <div className="grid gap-3 sm:grid-cols-3" data-testid="nf-final">
          <div className="rounded-lg border p-3"><div className="text-xs text-muted-foreground">Final network, labs' own rows</div>
            <div className="font-mono text-lg">{pct1(run.final_pooled.accuracy)}</div>
            <div className="text-xs text-muted-foreground">{run.final_pooled.rows.toLocaleString()} rows · macro-F1 {pct1(run.final_pooled.macro_f1)}</div></div>
          <div className="rounded-lg border p-3"><div className="text-xs text-muted-foreground">Held-out validation (server)</div>
            <div className="font-mono text-lg">{run.final_validation ? pct1(run.final_validation.accuracy) : '—'}</div>
            <div className="text-xs text-muted-foreground">{run.final_validation ? `${run.final_validation.rows} rows · sick called healthy ${run.final_validation.sick_called_healthy}` : 'not available: the server cannot see encrypted weights'}</div></div>
          <div className="rounded-lg border p-3"><div className="text-xs text-muted-foreground">Patient rows sent to FedHealth</div>
            <div className="font-mono text-lg">0</div>
            <div className="text-xs text-muted-foreground">only {run.encryption === 'paillier' ? 'ciphertext' : 'weights'} and counts</div></div>
        </div>
      )}
      {curve.length > 1 && (
        <div className="h-56" data-testid="nf-chart">
          <ResponsiveContainer>
            <LineChart data={curve} margin={{ top: 5, right: 16, bottom: 5, left: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border)" />
              <XAxis dataKey="network" tick={{ fontSize: 11 }} label={{ value: 'global network after round', position: 'insideBottom', offset: -2, fontSize: 11 }} />
              <YAxis domain={[0, 1]} tickFormatter={(v) => `${Math.round(v * 100)}%`} tick={{ fontSize: 11 }} />
              <Tooltip formatter={(v) => pct1(v)} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Line type="monotone" dataKey="labs" name="Accuracy on the labs' own rows" stroke="var(--chart-1)" dot />
              <Line type="monotone" dataKey="validation" name="Held-out validation (plaintext runs)" stroke="var(--chart-2)" dot connectNulls />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm" data-testid="nf-rounds-table">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground">
              <th className="py-2">Round</th><th>Labs reported</th><th className="text-right">Training rows</th>
              <th className="text-right">Update per lab</th><th className="text-right">Train / encrypt</th>
              <th className="text-right">Received network on labs' rows</th><th className="text-right">Round time</th>
            </tr>
          </thead>
          <tbody>
            {rounds.map((r) => {
              const u = r.updates;
              const avg = (k) => (u.length && u.some((x) => x[k] != null) ? u.reduce((a, x) => a + (x[k] || 0), 0) / u.length : null);
              return (
                <tr key={r.round} className="border-b last:border-0">
                  <td className="py-2">{r.kind === 'evaluate' ? 'Final check' : r.round}</td>
                  <td className="text-xs" title={u.map((x) => labName[x.lab_id]).join(', ')}>{u.length} / {run.labs}</td>
                  <td className="text-right font-mono tabular-nums">{r.total_examples?.toLocaleString() ?? (r.kind === 'evaluate' ? '—' : '…')}</td>
                  <td className="text-right font-mono tabular-nums">{r.kind === 'evaluate' ? '—' : fmtBytes(avg('payload_bytes'))}</td>
                  <td className="text-right font-mono tabular-nums">{r.kind === 'evaluate' ? '—' : `${fmtSeconds(avg('train_seconds'))} / ${run.encryption === 'paillier' ? fmtSeconds(avg('encrypt_seconds')) : '—'}`}</td>
                  <td className="text-right font-mono tabular-nums">{r.pooled ? pct1(r.pooled.accuracy) : '…'}</td>
                  <td className="text-right font-mono tabular-nums">{fmtSeconds(r.seconds)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        {fitRounds.length ? `${fitRounds.filter((r) => r.closed_at).length} of ${run.total_rounds} training rounds aggregated. ` : ''}
        Each lab scores the network it receives on its own rows and reports only the confusion counts.
        {run.encryption === 'paillier' && ' The server added the encrypted updates without decrypting them; only the labs can read the result.'}
      </p>
    </div>
  );
}

export default function NodeFederation() {
  const { can } = useAuth();
  const canRun = can('model:register');
  const [overview, setOverview] = useState(null);
  const [detail, setDetail] = useState(null);
  const [viewId, setViewId] = useState(null);
  const [selected, setSelected] = useState([]);
  const [keyInfo, setKeyInfo] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(() => api.get('/model-health/node-federation').then((o) => {
    setOverview(o);
    setErr('');
    return o;
  }).catch((e) => setErr(e.message)), []);

  const shownId = viewId || overview?.active?.run.id || overview?.recent?.[0]?.id || null;

  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);

  const activeId = overview?.active?.run.id || null;
  // The active run arrives with every overview poll; any other run is fetched once when chosen.
  useEffect(() => {
    if (shownId && shownId === activeId) setDetail(overview.active);
  }, [overview, shownId, activeId]);
  useEffect(() => {
    if (!shownId) { setDetail(null); return undefined; }
    if (shownId === activeId) return undefined;
    let stale = false;
    api.get(`/model-health/node-federation/runs/${shownId}`).then((d) => { if (!stale) setDetail(d); }).catch((e) => setErr(e.message));
    return () => { stale = true; };
  }, [shownId, activeId]);

  async function startRun(body) {
    setBusy(true); setErr('');
    try {
      await api.post('/model-health/node-federation/runs', body);
      setViewId(null);
      await load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }
  async function stopRun() {
    try { await api.post(`/model-health/node-federation/runs/${shownId}/stop`, {}); await load(); } catch (e) { setErr(e.message); }
  }
  const toggle = (id) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  if (!overview) return <p className="text-sm text-muted-foreground">{err || 'Loading…'}</p>;
  const active = overview.active?.run;
  return (
    <div className="space-y-5">
      <Alert className="border-primary/30 bg-primary/5">
        <Info className="text-primary" />
        <AlertTitle>Federated training on the labs' own machines</AlertTitle>
        <AlertDescription>
          Each chosen lab's node trains the shared network on the lab's own rows and sends back only its update.
          With Paillier encryption the server adds the encrypted updates without being able to read them; the labs hold
          the private key. A run is recorded here and does not change the model doctors use.
        </AlertDescription>
      </Alert>
      {err && <Alert variant="destructive"><AlertDescription data-testid="nf-error">{err}</AlertDescription></Alert>}
      {!overview.available && (
        <Alert className="border-warning/40"><AlertDescription>Federated runs are not available on this server (training scripts or model bundle missing).</AlertDescription></Alert>
      )}

      <Card>
        <CardHeader><CardTitle className="flex items-center gap-2"><Server className="size-4" /> Lab nodes</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          <NodesTable nodes={overview.nodes} selected={selected} onToggle={toggle} canRun={canRun && !active} keyId={keyInfo?.id} />
          {canRun && !active && overview.nodes.length > 0 && (
            <StartForm nodes={overview.nodes} selected={selected} onStart={startRun} busy={busy} disabled={!overview.available}
                       keyInfo={keyInfo} setKeyInfo={setKeyInfo} />
          )}
          {!canRun && <p className="text-xs text-muted-foreground"><ShieldCheck className="mr-1 inline size-3.5" />Administrators start federated runs.</p>}
        </CardContent>
      </Card>

      {detail && (
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2">
            {detail.run.encryption === 'paillier' ? <KeyRound className="size-4" /> : <Play className="size-4" />}
            {detail.run.status === 'running' ? 'Run in progress' : 'Run'}
            <span className="text-sm font-normal text-muted-foreground">{new Date(detail.run.started_at).toLocaleString()}</span>
          </CardTitle></CardHeader>
          <CardContent><RunView detail={detail} canRun={canRun} onStop={stopRun} /></CardContent>
        </Card>
      )}

      {overview.recent.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Recent runs</CardTitle></CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm" data-testid="nf-recent">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="py-2">Started</th><th>Status</th><th>Rounds</th><th>Labs</th><th>Updates</th>
                  <th className="text-right">Labs' rows</th><th className="text-right">Validation</th><th />
                </tr>
              </thead>
              <tbody>
                {overview.recent.map((r) => (
                  <tr key={r.id} className={`border-b last:border-0 ${r.id === shownId ? 'bg-muted/50' : ''}`}>
                    <td className="py-2 text-xs">{new Date(r.started_at).toLocaleString()}</td>
                    <td><span className={`rounded px-1.5 py-0.5 text-xs font-medium ${RUN_STYLE[r.status]}`}>{r.status}</span></td>
                    <td>{r.total_rounds}</td><td>{r.labs}</td>
                    <td className="text-xs">{r.encryption === 'paillier' ? `Paillier ${r.key_bits}-bit` : 'plaintext'}</td>
                    <td className="text-right font-mono tabular-nums">{r.final_pooled ? pct1(r.final_pooled.accuracy) : '—'}</td>
                    <td className="text-right font-mono tabular-nums">{r.final_validation ? pct1(r.final_validation.accuracy) : '—'}</td>
                    <td className="text-right"><Button size="sm" variant="ghost" onClick={() => setViewId(r.id)}>View</Button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

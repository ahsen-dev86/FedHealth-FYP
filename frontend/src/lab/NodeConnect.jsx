// frontend/src/lab/NodeConnect.jsx
// Connects a lab's node (the Docker container the lab runs next to its data,
// Module 11 Lab Node) to this lab's page:
//   * create a node key (shown ONCE; only its first characters are kept)
//   * the two lines to put in the node's .env
//   * replace or revoke the key
// The key decides which lab the node reports for, so a node can only ever fill
// in its own lab's dashboard. The API audits every key change.
import { useState } from 'react';
import { KeyRound, Copy, Check, RotateCw, Ban, PlugZap } from 'lucide-react';
import { api } from '../api/client';
import { relativeTime } from '../lib/format';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '../components/ui/dialog';

// The address a node should call: the API this page itself uses.
function apiAddress() {
  const configured = import.meta.env.VITE_API_URL;
  if (configured && /^https?:\/\//.test(configured)) return configured.replace(/\/+$/, '');
  return `${window.location.origin}${(configured || '/api').replace(/\/+$/, '')}`;
}

function CopyBlock({ text, testId }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* clipboard blocked */ }
  }
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-lg border border-border bg-muted/50 p-3 pr-11 font-mono text-xs leading-relaxed text-foreground" data-testid={testId}>{text}</pre>
      <Button type="button" variant="ghost" size="icon" className="absolute right-1.5 top-1.5 size-8" onClick={copy} aria-label="Copy">
        {copied ? <Check className="text-success" /> : <Copy />}
      </Button>
    </div>
  );
}

/**
 * @param {object}   props.connection  { key: {prefix, created_at, last_seen_at} | null, reporting: bool }
 * @param {string}   [props.labQuery]  '?lab=<id>' for an admin, '' for a lab engineer
 * @param {function} props.onChange    reload the dashboard after a key change
 */
export default function NodeConnect({ connection, labQuery = '', onChange }) {
  const [issued, setIssued] = useState(null); // { key, prefix }
  const [confirm, setConfirm] = useState(''); // 'replace' | 'revoke'
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const key = connection?.key || null;
  const reporting = !!connection?.reporting;

  async function createKey() {
    setBusy(true); setErr('');
    try {
      const r = await api.post(`/lab/node-key${labQuery}`, {});
      setIssued(r);
      setConfirm('');
      onChange?.();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  async function revoke() {
    setBusy(true); setErr('');
    try {
      await api.post(`/lab/node-key/revoke${labQuery}`, {});
      setConfirm('');
      onChange?.();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  }

  const envText = issued ? `FEDHEALTH_URL=${apiAddress()}\nFEDHEALTH_NODE_KEY=${issued.key}` : '';

  return (
    <Card className="mb-5" data-testid="node-connect">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <PlugZap className="size-4 text-primary" /> {reporting ? 'Node key' : 'Connect this lab\'s node'}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!key && !issued && (
          <>
            <p className="text-muted-foreground">
              The node is the FedHealth container your lab runs next to its data. Create a node key, put it in the node's
              <span className="font-mono"> .env</span>, and start the node: this page then shows your node's real status instead of sample figures.
            </p>
            <Button onClick={createKey} disabled={busy} data-testid="create-node-key"><KeyRound /> {busy ? 'Creating…' : 'Create node key'}</Button>
          </>
        )}

        {issued && (
          <div className="space-y-2.5" data-testid="issued-key">
            <p className="font-medium text-foreground">Node key created. Copy it now: it is shown only once.</p>
            <p className="text-muted-foreground">Put these two lines in the node's <span className="font-mono">.env</span> file, then start (or restart) the node:</p>
            <CopyBlock text={envText} testId="node-env" />
            <p className="text-xs text-muted-foreground">
              Treat the key like a password: anyone with it can report as this lab's node. If it leaks, replace it here.
            </p>
            <Button variant="outline" size="sm" onClick={() => setIssued(null)}>I have saved it</Button>
          </div>
        )}

        {key && !issued && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="text-foreground">
                Node key <span className="font-mono">{key.prefix}…</span>
                <span className="text-muted-foreground"> · created {relativeTime(key.created_at)}</span>
              </div>
              <div className="text-xs text-muted-foreground" data-testid="node-key-status">
                {key.last_seen_at
                  ? `Last used by the node ${relativeTime(key.last_seen_at)}`
                  : reporting ? 'Not used yet: the node is still on the previous key, so it cannot report until its .env is updated.'
                    : 'Waiting for the node to check in with this key.'}
              </div>
            </div>
            <div className="flex shrink-0 gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirm('replace')} disabled={busy}><RotateCw /> Replace key</Button>
              <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setConfirm('revoke')} disabled={busy}><Ban /> Revoke</Button>
            </div>
          </div>
        )}

        {err && <p className="text-sm text-destructive" role="alert">{err}</p>}
      </CardContent>

      <Dialog open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(''); }}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>{confirm === 'replace' ? 'Replace the node key?' : 'Revoke the node key?'}</DialogTitle>
            <DialogDescription>
              {confirm === 'replace'
                ? 'The current key stops working at once. The node reports again after you put the new key in its .env and restart it.'
                : 'The node can no longer report for this lab until you create a new key. Data already reported stays on this page.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setConfirm('')} disabled={busy}>Cancel</Button>
            {confirm === 'replace'
              ? <Button onClick={createKey} disabled={busy} data-testid="confirm-replace">{busy ? 'Replacing…' : 'Replace key'}</Button>
              : <Button variant="destructive" onClick={revoke} disabled={busy} data-testid="confirm-revoke">{busy ? 'Revoking…' : 'Revoke key'}</Button>}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

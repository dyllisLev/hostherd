import { Eye, EyeOff, KeyRound, Power, RefreshCw, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { t, type MessageKey } from '../i18n';
import { api, post, useAction, useApi } from '../lib/api';
import type { InstaboxLink, Server, WakeResult } from '../lib/types';
import { Badge, Button, Card, CardHeader, ConfirmDialog, Details, ErrorNotice, Field, Input, Loading, Time, toast, type Tone } from './ui';

/** instaBox API keys: `ibk_` and 52 characters of a-z2-7. */
const KEY_FORMAT = /^ibk_[a-z2-7]{52}$/;
const STATUS_TONE: Record<InstaboxLink['keyStatus'], Tone> = { valid: 'success', invalid: 'danger', unverified: 'neutral' };

function LinkForm({ server, link, onSaved, onCancel }: { server: Server; link: InstaboxLink | null; onSaved: () => void; onCancel?: () => void }) {
  const action = useAction();
  const [machineId, setMachineId] = useState(link?.machineId ?? '');
  const [apiKey, setApiKey] = useState('');
  const [show, setShow] = useState(false);
  const [formatError, setFormatError] = useState<string>();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const key = apiKey.trim();
    if ((key || !link) && !KEY_FORMAT.test(key)) { setFormatError(t('instabox.keyFormat')); return; }
    setFormatError(undefined);
    void action.run(async () => {
      await api(`/api/servers/${server.id}/instabox`, { method: 'PUT', body: JSON.stringify({ machineId: machineId.trim(), ...(key ? { apiKey: key } : {}) }) });
      toast.success(t('instabox.saved'));
      onSaved();
    });
  };
  return <form className="space-y-4 px-5 pb-5 sm:px-6 sm:pb-6" onSubmit={submit}>
    <Field label={t('instabox.machineId')} hint={t('instabox.machineIdHint')} htmlFor="instabox-machine">
      <Input id="instabox-machine" className="font-mono" required maxLength={120} autoComplete="off" spellCheck={false} value={machineId} onChange={event => setMachineId(event.target.value)} placeholder="m_…" />
    </Field>
    <Field label={t('instabox.apiKey')} hint={link ? t('instabox.keepKeyHint', { hint: link.keyHint }) : t('instabox.scopeHint')} htmlFor="instabox-key">
      <span className="flex gap-2">
        <Input id="instabox-key" className="font-mono" type={show ? 'text' : 'password'} autoComplete="off" spellCheck={false} required={!link} value={apiKey} onChange={event => { setApiKey(event.target.value); setFormatError(undefined); }} placeholder="ibk_…" />
        <Button type="button" variant="outline" size="icon" aria-label={t(show ? 'instabox.hideKey' : 'instabox.showKey')} onClick={() => setShow(value => !value)}>{show ? <EyeOff /> : <Eye />}</Button>
      </span>
    </Field>
    <ErrorNotice message={formatError ?? action.error} />
    <div className="flex justify-end gap-2">
      {onCancel && <Button type="button" variant="outline" disabled={action.busy} onClick={onCancel}>{t('common.cancel')}</Button>}
      <Button type="submit" disabled={action.busy}>{action.busy ? t('instabox.checking') : t('instabox.saveAndCheck')}</Button>
    </div>
  </form>;
}

/** instaBox link on a server's page: machine ID, API key, and a wake button. */
export function InstaboxCard({ server }: { server: Server }) {
  const state = useApi<{ link: InstaboxLink | null }>(`/api/servers/${server.id}/instabox`);
  const action = useAction();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [waking, setWaking] = useState(false);
  const link = state.data?.link ?? null;
  const verify = () => void action.run(async () => {
    try { await post(`/api/servers/${server.id}/instabox/verify`); toast.success(t('instabox.valid')); }
    finally { state.refresh(); }
  });
  const wake = () => void action.run(async () => {
    setWaking(true);
    try {
      // One call waits about 50 seconds; keep going while instaBox or the agent is still on its way.
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await post<WakeResult>(`/api/servers/${server.id}/instabox/wake`);
        if (result.ready) { toast.success(t(result.alreadyRunning ? 'instabox.alreadyAwake' : 'instabox.awake')); return; }
      }
      toast.info(t('instabox.stillWaking'));
    } finally { setWaking(false); state.refresh(); }
  });
  const remove = () => void action.run(async () => {
    await api(`/api/servers/${server.id}/instabox`, { method: 'DELETE' });
    setRemoving(false); state.refresh();
    toast.success(t('instabox.removed'));
  });
  return <Card className="h-fit">
    <CardHeader title={t('instabox.title')} description={t('instabox.description')}
      action={link && !editing ? <Badge tone={STATUS_TONE[link.keyStatus]}>{t(`instabox.status.${link.keyStatus}` as MessageKey)}</Badge> : undefined} />
    <ErrorNotice message={state.error} retry={state.refresh} />
    {!state.data ? state.loading ? <Loading /> : null
      : !link && !editing ? <div className="px-5 pb-5 sm:px-6 sm:pb-6"><Button size="sm" variant="outline" onClick={() => setEditing(true)}><KeyRound />{t('instabox.connect')}</Button></div>
      : !link || editing ? <LinkForm server={server} link={link} onSaved={() => { setEditing(false); state.refresh(); }} onCancel={() => setEditing(false)} />
      : <div className="space-y-4 px-5 pb-5 sm:px-6 sm:pb-6">
        <Details items={[
          [t('instabox.machineId'), <span className="break-all font-mono text-xs">{link.machineId}</span>],
          [t('instabox.apiKey'), <span className="font-mono text-xs">{link.keyHint}</span>],
          [t('instabox.lastChecked'), link.verifiedAt ? <Time value={link.verifiedAt} relative /> : '—'],
          [t('instabox.registered'), <Time value={link.createdAt} relative />],
        ]} />
        {link.keyStatus === 'invalid' && <p className="rounded-lg border tone-danger p-3 text-sm">{t('instabox.invalidHint')}</p>}
        <ErrorNotice message={action.error} />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={action.busy || server.online} onClick={wake}><Power />{waking ? t('instabox.waking') : t('instabox.wake')}</Button>
          <Button size="sm" variant="outline" disabled={action.busy} onClick={verify}><RefreshCw />{t('instabox.verify')}</Button>
          <Button size="sm" variant="outline" disabled={action.busy} onClick={() => setEditing(true)}><KeyRound />{t('instabox.replace')}</Button>
          <Button size="sm" variant="ghost" disabled={action.busy} onClick={() => setRemoving(true)}><Trash2 />{t('instabox.remove')}</Button>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">{t('instabox.mcpHint')}</p>
      </div>}
    <ConfirmDialog open={removing} onOpenChange={setRemoving} title={t('instabox.removeTitle')} description={t('instabox.removeDescription')}
      confirmLabel={t('instabox.remove')} destructive busy={action.busy} error={action.error} onConfirm={remove} />
  </Card>;
}

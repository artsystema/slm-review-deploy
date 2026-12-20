// Each request advances one durable checkpoint. Dismissing the dialog stops
// scheduling batches, with no credentials persisted across visits.
export function sessionStorageControls({ api, basePath, t, refresh }) {
  const el = id => document.getElementById(id);
  const open = el('archive-session-open');
  const download = el('archive-session-download');
  const undo = el('archive-session-undo');
  const dialog = /** @type {HTMLDialogElement} */ (el('archive-dialog'));
  const form = /** @type {HTMLFormElement} */ (el('archive-form'));
  const token = /** @type {HTMLInputElement} */ (el('archive-token'));
  const progress = /** @type {HTMLProgressElement} */ (el('archive-progress'));
  const status = el('archive-status');
  const close = el('archive-close');
  const submit = el('archive-submit');
  let selection;
  let target;
  let action;
  let running = false;

  function message(job) {
    return job.state === 'ready'
      ? t('archive.summary', { count: job.removed, size: (job.bytes / 1048576).toFixed(1) })
      : t('archive.progress', { step: t(`archive.${job.state}`), done: job.done, total: job.total });
  }

  function render(session) {
    selection = session;
    const job = session?.archive;
    open.hidden = !session || job?.state === 'ready';
    open.textContent = t(job ? 'archive.resume' : 'archive.start');
    download.hidden = job?.state !== 'ready';
    undo.hidden = !job || job.state === 'restoring';
    undo.textContent = t(job?.state === 'copying' ? 'archive.cancel' : 'archive.restore');
    el('storage-summary').textContent = job ? message(job) : session ? t('delete.explainer') : '';
  }

  function show(next) {
    if (!selection || running) return;
    target = selection;
    action = next;
    token.value = '';
    el('archive-title').textContent = submit.textContent = t(`archive.${next}`);
    el('archive-session-name').textContent = target.session_name + ' · ' + t('session.layers', { count: target.layer_count });
    el('archive-explanation').textContent = t(`archive.${next}_hint`);
    close.textContent = t('delete.cancel');
    status.textContent = target.archive ? message(target.archive) : '';
    status.removeAttribute('data-error');
    progress.hidden = true;
    submit.hidden = false;
    el('archive-token-label').hidden = false;
    dialog.showModal();
    token.focus();
  }

  open.addEventListener('click', () => show(selection?.archive ? 'resume' : 'start'));
  download.addEventListener('click', () => show('download'));
  undo.addEventListener('click', () => show(selection?.archive?.state === 'copying' ? 'cancel' : 'restore'));
  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { token.value = ''; });

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (running) return;
    if (action === 'download') {
      form.action = basePath + '/api/v1/sessions/archive/' + target.archive.id + '.zip';
      form.submit();
      dialog.close();
      return;
    }
    running = true;
    const headers = {
      'Content-Type': 'application/json',
      'X-SLM-Archive-Action': '1',
      'X-SLM-Session-Delete-Authorization': 'Bearer ' + token.value,
    };
    token.value = '';
    el('archive-token-label').hidden = true;
    submit.hidden = true;
    close.textContent = t('archive.pause');
    status.removeAttribute('data-error');
    status.textContent = t('archive.working');
    let body = action === 'start' ? {
      action, monitor_instance_id: target.monitor_instance_id, session_local_id: Number(target.session_local_id),
      expected_session_name: target.session_name, expected_layer_count: Number(target.layer_count),
    } : { action, id: target.archive.id };
    let previous;
    try {
      while (dialog.open) {
        const job = await api('/api/v1/sessions/archive', {
          method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000),
        });
        if (job.state === 'loose' || job.state === 'ready') {
          status.textContent = job.state === 'ready' ? message(job) : t('archive.loose');
          progress.hidden = true;
          break;
        }
        if (!['copying', 'cleaning', 'restoring'].includes(job.state) || !job.id || !(job.total > 0)
            || (previous && previous.state === job.state && previous.done >= job.done)) {
          throw new Error(t('archive.invalid'));
        }
        previous = job;
        progress.hidden = false;
        progress.max = job.total;
        progress.value = job.done;
        status.textContent = message(job);
        body = { action: 'resume', id: job.id };
      }
    } catch (error) {
      status.dataset.error = 'true';
      status.textContent = t('archive.error', { error: error.message });
    } finally {
      headers['X-SLM-Session-Delete-Authorization'] = '';
      close.textContent = t('archive.close');
      try {
        await refresh();
      } catch {
        status.textContent += ' ' + t('archive.reload');
      }
      running = false;
    }
  });

  return { render };
}

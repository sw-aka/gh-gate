// A preparation control creates a separate pending request; approval lives in its own editor.
export function contextFollowupControl({ document: doc = globalThis.document, onPrepare, selection, label, reply = false }) {
  if (typeof onPrepare !== 'function') return null;
  const root = doc.createElement('div'); root.className = 'mt-2 gg-context-followup';
  const button = doc.createElement('button'); button.type = 'button'; button.className = 'btn btn-sm'; button.textContent = label;
  const status = doc.createElement('p'); status.className = 'f6 mt-2 mb-0'; status.setAttribute('role', 'status');
  let busy = false, prepared = false, form, input, submit, cancel;
  const controls = () => [button, submit, cancel].filter(Boolean);
  const render = () => {
    for (const control of controls()) control.setAttribute('aria-disabled', String(busy || prepared));
    if (input) input.readOnly = busy || prepared;
    button.textContent = prepared ? 'Separate request prepared' : busy ? 'Preparing separate request…' : label;
    if (submit) submit.textContent = busy ? 'Preparing separate request…' : 'Prepare separate reply request';
  };
  async function prepare() {
    if (busy || prepared) return;
    if (reply && !input.value.trim()) {
      status.textContent = 'Enter a reply body before preparing a request.';
      status.setAttribute('role', 'alert'); input.focus(); return;
    }
    busy = true; status.textContent = ''; status.removeAttribute('role'); render();
    try {
      const result = await onPrepare({ ...selection, ...(reply ? { body: input.value } : {}) });
      if (!result || !/^[0-9a-f]{12}$/.test(result.id) || result.status !== 'pending') throw new Error('The separate request was not confirmed as pending. Check the inbox before preparing it again.');
      prepared = true;
      const link = doc.createElement('a'); link.href = `#/r/${result.id}`; link.textContent = 'Review separate request';
      status.replaceChildren('Prepared a new request that needs its own approval. ', link,
        doc.createTextNode('. Save your edits here before opening it.'));
      status.setAttribute('role', 'status');
      if (form) form.hidden = true;
    } catch (error) {
      status.textContent = String(error?.message || 'The separate request could not be prepared.').slice(0, 1024);
      status.setAttribute('role', 'alert');
    } finally { busy = false; render(); }
  }
  button.addEventListener('click', () => {
    if (busy || prepared) return;
    if (!reply) { void prepare(); return; }
    form.hidden = false; input.focus();
  });
  root.append(button);
  if (reply) {
    form = doc.createElement('form'); form.className = 'mt-2'; form.hidden = true; form.setAttribute('aria-label', 'Prepare separate review reply');
    const field = doc.createElement('label'); field.className = 'd-block f6'; field.textContent = 'Reply body';
    input = doc.createElement('textarea'); input.className = 'form-control input-block mt-1'; input.rows = 4; input.maxLength = 65536;
    field.append(input);
    submit = doc.createElement('button'); submit.type = 'submit'; submit.className = 'btn btn-sm mt-2 mr-2'; submit.textContent = 'Prepare separate reply request';
    cancel = doc.createElement('button'); cancel.type = 'button'; cancel.className = 'btn btn-sm mt-2'; cancel.textContent = 'Cancel reply preparation';
    cancel.addEventListener('click', () => { if (busy) return; form.hidden = true; button.focus(); });
    form.addEventListener('submit', event => { event.preventDefault(); void prepare(); });
    form.append(field, submit, cancel); root.append(form);
  }
  root.append(status); return root;
}

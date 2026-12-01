// "Duplicate people" UI: list -> compare -> preview -> merge, plus the honest
// messages shown when a machine refuses a fingerprint/face because it is
// already registered under another employee number.
// Loaded by app.js, which hands in its shared helpers.
export function createDuplicatesUi(h) {
  const { api, openModal, closeModal, confirmDialog, toast, progressBar, runBatched, esc } = h;
  const isAdmin = () => (h.role ? h.role() : 'user') === 'admin';
  const wide = () => { const m = document.getElementById('modal'); if (m) m.style.width = 'min(1060px, 96vw)'; };
  const fmtDay = (d) => (d ? String(d).replace('T', ' ').slice(0, 16) : '—');
  const fmtEnd = (d) => (d ? String(d).slice(0, 10) : '—');
  const who = (m) => `#${esc(m.employeeNo)} ${esc(m.name || '')}`;

  // ---------------------------------------------------------------- messages
  // One honest sentence for a person's credential copy: what was copied, what
  // was refused because another record holds it, what needs a re-scan.
  function outcome(name, r) {
    const conflicts = r.conflicts || [];
    const recap = r.needsRecapture || [];
    const parts = [];
    const byHolder = new Map();
    for (const c of conflicts) {
      const k = c.duplicateWith || '?';
      if (!byHolder.has(k)) byHolder.set(k, { c, n: 0 });
      byHolder.get(k).n++;
    }
    for (const [dw, { c, n }] of byHolder) {
      const kind = c.kind === 'face' ? 'face' : 'finger';
      parts.push(`${name}'s ${kind} is already registered under #${dw}${c.duplicateName ? ` (${c.duplicateName})` : ''} on ${n} machine${n === 1 ? '' : 's'} — the same person has two records. Use Duplicate people to merge them.`);
    }
    const copiedTxt = r.copied ? `Copied ${r.copied} credential${r.copied === 1 ? '' : 's'}. ` : '';
    if (!conflicts.length && recap.length) {
      const what = [...new Set(recap.map((x) => x.what))].join(' and ');
      parts.push(`${name}: no ${what} template is stored anywhere to copy — a recapture is needed (Actions → Capture ${what === 'face' ? 'face' : 'fingerprint'}).`);
    } else if (recap.length) {
      parts.push('Some credentials also need a recapture (no template is stored anywhere).');
    }
    if (!parts.length) return { kind: 'ok', text: r.copied ? `Done — copied ${r.copied} credential${r.copied === 1 ? '' : 's'} for ${name}` : `${name}: nothing to copy — machines already match`, conflicts, recap };
    return { kind: 'err', text: copiedTxt + parts.join(' '), conflicts, recap };
  }

  // Show an outcome: toast for the quick cases, a dialog with a Compare & merge
  // button when the same person has two records.
  async function reportOutcome(name, employeeNo, r) {
    const o = outcome(name, r);
    if (!o.conflicts.length) { toast(o.text, o.kind); return o; }
    const first = o.conflicts[0];
    const ok = await confirmDialog({
      title: 'Same person, two records',
      message: o.text,
      confirmText: first.duplicateWith && employeeNo ? 'Compare & merge' : 'Open Duplicate people',
      cancelText: 'Close',
    });
    if (ok) {
      if (first.duplicateWith && employeeNo) openCompare([String(employeeNo), String(first.duplicateWith)]);
      else openList();
    }
    return o;
  }

  // A machine refused a new fingerprint/face: "already registered under ID #n (name)".
  async function reportDuplicate(dup, error, employeeNo) {
    const dw = dup?.duplicateWith;
    const msg = error || `This ${dup?.kind === 'face' ? 'face' : 'fingerprint'} is already registered under ${dw ? `ID #${dw}${dup.duplicateName ? ` (${dup.duplicateName})` : ''}` : 'another ID'}.`;
    const ok = await confirmDialog({
      title: dup?.kind === 'face' ? 'Face already registered' : 'Fingerprint already registered',
      message: `${msg}\n\nThis usually means the same person has two records. Compare them and merge into one.`,
      confirmText: dw ? 'Compare & merge' : 'Open Duplicate people',
      cancelText: 'Close',
    });
    if (ok) { if (dw) openCompare([String(employeeNo || dup.employeeNo), String(dw)]); else openList(); }
  }

  // ---------------------------------------------------------------- list
  async function openList() {
    openModal('<h2>Duplicate people</h2><p class="hint">Looking for the same person registered under two employee numbers…</p>');
    wide();
    const r = await api.get('/duplicates');
    if (!r.ok) { openModal(`<h2>Duplicate people</h2><p class="hint" style="color:var(--red)">${esc(r.error || 'Could not load')}</p><div class="modal-actions"><button class="btn" id="dp_close">Close</button></div>`); wide(); document.getElementById('dp_close').addEventListener('click', closeModal); return; }
    const conf = { certain: ['ok', 'Same finger'], high: ['ok', 'Same CNIC'], 'name-only': ['pending', 'Same name only'] };
    const body = r.groups.length ? r.groups.map((g, i) => `
      <div class="card" style="padding:14px 16px;margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;align-items:center">
          <div>${g.people.map((p) => `<span style="margin-right:14px"><b>#${esc(p.employeeNo)}</b> ${esc(p.name)} <span class="hint">· ${p.machines} machine${p.machines === 1 ? '' : 's'} · ${p.fp ? 'finger' : 'no finger'} · ${p.face ? 'face' : 'no face'}</span></span>`).join('')}</div>
          <div style="display:flex;gap:8px;align-items:center"><span class="badge ${conf[g.confidence][0]}">${conf[g.confidence][1]}</span><button class="btn sm primary" data-cmp="${i}">Compare &amp; merge</button></div>
        </div>
        <ul class="hint" style="margin:8px 0 0 18px;padding:0">${g.evidence.map((e) => `<li>${esc(e.detail)}</li>`).join('')}</ul>
      </div>`).join('') : '<p class="hint">No duplicate people found across the machines.</p>';
    openModal(`<h2>Duplicate people</h2>
      <p class="hint">The same person registered under more than one employee number. A machine refuses the same finger under a second number, so these cannot be fixed by copying — compare the records, then merge them into one. Nothing changes until you confirm a merge.</p>
      ${body}
      <div class="modal-actions"><button class="btn" id="dp_close">Close</button></div>`);
    wide();
    document.getElementById('dp_close').addEventListener('click', closeModal);
    document.querySelectorAll('[data-cmp]').forEach((b) => b.addEventListener('click', () => openCompare(r.groups[Number(b.dataset.cmp)].members)));
  }

  // ---------------------------------------------------------------- compare
  async function openCompare(members) {
    openModal('<h2>Compare records</h2><p class="hint">Reading the machines and the database…</p>');
    wide();
    const r = await api.get(`/duplicates/compare?members=${encodeURIComponent(members.join(','))}`);
    if (!r.ok) {
      toast(r.error || 'Could not compare', 'err');
      return openList();
    }
    const st = { keep: r.suggestedKeep, rooms: new Set(), stale: new Set((r.stale || []).map((x) => x.employeeNo)) };
    const roomMeta = new Map(r.roomChoices.map((x) => [x.device_id, x]));
    const resetRooms = () => { st.rooms = new Set(r.roomChoices.map((x) => x.device_id)); }; // default: union of both records' rooms
    resetRooms();
    const mem = (no) => r.members.find((m) => m.employeeNo === no);

    const render = () => {
      const keepRec = mem(st.keep);
      const dupNos = r.members.filter((m) => m.employeeNo !== st.keep).map((m) => m.employeeNo);
      const cols = r.members.map((m) => {
        const isKeep = m.employeeNo === st.keep;
        const sugg = m.employeeNo === r.suggestedKeep;
        const book = m.bookings.length
          ? m.bookings.slice(0, 3).map((b) => `${esc(b.space)}${b.active ? '' : ' (ended)'}`).join(', ') + (m.bookingPersons.length ? ` <span class="hint">· booking person: ${esc(m.bookingPersons.join(', '))}</span>` : '')
          : (m.bookingPersons.length ? `<span class="hint">linked to ${esc(m.bookingPersons.join(', '))}, no active booking</span>` : '—');
        return `<div class="card" style="padding:14px 16px;flex:1;min-width:260px;border:2px solid ${isKeep ? 'var(--green, #2fb36d)' : 'var(--border-strong)'}">
          <label style="display:flex;gap:8px;align-items:center;cursor:pointer;font-weight:700"><input type="radio" name="dp_keep" value="${esc(m.employeeNo)}" ${isKeep ? 'checked' : ''}> ${isKeep ? 'KEEP' : 'Remove'} — #${esc(m.employeeNo)} ${esc(m.name)}</label>
          ${sugg ? `<div class="hint" style="margin:4px 0 8px">Suggested to keep: ${m.activeBooking ? 'has an active booking' : 'most recent activity'}</div>` : '<div style="height:8px"></div>'}
          <table style="width:100%;font-size:13px"><tbody>
            <tr><td class="hint">CNIC</td><td>${esc(m.cnic || '—')}</td></tr>
            <tr><td class="hint">Last seen</td><td>${esc(fmtDay(m.activityAt))}${m.lastSeenDevice ? ` · ${esc(m.lastSeenDevice)}` : ''}</td></tr>
            <tr><td class="hint">Door events</td><td>${m.events}</td></tr>
            <tr><td class="hint">Booking / room</td><td>${book}${m.room ? ` <span class="hint">· room ${esc(m.room)}</span>` : ''}</td></tr>
            <tr><td class="hint">Entrances</td><td>${m.entranceCount}</td></tr>
            <tr><td class="hint">Rooms</td><td>${m.rooms.length ? m.rooms.map((x) => esc(x.name)).join(', ') : '—'}</td></tr>
            <tr><td class="hint">Fingerprints</td><td>${m.fingerprints}${m.vault.fingers.length ? ` <span class="hint">(${m.vault.fingers.length} in vault)</span>` : ''}</td></tr>
            <tr><td class="hint">Face</td><td>${m.face ? 'enrolled' : 'none'}${m.vault.face ? ' <span class="hint">(in vault)</span>' : ''}</td></tr>
            <tr><td class="hint">Cards</td><td>${m.cards.length ? esc(m.cards.join(', ')) : '—'}</td></tr>
            <tr><td class="hint">Valid until</td><td>${esc(fmtEnd(m.validUntil))}</td></tr>
          </tbody></table></div>`;
      }).join('');
      // per-machine matrix
      const devIds = [...new Map(r.members.flatMap((m) => m.machines.map((x) => [x.device_id, x]))).values()];
      const cell = (m, id) => {
        const x = m.machines.find((y) => y.device_id === id);
        if (!x) return '<span class="hint">—</span>';
        return `${x.fp ? 'F' + x.fp : '-'} ${x.face ? 'Face' : '-'}${x.cards.length ? ' C' + x.cards.length : ''} <span class="hint">${esc(fmtEnd(x.validEnd))}</span>`;
      };
      const matrix = `<div class="table-wrapper" style="max-height:220px;overflow:auto"><table><thead><tr><th>Machine</th>${r.members.map((m) => `<th>#${esc(m.employeeNo)}</th>`).join('')}</tr></thead><tbody>${devIds.map((d) => `<tr><td>${esc(d.name)}</td>${r.members.map((m) => `<td>${cell(m, d.device_id)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      // rooms that only the duplicate(s) hold can be dropped; rooms the keep record has stay
      const optional = r.roomChoices.filter((x) => !x.heldBy.includes(st.keep));
      const roomsHtml = optional.length
        ? `<div class="field-help" style="margin:10px 0 4px">Rooms that only the duplicate has — tick the ones #${esc(st.keep)} should also get:</div>
           <div style="display:flex;flex-wrap:wrap;gap:6px 16px">${optional.map((x) => `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-room="${x.device_id}" ${st.rooms.has(x.device_id) ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}</div>`
        : '<div class="hint" style="margin-top:10px">The record you keep already has every room.</div>';
      openModal(`<h2>Compare &amp; merge</h2>
        <p class="hint" style="margin-bottom:8px">${esc(r.group.evidence.map((e) => e.detail).join(' · ') || 'Matched by name')}</p>
        <div style="display:flex;gap:12px;flex-wrap:wrap">${cols}</div>
        <div style="margin-top:14px"><b>Machines</b> <span class="hint">F = fingerprints, C = cards, last column = valid until</span>${matrix}</div>
        ${roomsHtml}
        ${(r.stale || []).length ? `<div class="field-help" style="margin:12px 0 4px">Left-over database rows of the same person (not on any machine) — tick to clean them up too:</div>
          <div style="display:flex;flex-wrap:wrap;gap:6px 16px">${r.stale.map((x) => `<label style="display:flex;gap:6px;align-items:center"><input type="checkbox" data-stale="${esc(x.employeeNo)}" ${st.stale.has(x.employeeNo) ? 'checked' : ''}> #${esc(x.employeeNo)} ${esc(x.name)} <span class="hint">(${esc(x.where.join(', '))})</span></label>`).join('')}</div>` : ''}
        <div id="dp_plan" style="margin-top:14px"></div>
        <div class="modal-actions" style="margin-top:16px">
          <button class="btn ghost" id="dp_back">Back</button>
          <button class="btn" id="dp_preview">Preview (changes nothing)</button>
          ${isAdmin() ? `<button class="btn danger" id="dp_merge">Merge into #${esc(st.keep)}…</button>` : '<span class="hint">Only admins can merge.</span>'}
        </div>`);
      wide();
      document.getElementById('dp_back').addEventListener('click', openList);
      document.querySelectorAll('input[name=dp_keep]').forEach((i) => i.addEventListener('change', () => { st.keep = i.value; resetRooms(); render(); }));
      document.querySelectorAll('[data-room]').forEach((c) => c.addEventListener('change', () => { const id = Number(c.dataset.room); if (c.checked) st.rooms.add(id); else st.rooms.delete(id); }));
      document.querySelectorAll('[data-stale]').forEach((c) => c.addEventListener('change', () => { if (c.checked) st.stale.add(c.dataset.stale); else st.stale.delete(c.dataset.stale); }));
      document.getElementById('dp_preview').addEventListener('click', async () => { await preview(); });
      document.getElementById('dp_merge')?.addEventListener('click', () => merge(dupNos, keepRec));
      return dupNos;
    };

    const body = () => ({ keepNo: st.keep, removeNos: [...r.members.filter((m) => m.employeeNo !== st.keep).map((m) => m.employeeNo), ...st.stale], deviceIds: [...st.rooms] });

    const preview = async () => {
      const slot = document.getElementById('dp_plan');
      slot.innerHTML = '<span class="hint">Building the plan…</span>';
      const p = await api.post('/duplicates/preview', body());
      if (!p.ok) { slot.innerHTML = `<div class="hint" style="color:var(--red)">${esc(p.error || 'Preview failed')}</div>`; return null; }
      const pl = p.plan;
      slot.innerHTML = `<div class="card" style="padding:14px 16px;border:1px dashed var(--border-strong)">
        <div style="font-weight:700;margin-bottom:8px">${esc(pl.endState)}</div>
        ${pl.warnings.map((w) => `<div class="hint" style="color:var(--amber, #d9a21b)">⚠ ${esc(w)}</div>`).join('')}
        <details open style="margin-top:8px"><summary><b>Machines (${pl.devices.length})</b></summary>
          <ul class="hint" style="margin:6px 0 0 18px;padding:0;max-height:200px;overflow:auto">${pl.devices.map((d) => `<li><b>${esc(d.device)}</b>${d.online ? '' : ' (offline — queued)'}: ${esc(d.steps.join('; '))}</li>`).join('')}</ul></details>
        <details open style="margin-top:8px"><summary><b>Database</b></summary>
          <ul class="hint" style="margin:6px 0 0 18px;padding:0">${pl.db.length ? pl.db.map((x) => `<li>#${esc(x.no)}: ${x.n} ${esc(x.label)}</li>`).join('') : '<li>Nothing stored for the duplicate number.</li>'}
          <li>Fingerprint / face templates the kept record lacks are copied to #${esc(pl.keep.employeeNo)} first; then the duplicate's vault rows are deleted.</li></ul></details>
        <div class="hint" style="margin-top:8px">The kept record #${esc(pl.keep.employeeNo)} ${esc(pl.keep.name)} is never deleted. This preview changed nothing.</div></div>`;
      return pl;
    };

    const merge = async (dupNos, keepRec) => {
      const pl = await preview();
      if (!pl) return;
      const dels = pl.devices.filter((d) => d.steps.some((s) => /^Delete duplicate/.test(s))).map((d) => d.device);
      const msg = `${pl.endState}\n\nThis will DELETE ${pl.remove.map((x) => `#${x.employeeNo} ${x.name}`).join(', ')} from ${dels.length} machine${dels.length === 1 ? '' : 's'} (${dels.slice(0, 8).join(', ')}${dels.length > 8 ? ', …' : ''}) and remove its rows from the database (vaults, members table, queued operations).\n\nKEPT and never deleted: #${pl.keep.employeeNo} ${pl.keep.name}.${pl.warnings.length ? '\n\nWarnings:\n- ' + pl.warnings.join('\n- ') : ''}`;
      const ok = await confirmDialog({ title: `Merge into #${pl.keep.employeeNo} ${pl.keep.name}?`, message: msg, confirmText: pl.needsAck ? 'Merge (a re-scan will be needed)' : 'Delete duplicate and merge', danger: true });
      if (!ok) { render(); return; }
      await runMerge(pl);
    };

    const runMerge = async (pl) => {
      const b = body();
      const bar = progressBar(pl.devices.length, `Merging into #${b.keepNo} —`);
      const results = [];
      let failed = null;
      try {
        const prep = await api.post('/duplicates/merge', { ...b, phase: 'prepare', confirm: true });
        if (!prep.ok) throw new Error(prep.error || 'could not secure the templates');
        const ids = pl.devices.map((d) => d.device_id);
        const doDevices = async (list) => {
          const chunks = []; for (let i = 0; i < list.length; i += 6) chunks.push(list.slice(i, i + 6));
          await runBatched(chunks, async (chunk) => {
            const rr = await api.post('/duplicates/merge', { ...b, phase: 'devices', onlyIds: chunk, acceptRescan: !!pl.needsAck, confirm: true });
            if (rr.ok) results.push(...rr.results); else chunk.forEach((id) => results.push({ device_id: id, device: `machine ${id}`, ok: false, errors: [rr.error || 'request failed'], steps: [], conflicts: [] }));
          }, bar, 2);
        };
        await doDevices(ids);
        let fin = await api.post('/duplicates/merge', { ...b, phase: 'finalize', confirm: true });
        if (!fin.ok && fin.remaining?.length) { // one retry for machines that still hold the duplicate
          await doDevices([...new Set(fin.remaining.map((x) => x.device_id))]);
          fin = await api.post('/duplicates/merge', { ...b, phase: 'finalize', confirm: true });
        }
        if (!fin.ok) failed = fin.error || 'finalize failed';
        bar.close();
        showResult(pl, results, fin, failed);
      } catch (e) {
        bar.close();
        showResult(pl, results, null, String(e.message || e));
      }
      if (h.onChanged) h.onChanged();
    };

    const showResult = (pl, results, fin, failed) => {
      const bad = results.filter((x) => !x.ok);
      const queued = results.filter((x) => x.queued);
      const conf = results.flatMap((x) => x.conflicts || []);
      openModal(`<h2>${failed || bad.length ? 'Merge needs attention' : 'Merged'}</h2>
        <p class="hint">${failed ? `<b style="color:var(--red)">${esc(failed)}</b> Nothing was removed from the database. It is safe to run the merge again.` : `#${esc(pl.keep.employeeNo)} ${esc(pl.keep.name)} is now the only record. ${esc(pl.remove.map((x) => '#' + x.employeeNo).join(', '))} removed from the machines and the database.`}
        ${queued.length ? `<br>${queued.length} offline machine(s) were queued and will finish when they reconnect.` : ''}
        ${conf.length ? `<br><b>${conf.length} credential(s) refused</b> because they are registered under another number — merge that record too.` : ''}</p>
        <div class="table-wrapper" style="max-height:340px;overflow:auto"><table><thead><tr><th>Machine</th><th>Result</th></tr></thead><tbody>
        ${results.sort((a, b) => String(a.device).localeCompare(String(b.device))).map((x) => `<tr><td>${esc(x.device)}</td><td>${x.ok ? (x.queued ? '<span class="badge pending">queued</span> ' : '<span class="badge ok">done</span> ') : '<span class="badge error">failed</span> '}${esc((x.errors || []).concat(x.steps || []).join('; '))}</td></tr>`).join('')}
        </tbody></table></div>
        <div class="modal-actions"><button class="btn primary" id="dp_done">Close</button></div>`);
      wide();
      document.getElementById('dp_done').addEventListener('click', closeModal);
    };

    render();
  }

  return { openList, openCompare, reportOutcome, reportDuplicate, outcome };
}

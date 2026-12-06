import { api, currentMemberId } from './api.js';
import { e } from './ui.js';

// Only remember a preference. The server's current membership list is authoritative.
export function clubSelection() {
  let previous;
  return (clubs, memberId, requested) => {
    const key = 'ithaca.activeClub.' + memberId;
    let preferred = requested ?? (previous?.memberId === memberId ? previous.club?.id : undefined);
    try { preferred ??= globalThis.sessionStorage?.getItem(key); } catch { /* memory only */ }
    const club = clubs.find(item => item.id === preferred) ?? clubs.at(0);
    try {
      if (club) globalThis.sessionStorage?.setItem(key, club.id);
      else globalThis.sessionStorage?.removeItem(key);
    } catch { /* memory only */ }
    const changed = previous?.memberId !== memberId || previous?.club?.id !== club?.id;
    previous = { memberId, clubs, club, changed, scope: changed ? {} : previous.scope };
    return previous;
  };
}

export const selectClub = clubSelection();
export async function loadClub() {
  return selectClub((await api('/clubs')).data, currentMemberId());
}

export function clubPicker({ clubs, club }) {
  if (!club) return '';
  return `<div class="module-context"><label for="active-club">Active club</label>
    <select id="active-club">${clubs.map(item => `<option value="${e(item.id)}"${item.id === club.id ? ' selected' : ''}>${e(item.name)}</option>`).join('')}</select></div>`;
}

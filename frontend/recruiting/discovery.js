import { api } from '../shared/api.js';

export async function getDiscoveryOptions() {
  const { data } = await api('/recruiter/discovery-options');
  return data;
}

// Integration boundary for a future profile service. Keep public response fields stable.
export async function searchProfiles(filters = {}) {
  const query = new URLSearchParams();
  for (const field of ['name', 'skill', 'major', 'university', 'year', 'club', 'state']) {
    const value = String(filters[field] ?? '').trim();
    if (value) query.set(field, value);
  }
  const { data } = await api(`/recruiter/profiles${query.size ? `?${query}` : ''}`);
  return data;
}

export async function discoveryForm() {
  const { data } = await api('/me/discovery');
  return `<form class="module-panel" id="discovery-settings">
    <fieldset><legend>My sharing preferences</legend>
      <p>Both options are off by default. Each applies across your current clubs that also opt in.</p>
      <label><input type="checkbox" name="visibleToCompanies" ${data.visibleToCompanies ? 'checked' : ''}>
        Share my academic profile, participating clubs, approved work descriptions, points and skills in recruiter search.</label>
      <label><input type="checkbox" name="courtOptIn" ${data.courtOptIn ? 'checked' : ''}>
        Show my name, major, participating clubs and approved activity in Court rankings. Club scores include attendance.</label>
      <p>Your club’s internal ledger remains available to members.</p>
      <button type="submit">Save preferences</button> <span role="status"></span>
    </fieldset></form>`;
}

export function bindDiscovery(root, rerender) {
  const form = root.querySelector('#discovery-settings');
  form?.addEventListener('submit', async event => {
    event.preventDefault();
    const fields = form.querySelector('fieldset');
    const status = form.querySelector('[role="status"]');
    const body = { visibleToCompanies: form.elements.visibleToCompanies.checked, courtOptIn: form.elements.courtOptIn.checked };
    fields.disabled = true;
    status.textContent = 'Saving…';
    try {
      await api('/me/discovery', { method: 'PUT', body });
      await rerender({ preview: false });
    } catch (error) { status.textContent = error.message; }
    finally { fields.disabled = false; }
  });
}

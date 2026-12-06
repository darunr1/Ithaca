import { selectClub, clubPicker } from './shared/active-club.js';
import { api, currentMemberId, setCurrentMemberId } from './shared/api.js';
import { e, initials } from './shared/ui.js';
import { renderHome, bindHome } from './core/home.js';
import { renderProjects, bindProjects } from './core/projects.js';
import { renderAthena, bindAthena } from './core/athena.js';
import { renderKleos, bindKleos } from './core/kleos.js';
import { renderMember } from './core/member.js';
import { bindCourtSuggestions } from './recruiting/suggestions.js';
import { renderCourt, bindCourt } from './recruiting/court.js';
import { renderBow, bindBow } from './recruiting/bow.js';
// [title, view, bind?, nav section]
const pages = { home: ['Ithaca Home', renderHome, bindHome], projects: ['Projects', renderProjects, bindProjects], athena: ['Athena', renderAthena], kleos: ['Kleos Ledger', renderKleos, bindKleos], member: ['Member stats', renderMember, null, 'kleos'], court: ['The Court', renderCourt, bindCourt], bow: ['Bow', renderBow, bindBow] };
let revision = 0;
async function render(argument, requested) {
  const currentRevision = ++revision;
  const [route, param] = (location.hash.slice(1) || 'home').split('/');
  const key = pages[route] ? route : 'home';
  const [title, view, bind, section = key] = pages[key];
  document.title = `${title} · Ithaca`;
  document.querySelector('#breadcrumb').textContent = title;
  document.querySelectorAll('nav a').forEach(link => { if (link.dataset.page === section) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
  document.querySelectorAll('.module-top-nav a').forEach(link => { if (link.dataset.moduleLink === section) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current'); });
  const content = document.querySelector('#content');
  content.setAttribute('aria-busy', 'true');
  content.replaceChildren();
  let context;
  const display = html => {
    content.innerHTML = (context ? clubPicker(context) : '') + html;
    content.querySelector('#active-club')?.addEventListener('change', event => render(undefined, event.target.value));
  };
  try {
    const { data: clubs } = await api('/clubs');
    if (currentRevision !== revision) return;
    context = selectClub(clubs, currentMemberId(), requested);
    if (context.changed) argument = undefined;
    if (key === 'member' && requested) {
      location.hash = 'kleos';
      return;
    }
    const html = await view(argument === undefined && param ? decodeURIComponent(param) : argument, context);
    if (currentRevision !== revision) return;
    display(html);
    if (argument === undefined) window.scrollTo(0, 0);
    bind?.(content, next => currentRevision === revision && render(next), context); // Kleos binds its own controls, including #ranking-range
    if (key === 'athena') bindAthena(context);
    if (key === 'court') bindCourtSuggestions(content);

  } catch (error) {
    if (currentRevision !== revision) return;
    display(`<div class="notice" role="alert">${e(error.message)} No replacement demo data was loaded.</div><button id="retry">Try again</button>`);
    document.querySelector('#retry').addEventListener('click', () => render(argument));
  } finally { if (currentRevision === revision) content.removeAttribute('aria-busy'); }
}
// "Viewing as" picker: switches the demo identity so officer and member views can be compared.
async function setupIdentity() {
  const select = document.querySelector('#identity');
  const identity = await api('/auth/me');
  if (identity.meta.authentication === 'supabase') {
    const profile = identity.data.profile;
    document.querySelector('#identity-avatar').textContent = initials(profile.name);
    document.querySelector('#identity-name').textContent = profile.name;
    document.querySelector('#identity-detail').textContent = [profile.major, profile.universityId].filter(Boolean).join(' · ');
    setCurrentMemberId(profile.internalMemberId);
    return;
  }
  const { data: clubs } = await api('/clubs');
  const rosters = await Promise.all(clubs.map(c => api(`/clubs/${c.id}/roster`)));
  const seen = new Set();
  select.innerHTML = clubs.map((club, i) => `<optgroup label="${e(club.name)}">${rosters[i].data.filter(m => !seen.has(m.id) && seen.add(m.id)).map(m => `<option value="${e(m.id)}">${e(m.name)}${club.officerIds.includes(m.id) ? ' · Officer' : ''}</option>`).join('')}</optgroup>`).join('');
  const describe = () => {
    const member = rosters.flatMap(r => r.data).find(m => m.id === select.value);
    document.querySelector('#identity-avatar').textContent = initials(member?.name);
    document.querySelector('#identity-name').textContent = member?.name ?? 'Unknown';
    document.querySelector('#identity-detail').textContent = 'Demo identity';
  };
  select.value = seen.has(currentMemberId()) ? currentMemberId() : select.options[0]?.value;
  setCurrentMemberId(select.value);
  describe();
  select.addEventListener('change', () => { setCurrentMemberId(select.value); describe(); render(); });
}
window.addEventListener('hashchange', () => render());
if (['localhost', '127.0.0.1'].includes(location.hostname)) {
  try { await fetch('/api/athena-dev-session', { method: 'POST', credentials: 'same-origin' }); } catch { /* normal auth handles non-local environments */ }
}
try { await setupIdentity(); } catch { document.querySelector('#identity-detail').textContent = 'Identity list unavailable'; }
render();

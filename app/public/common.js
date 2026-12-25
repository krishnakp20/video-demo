// Shared by the pages behind the login
const $ = i => document.getElementById(i);
async function api(url, data) { // GET, or POST when data is given
  const r = await fetch(url, data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) }), j = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(j.error || 'The server did not answer properly (' + r.status + ')');
  return j;
}
async function header(title) { // top bar with links, username and log out
  const me = await api('/api/me'), h = document.querySelector('header'), b = document.createElement('b'); b.textContent = title; h.append(b);
  for (const [t, u] of [['Agent desk', '/agent'], ['Reports', '/reports'], ...(me.role === 'supervisor' ? [['Users', '/users']] : [])]) if (u !== location.pathname) {
    const a = document.createElement('a'); a.textContent = t; a.href = u; if (location.pathname === '/agent') a.target = '_blank'; h.append(a); }
  const out = document.createElement('button'); out.className = 'grey'; out.id = 'logout'; out.textContent = 'Log out ' + me.name;
  out.onclick = async () => { await api('/logout', {}); location.reload(); }; h.append(out); return me;
}
function row(table, cells, head) {
  const r = table.insertRow();
  for (const x of cells) { const d = document.createElement(head ? 'th' : 'td'); x instanceof Node ? d.append(x) : d.textContent = x; r.append(d); }
}

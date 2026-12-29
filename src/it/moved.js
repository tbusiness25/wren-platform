'use strict';
// Wren IT (25 Dec 2026): the technical pages that lived in Roost. ONE list, read by the portal (what to show and which calls those
// pages may make), by Roost (what to hide when it_portal_moved is on) and by the tests.
//   src       the same Roost page, framed. One file, two doors: nothing is copied.
//   apis      the calls that page makes. In Wren IT anything not listed here or under /api/it is refused.
//   sections  Roost menu ids to hide, and paths = pages and merged-page tabs to hide, when the switch is on.
//   both      also stays in Roost whatever the switch says, because managers use it in the working week.
const PAGES = [
  { id: 'audit-usage', group: 'Audit', title: 'Who uses Wren', blurb: 'Time spent, pages opened and busy hours, person by person.', src: '/audit.html', apis: ['/api/audit'], sections: ['audit'], paths: ['/audit.html', '/admin/system/audit-log'] },
  { id: 'view-as', group: 'Audit', title: 'Viewed as someone else', blurb: 'Every time a manager looked at Wren as a parent or colleague sees it.', src: '/view-as-history.html', apis: ['/api/view-as/history'], sections: [], paths: ['/view-as-history.html'] },
  { id: 'login-health', group: 'Sign-in', title: 'Sign-in health', blurb: 'Who can sign in where, who is locked out and what is missing.', src: '/login-health.html', apis: ['/api/login-health', '/api/auth/lockouts', '/api/auth/oidc'], sections: ['login-health'], paths: ['/login-health.html'] },
  { id: 'cf-access', group: 'Sign-in', title: 'Cloudflare list', blurb: 'The email addresses Cloudflare lets through to the internet addresses.', src: '/cf-access.html', apis: ['/api/cf-access'], sections: ['cf-access'], paths: ['/cf-access.html'] },
  { id: 'devices', group: 'Sign-in', title: 'Set-up tablets', blurb: 'The tablets and computers that hold a Wren key.', src: '/admin/devices', serverPage: true, apis: ['/api/devices'], sections: [], paths: ['/admin/devices'] },
  { id: 'security', group: 'Security', title: 'Security checks', blurb: 'The weekly scans, the self-checks and the report.', src: '/security.html', apis: ['/api/security', '/api/security-scans', '/api/devices/status'], sections: ['security'], paths: ['/security.html'] },
  { id: 'security-keys', group: 'Security', title: 'Keys: ask for a change', blurb: 'The owner asks for a key to be changed. Values are never shown.', src: '/security-keys.html', apis: ['/api/security-keys'], sections: ['security-keys'], paths: ['/security-keys.html'] },
  { id: 'monitor', group: 'Security', title: 'Watch alerts', blurb: 'What Wren’s own monitor noticed.', src: '/monitor.html', apis: ['/api/monitor'], sections: ['monitor'], paths: ['/monitor.html'] },
  { id: 'system', group: 'System', title: 'Connections and backups', blurb: 'What Wren is connected to, the backups and the technical notes.', src: '/admin/system/integrations?tabs=integrations,backups,tech,docs', apis: ['/api/admin/settings', '/api/admin/notification-prefs', '/api/workflows', '/api/vapi/dnd', '/api/phone/settings', '/api/open-banking/xero', '/api/finance/xero', '/api/finance/status', '/api/backup', '/api/funding-portal/extension', '/api/devices/status', '/api/integrations', '/api/google-cal/status'], sections: [], paths: ['/admin/system/integrations', '/admin/system/backups', '/admin/system/tech', '/admin/system/docs'] },
  { id: 'models', group: 'System', title: 'Local models', blurb: 'The AI box: models, speed tests and which job uses which.', src: '/local-models.html', apis: ['/api/local-models'], sections: ['local-models'], paths: ['/local-models.html'] },
  { id: 'assistant-prompt', group: 'System', title: 'Hermes’s instructions', blurb: 'What the assistant is told, section by section.', src: '/assistant-prompt.html', apis: ['/api/assistant-prompt'], sections: ['assistant-prompt'], paths: ['/assistant-prompt.html'] },
  { id: 'assistant-setup', group: 'System', title: 'Assistant set-up and log', blurb: 'The browser assistant and what it did.', src: '/assistant-setup.html', apis: ['/api/assistant-browser'], sections: ['wren-assistant-setup'], paths: ['/assistant-setup.html'] },
  { id: 'workflows', group: 'System', title: 'Workflows', blurb: 'The n8n workflows and whether they ran.', src: '/admin/intelligence/workflows?tabs=workflows', apis: ['/api/n8n-hub'], sections: [], paths: ['/admin/intelligence/workflows'] },
  { id: 'recipes', group: 'System', title: 'Automations', blurb: 'The jobs Wren runs by itself.', src: '/admin/automations/recipes', apis: ['/api/automations'], sections: ['automations-hub'], paths: ['/admin/automations/recipes'] },
  { id: 'gateway', group: 'System', title: 'Email gateway', blurb: 'How email gets in and out of Wren.', src: '/admin/communications/gateway?tabs=gateway', apis: [], roostOnly: 'It shows families’ email, so it stays in Roost.', sections: [], paths: [] },
  { id: 'promote', group: 'Set-up', title: 'Promote to live', blurb: 'Moving a build from the test copy to the live one.', src: '/promote.html', apis: ['/api/promote'], sections: ['promote'], paths: ['/promote.html'] },
  { id: 'module-builder', group: 'Set-up', title: 'Module builder', blurb: 'Making a new form or register.', src: '/module-builder.html', apis: ['/api/modules'], sections: ['module-builder'], paths: ['/module-builder.html'] },
  { id: 'setup', group: 'Set-up', title: 'First set-up', blurb: 'The questions Wren asks on a new installation.', src: '/setup.html', apis: ['/api/setup', '/api/admin/rooms', '/api/admin/settings', '/api/features'], sections: [], paths: ['/setup.html'] },
  { id: 'import', group: 'Set-up', title: 'Import', blurb: 'Bringing records in from another system.', src: '/import-wizard.html', apis: [], roostOnly: 'It opens children’s records, so it is done in Roost.', sections: [], paths: [] },
  { id: 'building-devices', group: 'Devices', title: 'Sensors and switches', blurb: 'The Zigbee sensors, plugs and buttons.', src: '/building-devices.html', apis: ['/api/building-devices'], both: true, sections: [], paths: [] },
  { id: 'phone-lines', group: 'Devices', title: 'Phone lines', blurb: 'The lines and the phones that ring.', src: '/phone-connect.html', apis: ['/api/phone/settings', '/api/phone/connect', '/api/phone/config', '/api/phone/devices'], both: true, sections: [], paths: [] },
];
// What the page frame itself asks for on every page: the menu, colours and the person's own permissions. Reading only.
const FRAME_GET = ['/api/features/public', '/api/nav-layout', '/api/permissions/me', '/api/appearance', '/api/edition', '/api/build', '/api/auth/me', '/api/public/branding', '/api/whats-new', '/api/away-mode/banner', '/api/it-portal/moved'];
const FRAME_POST = ['/api/audit/beacon'];
// The Roost menu also asks for counts, and whether to show other rows ("…/access"). Not here: refused, but quietly, because nobody was
// trying to do anything.
const QUIET = ['/api/messages/threads', '/api/notifications/unread', '/api/attention/mylist', '/api/attention/summary', '/api/admin/wipe-status'];
const quiet = (method, path) => method === 'GET' && (QUIET.includes(path) || /^\/api\/[a-z-]+\/access$/.test(path));

const under = (path, prefix) => path === prefix || path.startsWith(prefix + '/');
/** Pure: may a page framed in Wren IT make this call? path is lower case, no query string. */
function apiAllowed(method, path) {
  if ((method === 'GET' || method === 'HEAD') && FRAME_GET.some(p => under(path, p))) return true;
  if (method === 'POST' && FRAME_POST.includes(path)) return true;
  return PAGES.some(p => !p.roostOnly && p.apis.some(a => under(path, a)));
}
const htmlFiles = () => new Set(PAGES.filter(p => !p.roostOnly).map(p => p.src.split('?')[0]).filter(s => s.endsWith('.html')));
const spaRoutes = () => new Set(PAGES.filter(p => !p.roostOnly).map(p => p.src.split('?')[0]).filter(s => !s.endsWith('.html')));
/** For Roost, when the switch is on. */
const forRoost = () => {
  const gone = PAGES.filter(p => !p.both && !p.roostOnly);
  return { sections: [...new Set(gone.flatMap(p => p.sections))], paths: [...new Set(gone.flatMap(p => p.paths))], pages: gone.map(p => ({ id: p.id, title: p.title, paths: p.paths })) };
};
module.exports = { PAGES, FRAME_GET, FRAME_POST, quiet, apiAllowed, htmlFiles, spaRoutes, forRoost };

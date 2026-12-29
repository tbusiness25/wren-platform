'use strict';

const AREAS = [
  'Observations',
  'Diary & care',
  'Risk assessments & H&S',
  'Planning',
  'Messages & parents',
  'Reports & assessments',
  'Children & admin',
  'Rota/HR',
  'Training & CPD',
  'Ask Wren / AI',
  'Phonics',
  'Other',
];

// Ordered, most-specific-first. Each `re` is tested against the lower-cased path.
const AREA_RULES = [
  { area: 'Phonics', re: /phonics/ },
  { area: 'Ask Wren / AI', re: /ask-wren|ai-chat|ai-helper|\bassistant\b|\baria\b|intelligence\/ai/ },
  { area: 'Risk assessments & H&S', re: /risk-assessment|health-safety|fire-safety|\bcoshh\b|safeguarding|incident|accident|medicine|\bpolic(y|ies)\b/ },
  { area: 'Diary & care', re: /\bdiary\b|sleep|clockin|\bdoor\b|cctv|cot-cam|\bkitchen\b|\bmenu\b|\bduties\b/ },
  { area: 'Observations', re: /observ|next-step|two-year-check|\bjourney\b/ },
  // HR self-service + rota/payroll/staffing BEFORE Planning, so e.g.
  // /admin/finance-hmrc/termly (an HMRC calendar page, not a curriculum one)
  // doesn't fall into Planning just because it contains "termly".
  { area: 'Rota/HR', re: /\brota\b|bradford|absence|supervis|work-pattern|payroll|\bhmrc\b|staffing|occupancy|room-headcount|recruitment|single-central-record|\bovertime\b|\btoil\b|\bleave\b|lateness|discipline|entitlement|staff-pins|warnings|\bsick|\/staff\/|\/staff-|\bstaff-clock|\bmy-|\bperformance\b/ },
  { area: 'Training & CPD', re: /\bcpd\b|training|knowledge|academy|handbook|induction|apprentice/ },
  { area: 'Planning', re: /\bplanning\b|curriculum|half-term|focus-block|resource-card|visual-schedule|activities-resources|termly-plan|keyperson-planning|room-planning|room-meeting/ },
  { area: 'Messages & parents', re: /message|\bcomms\b|communication|newsletter|inbox|parent|permission-slip|\bsurvey\b|consultation|\bfamily\b/ },
  { area: 'Reports & assessments', re: /report|review|inspection|assessment|\btracker\b|framework|termly-tracker|termly-review|termly-update/ },
  { area: 'Children & admin', re: /\bchild\b|admission|waitlist|funding|financ|invoice|payment|data-governance|permission|setting|\bsystem\/|\baudit\b|notification|viewing|\bbuilding\b|camera|cockpit|dashboard|\bsen\b|paperwork/ },
];

const _cache = new Map();

/** Map a client page path (e.g. "/admin/staff/observations") to one of AREAS. */
function areaForPath(rawPath) {
  const p = String(rawPath || '').toLowerCase();
  if (!p) return 'Other';
  if (_cache.has(p)) return _cache.get(p);
  let area = 'Other';
  for (const rule of AREA_RULES) {
    if (rule.re.test(p)) { area = rule.area; break; }
  }
  // Fallback: any unmatched Roost console page is still administrative.
  // /ey/* unmatched pages deliberately stay 'Other' — the EY home/calendar/
  // utility pages aren't any one of the 11 named areas.
  if (area === 'Other' && p.startsWith('/admin/')) area = 'Children & admin';
  if (_cache.size < 5000) _cache.set(p, area); // paths include child/observation ids — bounded so this never grows unbounded
  return area;
}

// 24 Dec 2026 (insight): 44% of the time sits in 'Other' because the register and Nest home have no area of their own. The
// table managers open today keeps its areas; the new Time in Wren page and one person's own view use these.
const DETAIL = [
  { area: 'Registers & headcount', re: /(^|\/)(weekly-)?register(-print)?(\.html)?$|headcount/ },
  { area: 'Home page & menus', re: /^\/$|^\/ey\/?$|^\/ey\/(home|more)$|^\/today\.html$|^\/home(\.html)?$/ },
];
const AREAS_IN_DETAIL = AREAS.filter(a => a !== 'Other').concat(DETAIL.map(d => d.area), 'Other');
function areaInDetail(rawPath) {
  const p = String(rawPath || '').toLowerCase().split(/[?#]/)[0], hit = DETAIL.find(d => d.re.test(p));
  if (hit) return hit.area;
  const area = areaForPath(rawPath);
  return area === 'Other' && p.startsWith('/roost/') ? 'Children & admin' : area;
}

module.exports = { AREAS, AREA_RULES, areaForPath, AREAS_IN_DETAIL, areaInDetail };

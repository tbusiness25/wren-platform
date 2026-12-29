// National sickness-absence comparison figures — b596 (2026-11-16).
//
// Researched 16 Nov 2026, logged in full at
// /app/ladn-ready/logs/b596-national-stats.md. ONE module so the figures
// a member of staff is compared against are the same wherever this renders,
// and so re-checking them each May (when ONS publishes) is a one-file edit.
//
// No childcare-specific UK figure exists; "care sector" (health and social
// work) is the nearest published comparator.
'use strict';

module.exports = {
  as_of_year: 2025,
  bars: [
    {
      key: 'ons_all_workers',
      label: 'UK average, all workers',
      days_per_year: 4.4,
      source: 'ONS, Sickness absence in the UK labour market: 2025',
      source_year: 2025,
      url: 'https://www.ons.gov.uk/employmentandlabourmarket/peopleinwork/labourproductivity/articles/sicknessabsenceinthelabourmarket/2025',
    },
    {
      key: 'ons_care_sector',
      label: 'Care sector average (nearest to childcare)',
      days_per_year: 6.2,
      source: 'ONS 2025, health and social work sector',
      source_year: 2025,
      url: 'https://www.cliftoningram.co.uk/news/latest-news/uk-sickness-absence-data-2025-what-the-latest-figures-mean-against-the-backdrop-of-the-employment-rights-act/',
    },
    {
      key: 'cipd_employer_reported',
      label: 'Employer-reported average (all sectors)',
      days_per_year: 9.4,
      source: 'CIPD/Simplyhealth, Health and wellbeing at work 2025',
      source_year: 2025,
      url: 'https://www.britsafe.org/safety-management/2025/sick-days-highest-for-fifteen-years-says-cipd-with-mental-health-ill-cited-as-the-main-reason',
    },
  ],
  note: 'No childcare-specific national figure is published, so the care-sector '
      + '(health and social work) figure is shown as the nearest comparator.',
};

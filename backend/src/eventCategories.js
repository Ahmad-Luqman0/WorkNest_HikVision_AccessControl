// Single source of truth for Hikvision access_event_category codes
// (the protocol's "minor" event type). Used by the API responses, and
// mirrored into dbo.WN_HIK_EventCategories at startup so SQL queries can
// JOIN to a readable label:
//
//   SELECT e.*, c.label
//   FROM WN_HIK_Events e
//   LEFT JOIN WN_HIK_EventCategories c ON c.code = e.access_event_category
//
// Meanings follow Hikvision's own ACS event list (the MINOR_* constants) and
// were checked against this fleet's history: 23 is always followed by an
// unlock, 104 almost never is.
//
// Add new codes here — the DB table updates itself on the next start/deploy.
export const ACCESS_EVENT_CATEGORY_MAPPING = {
  1: { label: 'Entry authorized', denied: false },
  2: { label: 'Card + password', denied: false },
  21: { label: 'Door unlocked', denied: false }, // by anything: scan, exit button, dashboard, app
  22: { label: 'Door locked', denied: false },
  23: { label: 'Exit button pressed (inside)', denied: false },
  24: { label: 'Exit button released', denied: false },
  25: { label: 'Door opened (sensor)', denied: false },
  26: { label: 'Door closed (sensor)', denied: false },
  27: { label: 'Door opened abnormally', denied: false },
  28: { label: 'Door open timeout', denied: false },
  38: { label: 'Fingerprint OK', denied: false },
  39: { label: 'Fingerprint denied', denied: true },
  75: { label: 'Face OK', denied: false },
  76: { label: 'Face not recognized', denied: true },
  112: { label: 'Face does not match ID card', denied: true },
  // Codes observed in the field on this fleet:
  8: { label: 'Card expired', denied: true },
  9: { label: 'Unregistered card', denied: true },
  104: { label: 'Live-face check failed', denied: true }, // names the person it recognized, but keeps the door locked
  151: { label: 'Wrong password', denied: true },
};

export const categoryLabel = (code) =>
  ACCESS_EVENT_CATEGORY_MAPPING[Number(code)]?.label || `Event ${code}`;

// Every denied code, for SQL "NOT IN (...)" lists.
export const DENIED_CODES = Object.entries(ACCESS_EVENT_CATEGORY_MAPPING)
  .filter(([, m]) => m.denied)
  .map(([code]) => Number(code));

export const isDeniedCategory = (code) =>
  !!ACCESS_EVENT_CATEGORY_MAPPING[Number(code)]?.denied;

export function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

export function istToUtcIcs(year: number, month: number, day: number, hour: number, minute: number): string {
  // India Standard Time (IST) is fixed UTC+05:30 (330 minutes) with no DST
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, 0) - 330 * 60 * 1000;
  const dt = new Date(utcMs);
  return (
    dt.getUTCFullYear() +
    pad2(dt.getUTCMonth() + 1) +
    pad2(dt.getUTCDate()) +
    'T' +
    pad2(dt.getUTCHours()) +
    pad2(dt.getUTCMinutes()) +
    pad2(dt.getUTCSeconds()) +
    'Z'
  );
}

export function escapeIcsText(str: unknown): string {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

export function foldIcsLine(line: string): string {
  const str = String(line || '');
  if (str.length <= 73) return str;
  const out: string[] = [];
  let pos = 0;
  let limit = 73;
  while (pos < str.length) {
    const chunk = str.slice(pos, pos + limit);
    out.push(pos === 0 ? chunk : ' ' + chunk);
    pos += limit;
    limit = 72;
  }
  return out.join('\r\n');
}

export interface CalendarEventSpec {
  id: string;
  group?: string;
  summary: string;
  location?: string;
  description?: string;
  start: [number, number, number, number, number];
  end: [number, number, number, number, number];
  alarms?: string[];
}

export function buildGoogleCalendarUrl(ev: CalendarEventSpec): string {
  const dtStart = istToUtcIcs(ev.start[0], ev.start[1], ev.start[2], ev.start[3], ev.start[4]);
  const dtEnd = istToUtcIcs(ev.end[0], ev.end[1], ev.end[2], ev.end[3], ev.end[4]);
  return (
    'https://calendar.google.com/calendar/render?action=TEMPLATE' +
    '&text=' + encodeURIComponent(ev.summary) +
    '&dates=' + encodeURIComponent(dtStart + '/' + dtEnd) +
    '&location=' + encodeURIComponent(ev.location || '') +
    '&details=' + encodeURIComponent(ev.description || '')
  );
}

export interface CalendarMeta {
  calendarName?: string;
  prodId?: string;
  uidPrefix?: string;
  timeZone?: string;
}

export function buildIcsCalendarText(events: CalendarEventSpec[], meta?: CalendarMeta): string {
  const now = new Date();
  const dtStamp =
    now.getUTCFullYear() +
    pad2(now.getUTCMonth() + 1) +
    pad2(now.getUTCDate()) +
    'T' +
    pad2(now.getUTCHours()) +
    pad2(now.getUTCMinutes()) +
    pad2(now.getUTCSeconds()) +
    'Z';

  const prodId = meta?.prodId || '-//Trip Pocket Guide//Planner//EN';
  const calName = meta?.calendarName || 'Trip Pocket Guide';
  const uidPrefix = meta?.uidPrefix || 'trip-';
  const tz = meta?.timeZone || 'Asia/Kolkata';

  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${prodId}`,
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    foldIcsLine('X-WR-CALNAME:' + escapeIcsText(calName)),
    `X-WR-TIMEZONE:${tz}`,
  ];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const dtStart = istToUtcIcs(ev.start[0], ev.start[1], ev.start[2], ev.start[3], ev.start[4]);
    const dtEnd = istToUtcIcs(ev.end[0], ev.end[1], ev.end[2], ev.end[3], ev.end[4]);
    lines.push('BEGIN:VEVENT');
    lines.push('UID:' + uidPrefix + ev.id + '@pocketguide.local');
    lines.push('DTSTAMP:' + dtStamp);
    lines.push('DTSTART:' + dtStart);
    lines.push('DTEND:' + dtEnd);
    lines.push(foldIcsLine('SUMMARY:' + escapeIcsText(ev.summary)));
    if (ev.location) {
      lines.push(foldIcsLine('LOCATION:' + escapeIcsText(ev.location)));
    }
    if (ev.description) {
      lines.push(foldIcsLine('DESCRIPTION:' + escapeIcsText(ev.description)));
    }
    const alarms = Array.isArray(ev.alarms) ? ev.alarms : [];
    for (let a = 0; a < alarms.length; a++) {
      lines.push('BEGIN:VALARM');
      lines.push('ACTION:DISPLAY');
      lines.push('TRIGGER:' + alarms[a]);
      lines.push(foldIcsLine('DESCRIPTION:' + escapeIcsText(ev.summary)));
      lines.push('END:VALARM');
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

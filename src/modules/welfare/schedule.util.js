function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value || ''));
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isValidIanaTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en', {timeZone: value.trim()});
    return true;
  } catch {
    return false;
  }
}

function getLocalParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(value.year),
    month: Number(value.month),
    day: Number(value.day),
    weekday: value.weekday,
    hour: Number(value.hour),
    minute: Number(value.minute),
    second: Number(value.second),
  };
}

function toLocalEpoch(parts) {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second || 0);
}

function dateAt(dayEpoch, minuteOfDay) {
  return dayEpoch + minuteOfDay * 60_000;
}

function dayStart(epoch) {
  const value = new Date(epoch);
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

function dailyWindows(startMinute, endMinute, localDayEpoch) {
  const windows = [];
  for (let offset = -2; offset <= 2; offset += 1) {
    const startDay = localDayEpoch + offset * 86_400_000;
    const start = dateAt(startDay, startMinute);
    const end = endMinute > startMinute
      ? dateAt(startDay, endMinute)
      : dateAt(startDay + 86_400_000, endMinute);
    windows.push({start, end});
  }
  return windows;
}

function typeWindows(type, scheduleTime, localDayEpoch) {
  const windows = [];
  for (let offset = -2; offset <= 2; offset += 1) {
    const day = localDayEpoch + offset * 86_400_000;
    if (type === 'overnight') {
      windows.push({start: dateAt(day, 18 * 60), end: dateAt(day + 86_400_000, 8 * 60)});
    } else if (type === 'weekdays_daytime') {
      const weekday = new Date(day).getUTCDay();
      if (weekday >= 1 && weekday <= 5) {
        windows.push({start: dateAt(day, 8 * 60), end: dateAt(day, 17 * 60)});
      }
    } else if (type === 'weekdays_afterhours') {
      const weekday = new Date(day).getUTCDay();
      if (weekday >= 1 && weekday <= 5) {
        windows.push({start: dateAt(day, 17 * 60), end: dateAt(day + 86_400_000, 8 * 60)});
      }
    } else if (type === 'weekend' || type === 'weekends_24h') {
      const weekday = new Date(day).getUTCDay();
      const saturday = day + ((6 - weekday + 7) % 7) * 86_400_000;
      windows.push({start: saturday, end: saturday + 2 * 86_400_000});
    } else if (type === 'before8') {
      const cutoff = parseTime(scheduleTime);
      if (cutoff !== null) windows.push({start: day, end: dateAt(day, cutoff)});
    }
  }
  return windows;
}

function findActiveScheduleWindow({now, timeZone, type, scheduleTime, groupWorkingHours, memberWorkingHours}) {
  if (!isValidIanaTimeZone(timeZone)) {
    throw new Error('A valid organization IANA timezone is required for Welfare Timer scheduling.');
  }
  const groupStart = parseTime(groupWorkingHours?.start);
  const groupEnd = parseTime(groupWorkingHours?.end);
  const memberStart = parseTime(memberWorkingHours?.start);
  const memberEnd = parseTime(memberWorkingHours?.end);
  if (groupStart === null || groupEnd === null || groupStart === groupEnd) return null;
  if (memberStart === null || memberEnd === null || memberStart === memberEnd) return null;

  const localNow = getLocalParts(now, timeZone);
  const localNowEpoch = toLocalEpoch(localNow);
  const localDayEpoch = dayStart(localNowEpoch);
  const conditions = [
    typeWindows(type, scheduleTime, localDayEpoch),
    dailyWindows(groupStart, groupEnd, localDayEpoch),
    dailyWindows(memberStart, memberEnd, localDayEpoch),
  ];

  for (const typeWindow of conditions[0]) {
    for (const groupWindow of conditions[1]) {
      for (const memberWindow of conditions[2]) {
        const start = Math.max(typeWindow.start, groupWindow.start, memberWindow.start);
        const end = Math.min(typeWindow.end, groupWindow.end, memberWindow.end);
        if (start < end && localNowEpoch >= start && localNowEpoch < end) {
          return {
            key: `${type}:${new Date(start).toISOString().slice(0, 16)}`,
            startLocalEpoch: start,
            endLocalEpoch: end,
          };
        }
      }
    }
  }
  return null;
}

module.exports = {
  findActiveScheduleWindow,
  isValidIanaTimeZone,
  parseTime,
};

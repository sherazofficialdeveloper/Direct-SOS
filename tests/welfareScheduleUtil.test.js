const {
  findActiveScheduleWindow,
  isValidIanaTimeZone,
  parseTime,
} = require('../src/modules/welfare/schedule.util');

const overnightHours = {start: '18:00', end: '08:00'};

describe('Welfare Timer schedule window evaluation', () => {
  test('validates organization IANA timezones and strict wall-clock values', () => {
    expect(isValidIanaTimeZone('Australia/Melbourne')).toBe(true);
    expect(isValidIanaTimeZone('Not/A_Timezone')).toBe(false);
    expect(parseTime('08:00')).toBe(480);
    expect(parseTime('24:00')).toBeNull();
  });

  test('requires type, group, and member windows to overlap', () => {
    const now = new Date('2026-03-08T10:15:00.000Z');
    const common = {
      now,
      timeZone: 'Australia/Melbourne',
      type: 'overnight',
      groupWorkingHours: {start: '20:00', end: '22:00'},
      memberWorkingHours: {start: '21:00', end: '23:00'},
    };

    expect(findActiveScheduleWindow(common)).toMatchObject({
      key: 'overnight:2026-03-08T21:00',
    });
    expect(findActiveScheduleWindow({
      ...common,
      groupWorkingHours: {start: '08:00', end: '17:00'},
    })).toBeNull();
  });

  test('starts weekend eligibility at the organization-local Saturday boundary', () => {
    const shared = {
      timeZone: 'Australia/Melbourne',
      type: 'weekend',
      groupWorkingHours: {start: '00:00', end: '23:59'},
      memberWorkingHours: {start: '00:00', end: '23:59'},
    };
    expect(findActiveScheduleWindow({...shared, now: new Date('2026-06-05T13:59:00Z')})).toBeNull();
    expect(findActiveScheduleWindow({...shared, now: new Date('2026-06-05T14:00:00Z')})).not.toBeNull();
  });

  test('intersects before-8 cutoff with both working-hour windows', () => {
    const shared = {
      timeZone: 'Australia/Melbourne',
      type: 'before8',
      scheduleTime: '20:00',
      groupWorkingHours: {start: '19:00', end: '22:00'},
      memberWorkingHours: {start: '18:00', end: '21:00'},
    };
    expect(findActiveScheduleWindow({...shared, now: new Date('2026-03-08T08:30:00Z')})).not.toBeNull();
    expect(findActiveScheduleWindow({...shared, now: new Date('2026-03-08T09:30:00Z')})).toBeNull();
  });

  test('keeps overnight windows stable across daylight-saving gaps and folds', () => {
    const shared = {
      timeZone: 'Australia/Melbourne',
      type: 'overnight',
      groupWorkingHours: overnightHours,
      memberWorkingHours: overnightHours,
    };
    const springBefore = findActiveScheduleWindow({...shared, now: new Date('2026-10-03T15:59:00Z')});
    const springAfter = findActiveScheduleWindow({...shared, now: new Date('2026-10-03T16:00:00Z')});
    const fallBefore = findActiveScheduleWindow({...shared, now: new Date('2026-04-04T15:59:00Z')});
    const fallAfter = findActiveScheduleWindow({...shared, now: new Date('2026-04-04T16:00:00Z')});

    expect(springAfter?.key).toBe(springBefore?.key);
    expect(fallAfter?.key).toBe(fallBefore?.key);
  });

  test('rejects missing organization timezone rather than falling back to server time', () => {
    expect(() => findActiveScheduleWindow({
      now: new Date(),
      timeZone: '',
      type: 'overnight',
      groupWorkingHours: overnightHours,
      memberWorkingHours: overnightHours,
    })).toThrow(/organization IANA timezone/i);
  });
});

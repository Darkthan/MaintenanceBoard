const { PARIS_TZ: TIME_ZONE, localDateTimeToUTC } = require('../mcp/tzUtils');
const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE, year: 'numeric', month: 'numeric', day: 'numeric',
  hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
});

function parisTime(date) {
  const parts = formatter.formatToParts(date).filter(part => part.type !== 'literal');
  return Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
}

function parseField(field, min, max) {
  const values = new Set();
  for (const item of field.split(',')) {
    const match = /^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/.exec(item);
    if (!match) throw new Error('Champ cron invalide');
    const [, range, stepText] = match;
    const [start, end = start] = range === '*' ? [min, max] : range.split('-').map(Number);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (start < min || end > max || end < start || step < 1 || (stepText && start === end)) {
      throw new Error('Valeur cron hors limites');
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

function parseCron(expression) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Une expression cron doit contenir cinq champs');
  const [minutes, hours, days, months, weekdays] = fields.map((field, index) => {
    const [min, max] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]][index];
    return parseField(field, min, max);
  });
  if (weekdays.has(7)) weekdays.add(0);
  return ({ year, month, day, hour, minute }) => {
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    const dayMatches = days.has(day);
    const weekdayMatches = weekdays.has(weekday);
    const dateMatches = fields[2].startsWith('*') || fields[4].startsWith('*')
      ? dayMatches && weekdayMatches : dayMatches || weekdayMatches;
    return minutes.has(minute) && hours.has(hour) && months.has(month) && dateMatches;
  };
}

function parisMidnight({ year, month, day }, offsetDays) {
  const date = new Date(Date.UTC(year, month - 1, day + offsetDays)).toISOString().slice(0, 10);
  return localDateTimeToUTC(date, '00:00', TIME_ZONE);
}

module.exports = { TIME_ZONE, parisTime, parisMidnight, parseCron };

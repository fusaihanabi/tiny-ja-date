export type DateInput = Date | string | number

export interface DateOptions {
  timeZone?: string
}

export interface BusinessDayOptions extends DateOptions {
  holidays?: readonly DateInput[]
  weekendDays?: readonly number[]
  workingDates?: readonly DateInput[]
}

export interface BusinessCalendar {
  isBusinessDay(input: DateInput): boolean
  nextBusinessDay(input: DateInput): Date
  addBusinessDays(input: DateInput, amount: number): Date
  countBusinessDays(from: DateInput, to: DateInput): number
  listBusinessDays(from: DateInput, to: DateInput): Date[]
  iterateBusinessDays(from: DateInput, to: DateInput): Generator<Date, void, unknown>
}

const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"] as const
const DEFAULT_WEEKEND_DAYS: ReadonlySet<number> = new Set([0, 6])
const ONE_DAY_MS = 86_400_000
const HALF_DAY_MS = ONE_DAY_MS / 2
const MAX_DATE_MS = 8_640_000_000_000_000
const DAY_PROBE_LIMIT_MS = MAX_DATE_MS - 2 * ONE_DAY_MS
const MIN_LOCAL_COUNT_DAYS = 30
// A local calendar date can extend one day beyond the UTC Date limits.
const MAX_CALENDAR_DAY_MS = MAX_DATE_MS + ONE_DAY_MS
const GREGORIAN_CYCLE_MS = 146_097 * ONE_DAY_MS
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
const OFFSET_DATE_TIME = /^((?:\d{4}|[+-]\d{6}))-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i

function toValidDate(input: DateInput): Date {
  const date = input instanceof Date
    ? new Date(input.getTime())
    : new Date(input)

  if (Number.isNaN(date.getTime())) {
    throw new TypeError("Invalid date")
  }

  return date
}

function utcDay(year: number, month: number, day: number): number {
  const date = new Date(0)
  // A zone can project an instant near the Date limit into an adjacent day.
  const cycles = Math.floor((year - 2000) / 400)
  return date.setUTCFullYear(year - cycles * 400, month - 1, day) + cycles * GREGORIAN_CYCLE_MS
}

function checkedUtcDay(year: number, month: number, day: number): number {
  const value = utcDay(year, month, day)
  const date = utcDateParts(value)
  if (date.year !== year || date.month !== month || date.day !== day) {
    throw new TypeError("Invalid date")
  }
  return value
}

function utcDateParts(day: number) {
  const cycles = Math.floor(day / GREGORIAN_CYCLE_MS)
  const date = new Date(day - cycles * GREGORIAN_CYCLE_MS)
  return {
    year: date.getUTCFullYear() + cycles * 400,
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  }
}

function createFormatter(timeZone: string | undefined): Intl.DateTimeFormat {
  if (timeZone !== undefined && /^[+-]/.test(timeZone)) throw new RangeError("Expected an IANA time zone name")

  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    era: "short",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  })
}

// Express the zoned wall clock on the UTC timeline for offset and day arithmetic.
function wallTime(instant: number, formatter: Intl.DateTimeFormat): number {
  const parts = Object.fromEntries(formatter.formatToParts(instant)
    .map(({ type, value }) => [type, value]))
  const year = Number(parts.year)
  const day = utcDay(parts.era === "BC" ? 1 - year : year, Number(parts.month), Number(parts.day))
  return day + (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000
}

function calendarDay(input: DateInput, formatter: Intl.DateTimeFormat): number {
  if (typeof input === "string") {
    if (DATE_ONLY.test(input)) {
      const [year, month, day] = input.split("-").map(Number)
      return checkedUtcDay(year, month, day)
    }

    const match = OFFSET_DATE_TIME.exec(input)
    if (!match) throw new TypeError("Expected YYYY-MM-DD or an ISO date-time with an offset")
    checkedUtcDay(Number(match[1]), Number(match[2]), Number(match[3]))
  }

  const time = wallTime(toValidDate(input).getTime(), formatter)
  return Math.floor(time / ONE_DAY_MS) * ONE_DAY_MS
}

function dayStart(day: number, formatter: Intl.DateTimeFormat): Date | undefined {
  const first = Math.max(-MAX_DATE_MS, day - ONE_DAY_MS * 2)
  const last = Math.min(MAX_DATE_MS, day + ONE_DAY_MS * 2)
  const offsets = new Set<number>()
  let earliest = Infinity
  let previous = first
  let previousWall = wallTime(first, formatter)

  // Inspect offsets on both sides of midnight to handle repeated wall times.
  for (let instant = first; ; instant = Math.min(instant + ONE_DAY_MS / 4, last)) {
    const wall = wallTime(instant, formatter)
    offsets.add(wall - instant)

    // A forward jump can begin the date after midnight or skip the whole date.
    if (previousWall < day && wall >= day) {
      let before = previous
      let after = instant
      while (after - before > 1000) {
        const middle = Math.floor((before + after) / 2000) * 1000
        if (wallTime(middle, formatter) < day) before = middle
        else after = middle
      }
      if (wallTime(after, formatter) < day + ONE_DAY_MS) earliest = Math.min(earliest, after)
    }

    if (instant === last) break
    previous = instant
    previousWall = wall
  }

  for (const offset of offsets) {
    const instant = day - offset
    if (Math.abs(instant) <= MAX_DATE_MS && wallTime(instant, formatter) === day) {
      earliest = Math.min(earliest, instant)
    }
  }

  return Number.isFinite(earliest) ? new Date(earliest) : undefined
}

function dayExists(day: number, formatter: Intl.DateTimeFormat): boolean {
  if (Math.abs(day) < DAY_PROBE_LIMIT_MS) {
    // Any instant on the requested date proves it exists. UTC noon usually suffices.
    const noon = day + HALF_DAY_MS
    const followingDay = day + ONE_DAY_MS
    const wallAtNoon = wallTime(noon, formatter)
    if (wallAtNoon >= day && wallAtNoon < followingDay) return true

    // Try to reach local noon using the offset observed at UTC noon.
    const offset = wallAtNoon - noon
    const adjustedNoon = noon - offset
    if (Math.abs(adjustedNoon) <= MAX_DATE_MS) {
      const adjustedWall = wallTime(adjustedNoon, formatter)
      if (adjustedWall >= day && adjustedWall < followingDay) return true
    }
  }

  // Confirm dates near transitions and the Date limits with the day-start search.
  return dayStart(day, formatter) !== undefined
}

function matchesLocalDate(instant: Date, utcDate: Date): boolean {
  return instant.getFullYear() === utcDate.getUTCFullYear()
    && instant.getMonth() === utcDate.getUTCMonth()
    && instant.getDate() === utcDate.getUTCDate()
}

function localDayExists(day: number, formatter: Intl.DateTimeFormat): boolean {
  if (Math.abs(day) < DAY_PROBE_LIMIT_MS) {
    const utcDate = new Date(day)
    const noon = day + HALF_DAY_MS
    const probe = new Date(noon)
    if (matchesLocalDate(probe, utcDate)) return true

    probe.setTime(noon + probe.getTimezoneOffset() * 60_000)
    if (matchesLocalDate(probe, utcDate)) return true
  }

  return dayExists(day, formatter)
}

function weekdayOf(day: number): number {
  const weekday = (day / ONE_DAY_MS + 4) % 7
  return (weekday + 7) % 7
}

interface BusinessDayRules {
  holidays: ReadonlySet<number>
  weekendDays: ReadonlySet<number>
  workingDates: ReadonlySet<number>
}

function weekendDaySet(input: readonly number[] | undefined): ReadonlySet<number> {
  if (input === undefined) return DEFAULT_WEEKEND_DAYS
  if (!Array.isArray(input)) throw new TypeError("Expected a weekendDays array")

  const days = new Set<number>()
  for (const day of input) {
    if (!Number.isInteger(day) || day < 0 || day >= WEEKDAYS_JA.length) {
      throw new RangeError("Expected a weekend day from 0 to 6")
    }
    days.add(day)
  }
  return days
}

function businessDayRules(
  options: BusinessDayOptions,
  formatter: Intl.DateTimeFormat,
): BusinessDayRules {
  return {
    holidays: new Set(options.holidays?.map((holiday) => calendarDay(holiday, formatter))),
    weekendDays: weekendDaySet(options.weekendDays),
    workingDates: workingDateSet(options.workingDates, formatter),
  }
}

function workingDateSet(
  input: readonly DateInput[] | undefined,
  formatter: Intl.DateTimeFormat,
): ReadonlySet<number> {
  const dates = new Set<number>()
  if (input === undefined) return dates
  if (!Array.isArray(input)) throw new TypeError("Expected a workingDates array")

  for (const date of input) {
    dates.add(calendarDay(date, formatter))
  }
  return dates
}

function checkedDayStart(day: number, formatter: Intl.DateTimeFormat): Date {
  const start = dayStart(day, formatter)
  if (!start) throw new TypeError("Invalid date")
  return start
}

function isScheduledBusinessDay(day: number, rules: BusinessDayRules): boolean {
  return !rules.holidays.has(day)
    && (rules.workingDates.has(day) || !rules.weekendDays.has(weekdayOf(day)))
}

function businessDayStart(
  day: number,
  rules: BusinessDayRules,
  formatter: Intl.DateTimeFormat,
): Date | undefined {
  if (!isScheduledBusinessDay(day, rules)) return undefined
  return dayStart(day, formatter)
}

export function formatJaDate(input: DateInput, options: DateOptions = {}): string {
  const formatter = createFormatter(options.timeZone)
  const date = calendarDay(input, formatter)
  const { year, month, day } = utcDateParts(date)
  const weekday = WEEKDAYS_JA[weekdayOf(date)]

  return `${year}年${month}月${day}日（${weekday}）`
}

export function formatIsoDate(input: DateInput, options: DateOptions = {}): string {
  const formatter = createFormatter(options.timeZone)
  const { year, month, day } = utcDateParts(calendarDay(input, formatter))
  if (year < 0 || year > 9999) throw new RangeError("Expected a year from 0000 to 9999")

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
}

export function startOfDay(input: DateInput, options: DateOptions = {}): Date {
  const formatter = createFormatter(options.timeZone)
  return checkedDayStart(calendarDay(input, formatter), formatter)
}

export function addCalendarDays(input: DateInput, amount: number, options: DateOptions = {}): Date {
  if (!Number.isSafeInteger(amount)) throw new RangeError("Expected a safe integer calendar-day amount")
  if (amount === 0) return startOfDay(input, options)

  const formatter = createFormatter(options.timeZone)
  const start = calendarDay(input, formatter)
  const targetDay = start / ONE_DAY_MS + amount
  if (Math.abs(targetDay) > MAX_CALENDAR_DAY_MS / ONE_DAY_MS) throw new TypeError("Invalid date")

  return checkedDayStart(targetDay * ONE_DAY_MS, formatter)
}

export function addCalendarMonths(input: DateInput, amount: number, options: DateOptions = {}): Date {
  if (!Number.isSafeInteger(amount)) throw new RangeError("Expected a safe integer calendar-month amount")
  if (amount === 0) return startOfDay(input, options)

  const formatter = createFormatter(options.timeZone)
  const { year, month, day } = utcDateParts(calendarDay(input, formatter))
  const monthIndex = year * 12 + month - 1 + amount
  const targetYear = Math.floor(monthIndex / 12)
  const targetMonth = monthIndex - targetYear * 12 + 1
  const monthEnd = utcDay(targetYear, targetMonth + 1, 0)
  const target = Math.min(utcDay(targetYear, targetMonth, day), monthEnd)
  if (!Number.isSafeInteger(target) || Math.abs(target) > MAX_CALENDAR_DAY_MS) throw new TypeError("Invalid date")

  return checkedDayStart(target, formatter)
}

function calendarDaysBetween(start: number, end: number): number {
  return (end - start) / ONE_DAY_MS
}

export function countCalendarDays(from: DateInput, to: DateInput, options: DateOptions = {}): number {
  const formatter = createFormatter(options.timeZone)
  const start = calendarDay(from, formatter)
  const end = calendarDay(to, formatter)
  return calendarDaysBetween(start, end)
}

export function formatRelativeJaDate(
  input: DateInput,
  baseInput: DateInput = new Date(),
  options: DateOptions = {},
): string {
  const formatter = createFormatter(options.timeZone)
  const day = calendarDay(input, formatter)
  const diffDays = calendarDaysBetween(calendarDay(baseInput, formatter), day)

  if (diffDays === 0) return "今日"
  if (diffDays === -1) return "昨日"
  if (diffDays === 1) return "明日"
  if (diffDays < 0) return `${Math.abs(diffDays)}日前`

  return `${diffDays}日後`
}

export function isWeekendJP(input: DateInput, options: DateOptions = {}): boolean {
  const day = calendarDay(input, createFormatter(options.timeZone))
  return DEFAULT_WEEKEND_DAYS.has(weekdayOf(day))
}

export function isBusinessDay(input: DateInput, options: BusinessDayOptions = {}): boolean {
  const formatter = createFormatter(options.timeZone)
  const day = calendarDay(input, formatter)
  const rules = businessDayRules(options, formatter)
  return isScheduledBusinessDay(day, rules) && dayExists(day, formatter)
}

function validateBusinessDayAmount(amount: number): void {
  if (!Number.isSafeInteger(amount)) throw new RangeError("Expected a safe integer business-day amount")
}

function moveBusinessDays(
  day: number,
  amount: number,
  rules: BusinessDayRules,
  formatter: Intl.DateTimeFormat,
): Date {
  if (amount === 0) {
    return checkedDayStart(day, formatter)
  }

  if (rules.weekendDays.size === WEEKDAYS_JA.length && rules.workingDates.size === 0) {
    throw new TypeError("No business days")
  }

  const direction = Math.sign(amount)
  const step = direction * ONE_DAY_MS
  let remaining = Math.abs(amount)
  if (remaining > (MAX_CALENDAR_DAY_MS - direction * day) / ONE_DAY_MS) throw new TypeError("Invalid date")

  for (const start of businessDaysBetween(day + step, direction * MAX_CALENDAR_DAY_MS, rules, formatter)) {
    remaining -= 1
    if (remaining === 0) return start
  }

  throw new TypeError("Invalid date")
}

export function addBusinessDays(input: DateInput, amount: number, options: BusinessDayOptions = {}): Date {
  validateBusinessDayAmount(amount)
  const formatter = createFormatter(options.timeZone)
  const day = calendarDay(input, formatter)
  return moveBusinessDays(day, amount, businessDayRules(options, formatter), formatter)
}

export function nextBusinessDay(input: DateInput, options: BusinessDayOptions = {}): Date {
  return addBusinessDays(input, 1, options)
}

function countBusinessDaysBetween(
  start: number,
  end: number,
  rules: BusinessDayRules,
  formatter: Intl.DateTimeFormat,
): number {
  if (start === end) return 0

  const direction = Math.sign(end - start)
  const step = direction * ONE_DAY_MS
  const first = start + step
  let count = 0

  if (rules.weekendDays.size === WEEKDAYS_JA.length) {
    for (const day of rules.workingDates) {
      if (direction * (day - first) < 0 || direction * (end - day) < 0) continue
      if (!rules.holidays.has(day) && dayExists(day, formatter)) count += direction
    }
    return count
  }

  // Check the current zone at call time, since a reusable calendar keeps its original zone.
  const useLocalDates = Math.abs(calendarDaysBetween(start, end)) >= MIN_LOCAL_COUNT_DAYS
    && formatter.resolvedOptions().timeZone === new Intl.DateTimeFormat().resolvedOptions().timeZone
  const exists = useLocalDates ? localDayExists : dayExists
  for (let day = first; ; day += step) {
    if (isScheduledBusinessDay(day, rules) && exists(day, formatter)) count += direction
    if (day === end) return count
  }
}

export function countBusinessDays(from: DateInput, to: DateInput, options: BusinessDayOptions = {}): number {
  const formatter = createFormatter(options.timeZone)
  const start = calendarDay(from, formatter)
  const end = calendarDay(to, formatter)
  return countBusinessDaysBetween(start, end, businessDayRules(options, formatter), formatter)
}

function iterateBusinessDaysBetween(
  from: DateInput,
  to: DateInput,
  rules: BusinessDayRules,
  formatter: Intl.DateTimeFormat,
): Generator<Date, void, unknown> {
  const start = calendarDay(from, formatter)
  const end = calendarDay(to, formatter)

  return businessDaysBetween(start, end, rules, formatter)
}

function* businessDaysBetween(
  start: number,
  end: number,
  rules: BusinessDayRules,
  formatter: Intl.DateTimeFormat,
): Generator<Date, void, unknown> {
  const direction = start <= end ? 1 : -1
  if (rules.weekendDays.size === WEEKDAYS_JA.length) {
    const candidates = [...rules.workingDates].sort((left, right) => direction * (left - right))
    for (const day of candidates) {
      if (direction * (day - start) < 0 || direction * (end - day) < 0) continue
      const businessDay = businessDayStart(day, rules, formatter)
      if (businessDay) yield businessDay
    }
    return
  }

  const step = direction * ONE_DAY_MS
  for (let day = start; ; day += step) {
    const businessDay = businessDayStart(day, rules, formatter)
    if (businessDay) yield businessDay
    if (day === end) return
  }
}

export function iterateBusinessDays(
  from: DateInput,
  to: DateInput,
  options: BusinessDayOptions = {},
): Generator<Date, void, unknown> {
  const formatter = createFormatter(options.timeZone)
  return iterateBusinessDaysBetween(from, to, businessDayRules(options, formatter), formatter)
}

export function listBusinessDays(from: DateInput, to: DateInput, options: BusinessDayOptions = {}): Date[] {
  return Array.from(iterateBusinessDays(from, to, options))
}

export function createBusinessCalendar(options: BusinessDayOptions = {}): BusinessCalendar {
  const formatter = createFormatter(options.timeZone)
  const rules = businessDayRules(options, formatter)

  return {
    isBusinessDay(input) {
      const day = calendarDay(input, formatter)
      return isScheduledBusinessDay(day, rules) && dayExists(day, formatter)
    },
    nextBusinessDay(input) {
      return moveBusinessDays(calendarDay(input, formatter), 1, rules, formatter)
    },
    addBusinessDays(input, amount) {
      validateBusinessDayAmount(amount)
      return moveBusinessDays(calendarDay(input, formatter), amount, rules, formatter)
    },
    countBusinessDays(from, to) {
      const start = calendarDay(from, formatter)
      const end = calendarDay(to, formatter)
      return countBusinessDaysBetween(start, end, rules, formatter)
    },
    listBusinessDays(from, to) {
      return Array.from(iterateBusinessDaysBetween(from, to, rules, formatter))
    },
    iterateBusinessDays(from, to) {
      return iterateBusinessDaysBetween(from, to, rules, formatter)
    },
  }
}

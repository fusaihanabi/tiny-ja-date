import assert from "node:assert/strict"
import { countBusinessDays, createBusinessCalendar } from "tiny-ja-date"

const from = "2011-12-01"
const to = "2012-01-02"
const rules = { weekendDays: [] }

assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, "Pacific/Apia")
const apiaCalendar = createBusinessCalendar(rules)
assert.equal(apiaCalendar.countBusinessDays(from, to), 31)

process.env.TZ = "Asia/Tokyo"
assert.equal(countBusinessDays(from, to, rules), 32)
assert.equal(createBusinessCalendar(rules).countBusinessDays(from, to), 32)
assert.equal(apiaCalendar.countBusinessDays(from, to), 31)

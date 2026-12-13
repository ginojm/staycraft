import { test } from 'node:test'
import assert from 'node:assert/strict'
import { periodSegment } from '../src/calendarGeometry.ts'

test('calendar bars start at half and end one third into their date cells', () => {
  assert.deepEqual(periodSegment('2027-01-12', '2027-01-15', '2027-01-11'), { startCol: 1.5, endCol: 4 + 1 / 3, roundStart: true, roundEnd: true })
})

test('a reservation crossing Sunday keeps the one-third departure on Monday', () => {
  assert.deepEqual(periodSegment('2027-01-17', '2027-01-18', '2027-01-11'), { startCol: 6.5, endCol: 7, roundStart: true, roundEnd: false })
  assert.deepEqual(periodSegment('2027-01-17', '2027-01-18', '2027-01-18'), { startCol: 0, endCol: 1 / 3, roundStart: false, roundEnd: true })
  assert.equal(periodSegment('2027-01-17', '2027-01-18', '2027-01-25'), null)
})

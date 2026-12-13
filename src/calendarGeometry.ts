const daysBetween = (date: string, origin: string) =>
  (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${origin}T00:00:00Z`)) / 86_400_000

/** Arrival starts halfway through its cell; departure ends one third into its cell. */
export function periodSegment(checkIn: string, checkOut: string, weekStart: string) {
  const arrival = daysBetween(checkIn, weekStart)
  const departure = daysBetween(checkOut, weekStart)
  const startCol = Math.max(0, arrival + 0.5)
  const endCol = Math.min(7, departure + 1 / 3)
  return endCol > startCol ? {
    startCol, endCol,
    roundStart: arrival >= 0 && arrival < 7,
    roundEnd: departure >= 0 && departure < 7,
  } : null
}

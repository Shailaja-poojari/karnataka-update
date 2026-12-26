// Savandurga trek data for Journeys. Demo lines, zones and points come from the EcoGuard story map (illustrative).
export type Pt = [number, number]
const HLAT = 12.9196, HLON = 77.2930, MLAT = 110574, MLON = 111320 * Math.cos(HLAT * Math.PI / 180)
const ll = ([x, y]: number[]): Pt => [HLON + (x-340)*5/MLON, HLAT - (y-360)*5/MLAT]

function smooth(c: number[][], seg = 14) {
  const P = [c[0], ...c, c[c.length-1]], out: number[][] = []
  for (let i = 1; i < P.length-2; i++) for (let s = 0; s < seg; s++) {
    const t = s/seg, [a, b, d, e] = [P[i-1], P[i], P[i+1], P[i+2]]
    out.push([0, 1].map(k => .5*(2*b[k] + (d[k]-a[k])*t + (2*a[k]-5*b[k]+4*d[k]-e[k])*t*t + (3*b[k]-a[k]-3*d[k]+e[k])*t**3)))
  }
  return [...out, c[c.length-1]].map(ll)
}

export const BASE = ll([470, 540])
type Trek = { name: string; peak: string; line: Pt[]; way: [string, number][] }
export const TREKS: Record<string, Trek> = {
  'savandurga-billigudda': { name: 'Savandurga · Billigudda', peak: 'Billigudda',
    line: smooth([[470,540],[490,480],[465,430],[445,385],[430,335]]),
    way: [['Base camp', 0], ['Granite outcrop (sample)', .3], ['Old fort wall (sample)', .74], ['Billigudda top', 1]] },
  'savandurga-karigudda': { name: 'Savandurga · Karigudda', peak: 'Karigudda',
    line: smooth([[470,540],[420,520],[370,490],[320,450],[285,405],[250,365]]),
    way: [['Base camp', 0], ['Wild fig grove (sample)', .5], ['Karigudda top', 1]] },
}

const ring = (pts: number[][], kind: string) => ({ type: 'Feature' as const, properties: { kind }, geometry: { type: 'Polygon' as const, coordinates: [[...pts, pts[0]].map(ll)] } })
const oval = (cx: number, cy: number, rx: number, ry: number) => Array.from({ length: 64 }, (_, n) => [cx + rx*Math.cos(n/64*6.2832), cy + ry*Math.sin(n/64*6.2832)])
export const ZONES = [
  ring([[200,320],[600,310],[640,420],[600,520],[520,600],[420,600],[300,540],[205,450]], 'permit'),
  ring([[170,230],[600,215],[620,285],[500,295],[430,288],[340,300],[250,318],[180,300]], 'restrict'),
  ring([[60,330],[190,330],[212,400],[200,520],[150,600],[60,580]], 'restrict'),
  ring(oval(320,445,88,56), 'shadow'),
  ring(oval(548,455,92,92), 'lora'),
]

const metres = (a: Pt, b: Pt) => Math.hypot((b[0]-a[0])*MLON, (b[1]-a[1])*MLAT)

/** Footpaths mapped in OpenStreetMap around the hill, and the shortest way along them from base camp to the named peak. */
export async function osmPaths(trek: Trek, signal: AbortSignal): Promise<{ all: Pt[][]; route: Pt[] | null }> {
  const q = `[out:json][timeout:20];(way["highway"~"^(path|footway|steps|track)$"](around:2500,${HLAT},${HLON});node["natural"="peak"](around:3000,${HLAT},${HLON}););out body;>;out skel qt;`
  const res = await fetch('https://overpass-api.de/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal })
  const els: any[] = (await res.json()).elements
  const at = new Map<number, Pt>(els.filter(e => e.type === 'node').map(e => [e.id, [e.lon, e.lat]]))
  const ways = els.filter(e => e.type === 'way')
  const all = ways.map(w => w.nodes.map((n: number) => at.get(n)!))
  const graph = new Map<number, number[]>()
  for (const w of ways) for (let i = 1; i < w.nodes.length; i++) for (const [a, b] of [[w.nodes[i-1], w.nodes[i]], [w.nodes[i], w.nodes[i-1]]]) graph.set(a, [...(graph.get(a) || []), b])
  if (!graph.size) return { all, route: null }
  const nearest = (p: Pt) => [...graph.keys()].reduce((m, n) => metres(at.get(n)!, p) < metres(at.get(m)!, p) ? n : m)
  const peak = els.find(e => e.tags?.natural === 'peak' && e.tags.name?.toLowerCase().includes(trek.peak.slice(0, 4).toLowerCase()))
  const top: Pt = peak ? [peak.lon, peak.lat] : trek.line[trek.line.length-1]
  const from = nearest(BASE), to = nearest(top)
  if (metres(at.get(from)!, BASE) > 600 || metres(at.get(to)!, top) > 200) return { all, route: null }
  // Dijkstra; the path network here is small
  const dist = new Map([[from, 0]]), prev = new Map<number, number>(), open = new Set([from]), done = new Set<number>()
  while (open.size) {
    const n = [...open].reduce((a, b) => dist.get(b)! < dist.get(a)! ? b : a)
    if (n === to) break
    open.delete(n); done.add(n)
    for (const m of graph.get(n)!) { if (done.has(m)) continue; const d = dist.get(n)! + metres(at.get(n)!, at.get(m)!); if (d < (dist.get(m) ?? Infinity)) { dist.set(m, d); prev.set(m, n); open.add(m) } }
  }
  if (!prev.has(to)) return { all, route: null }
  const route: Pt[] = []
  for (let n: number | undefined = to; n !== undefined; n = prev.get(n)) route.unshift(at.get(n)!)
  return { all, route }
}
